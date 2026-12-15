package cli

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// spacePutFake is the orchestrator's spaces API and the S3 it presigns for, for `space put`:
//
//   - spaces: the GET /spaces body (spacePutOne, spacePutThree);
//   - team, ana-termag and ana-my-files take uploads; a path under full/ is refused with 413
//     quota_exceeded (the space is over its quota), big/ with 413 file_too_large, hot/ with 429
//     rate_limited and a Retry-After, warm/ with 429 rate_limited and none, busy/ with 429
//     too_many_tunnels, and down/ with a JSON 503; cool/ is stored, but its confirm is a 429 rate_limited;
//   - any other space is a 404, as for a box without a grant.
//
// Records every request but /usage: method, URI and body (the S3 PUT's bytes too).
type spacePutFake struct {
	mu       sync.Mutex
	url      string
	spaces   string
	requests []string
}

const (
	spacePutOne   = `{"spaces":[{"id":"s1","name":"team","description":null,"role":"editor","readOnly":false,"usedBytes":1,"quotaBytes":10}]}`
	spacePutThree = `{"spaces":[{"id":"s1","name":"team","description":null,"role":"editor","readOnly":false,"usedBytes":1,"quotaBytes":10},` +
		`{"id":"s2","name":"ana-termag","description":null,"role":"editor","readOnly":false,"usedBytes":1,"quotaBytes":10},` +
		`{"id":"s3","name":"ana-my-files","description":null,"role":"owner","readOnly":false,"usedBytes":1,"quotaBytes":10}]}`
)

var spacePutWritable = map[string]bool{"team": true, "ana-termag": true, "ana-my-files": true}

func (f *spacePutFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	f.mu.Lock()
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+strings.TrimPrefix(r.URL.RequestURI(), "/termag/api/cli/v1")+" "+string(body)))
	f.mu.Unlock()
	reply := func(status int, v string) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(v))
	}
	parts := strings.Split(strings.TrimPrefix(path, "/spaces/"), "/")
	switch {
	case path == "/spaces" && r.Method == "GET":
		reply(200, f.spaces)
	case strings.HasPrefix(path, "/s3/"):
		w.Header().Set("ETag", `"s3etag"`)
		w.WriteHeader(200)
	case len(parts) >= 3 && !spacePutWritable[parts[0]]:
		reply(404, `{"error":"Not found","code":"not_found"}`)
	case len(parts) == 3 && parts[1] == "files" && parts[2] == "upload":
		p := jsonField(body, "path")
		switch {
		case strings.HasPrefix(p, "full/"):
			reply(413, fmt.Sprintf(`{"error":"%s is over its quota (107374182412 of 107374182400 bytes, history included)","code":"quota_exceeded"}`, parts[0]))
		case strings.HasPrefix(p, "big/"):
			reply(413, `{"error":"Files are limited to 5 GiB","code":"file_too_large"}`)
		case strings.HasPrefix(p, "hot/"):
			w.Header().Set("Retry-After", "30")
			reply(429, `{"error":"Too many requests; slow down","code":"rate_limited"}`)
		case strings.HasPrefix(p, "warm/"):
			reply(429, `{"error":"Too many requests; slow down","code":"rate_limited"}`)
		case strings.HasPrefix(p, "busy/"):
			reply(429, `{"error":"At most 32 at once","code":"too_many_tunnels"}`)
		case strings.HasPrefix(p, "down/"):
			reply(503, `{"error":"Storage is not available right now","code":"unavailable"}`)
		default:
			reply(200, fmt.Sprintf(`{"kind":"single","path":%q,"url":%q,"method":"PUT","headers":{"Content-Type":"text/markdown"},"conditional":true}`, p, f.url+"/s3/put"))
		}
	case len(parts) == 3 && parts[1] == "files" && parts[2] == "uploaded" && strings.HasPrefix(jsonField(body, "path"), "cool/"):
		w.Header().Set("Retry-After", "30")
		reply(429, `{"error":"Too many requests; slow down","code":"rate_limited"}`)
	case len(parts) == 3 && parts[1] == "files" && parts[2] == "uploaded":
		reply(200, fmt.Sprintf(`{"size":5,"etag":"\"e1\"","versionId":"v1","path":%q}`, jsonField(body, "path")))
	default:
		reply(404, `{"error":"no route","code":"not_found"}`)
	}
}

func jsonField(body []byte, key string) string {
	var o map[string]any
	_ = json.Unmarshal(body, &o)
	s, _ := o[key].(string)
	return s
}

var spacePutLines = []struct {
	spaces string
	env    []string
	argv   []string
}{
	// Named, and the only space.
	{spacePutOne, nil, []string{"space", "put", "@", "team:docs/"}},
	{spacePutOne, nil, []string{"space", "put", "@", "team:docs/n.md", "--json"}},
	{spacePutOne, nil, []string{"space", "put", "@", "docs/"}},
	{spacePutThree, nil, []string{"space", "put", "@", "docs/"}},
	{`{"spaces":[]}`, nil, []string{"space", "put", "@", "docs/"}},
	// Project files ($TERMAG_SPACE) and My files ($TERMAG_MY_FILES, --mine): Go's own now, not Node's.
	{spacePutThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "put", "@", "shots/"}},
	{spacePutThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "put", "@", "shots/", "--json"}},
	{spacePutThree, []string{"TERMAG_SPACE=ana-termag", "TERMAG_MY_FILES=ana-my-files"}, []string{"space", "put", "--mine", "@", "notes/"}},
	{spacePutThree, []string{"TERMAG_SPACE=ana-termag", "TERMAG_MY_FILES=ana-my-files"}, []string{"space", "put", "--mine", "@", "team:notes/"}},
	{spacePutThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "put", "@", "team:x.md"}},
	{spacePutThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "put", "--mine", "@", "notes/"}},
	{spacePutThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "put", "--mine", "@", "notes/", "--json"}},
	{spacePutThree, []string{"TERMAG_SPACE=gone-space"}, []string{"space", "put", "@", "x.md"}},
	{spacePutOne, []string{"TERMAG_SPACE=gone-space"}, []string{"space", "put", "@", "x.md"}},
	{spacePutThree, []string{"TERMAG_SPACE=Not A Space"}, []string{"space", "put", "@", "x.md"}},
	{spacePutThree, []string{"TERMAG_MY_FILES=X"}, []string{"space", "put", "--mine", "@", "x.md"}},
	// Exit 7: refused, retry: never.
	{spacePutOne, nil, []string{"space", "put", "@", "team:full/n.md"}},
	{spacePutOne, nil, []string{"space", "put", "@", "team:full/n.md", "--json"}},
	{spacePutThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "put", "@", "full/"}},
	{spacePutOne, nil, []string{"space", "put", "-r", "@dir", "team:full/"}},
	{spacePutOne, nil, []string{"space", "put", "@", "team:big/n.md"}},
	{spacePutOne, nil, []string{"space", "put", "@", "team:big/n.md", "--json"}},
	// Exit 8: throttled, retry: backoff (with and without the server's Retry-After).
	{spacePutOne, nil, []string{"space", "put", "@", "team:hot/n.md"}},
	{spacePutOne, nil, []string{"space", "put", "@", "team:hot/n.md", "--json"}},
	{spacePutOne, nil, []string{"space", "put", "@", "team:warm/n.md"}},
	{spacePutOne, nil, []string{"space", "put", "@", "team:warm/n.md", "--json"}},
	// Exit 8 after the bytes reached storage: the guidance says to check before putting again.
	{spacePutOne, nil, []string{"space", "put", "@", "team:cool/n.md"}},
	{spacePutOne, nil, []string{"space", "put", "@", "team:cool/n.md", "--json"}},
	// Unchanged: another 429 is exit 1, a 404 exit 3, a JSON 503 exit 1.
	{spacePutOne, nil, []string{"space", "put", "@", "team:busy/n.md"}},
	{spacePutOne, nil, []string{"space", "put", "@", "team:down/n.md"}},
	{spacePutOne, nil, []string{"space", "put", "@", "ghost:n.md"}},
	{spacePutOne, nil, []string{"space", "put", "@", "ghost:n.md", "--json"}},
	{spacePutOne, nil, []string{"space", "put", "/nope", "team:n.md"}},
	{spacePutOne, nil, []string{"space", "put", "@"}},
}

// Node and Go print the same, byte for byte, exit the same and send the same requests, for each
// `space put` line: Project files and My files included (Go no longer hands those to Node), and the
// refused (7) and throttled (8) exits with their guidance lines. "@" is a 5-byte local file, "@dir"
// a folder of two.
func TestSpacePutMatchesNode(t *testing.T) {
	work := t.TempDir()
	file := spaceWrite(t, filepath.Join(work, "n.md"), "hello")
	dir := filepath.Join(work, "dir")
	spaceWrite(t, filepath.Join(dir, "a.md"), "hello")
	spaceWrite(t, filepath.Join(dir, "b.md"), "hello")
	for _, tc := range spacePutLines {
		argv := make([]string, len(tc.argv))
		for i, a := range tc.argv {
			switch a {
			case "@":
				a = file
			case "@dir":
				a = dir
			}
			argv[i] = a
		}
		name := strings.Join(append(append([]string{}, tc.env...), tc.argv...), " ")
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var fakes []*spacePutFake
			node, goOut := parityRunEnv(t, func(url string) http.Handler {
				f := &spacePutFake{url: url, spaces: tc.spaces}
				fakes = append(fakes, f)
				return f
			}, tc.env, argv...)
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if len(fakes) == 2 && strings.Join(fakes[0].requests, "\n") != strings.Join(fakes[1].requests, "\n") {
				t.Errorf("requests:\nNode %q\nGo   %q", fakes[0].requests, fakes[1].requests)
			}
		})
	}
}

// parityRunEnv is parityRun (parity_run_test.go, kept identical across branches) with extra
// environment for both runs, and a handler that knows its server's URL (to presign S3 on itself).
func parityRunEnv(t *testing.T, newSrv func(url string) http.Handler, env []string, argv ...string) (node, goOut string) {
	t.Helper()
	nodeArgv := fwdNodeCLI(t)
	goArgv := []string{fwdGoBinary(t)}
	var outs [2]string
	for i, base := range [][]string{nodeArgv, goArgv} {
		var h http.Handler
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { h.ServeHTTP(w, r) }))
		h = newSrv(srv.URL)
		host := srv.URL + "/termag"
		home := t.TempDir()
		xdg := filepath.Join(home, "xdg")
		l := newStoredLogin("tmcli_devicetokendevicetoken", "access", isoString(time.Now().Add(time.Hour)), "laptop", "a@b.c", "ab", "2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z")
		if err := SaveLogin(CredentialsPath(map[string]string{"XDG_CONFIG_HOME": xdg}, home), host, l); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(base[0], append(append([]string{}, base[1:]...), argv...)...)
		// Each run gets its own working directory: a command that writes one (a `space get`
		// with no destination) must not see the other side's file, or Node's run and a parallel
		// subtest's. The cwd path is normalised out of the output, which prints it in full —
		// both spellings of it, since a symlinked TMPDIR makes the OS resolve the directory
		// somewhere the path with the symlink in it also points.
		dir := t.TempDir()
		real, rerr := filepath.EvalSymlinks(dir)
		if rerr != nil {
			t.Fatal(rerr)
		}
		cmd.Dir = dir
		cmd.Env = append([]string{"HOME=" + home, "XDG_CONFIG_HOME=" + xdg, "PATH=" + os.Getenv("PATH"), "TERMAG_URL=" + host,
			"TERMAG_TELEMETRY=0", "TERMAG_AGENT_CONFIG=" + filepath.Join(home, "none.json")}, env...)
		var o, e bytes.Buffer
		cmd.Stdout, cmd.Stderr = &o, &e
		err := cmd.Run()
		srv.Close()
		code := 0
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else if err != nil {
			t.Fatal(err)
		}
		// The resolved path first: it contains the logical one, so the other order would
		// leave a /private/CWD behind.
		out := fmt.Sprintf("exit %d\n%s--\n%s", code, o.String(), e.String())
		for _, p := range []string{real, dir} {
			out = strings.ReplaceAll(out, p, "CWD")
		}
		outs[i] = out
	}
	return outs[0], outs[1]
}
