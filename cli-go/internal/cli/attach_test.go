package cli

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

// attach.test.ts's localRefs and rewriteBody cases, the same inputs and answers.
func TestPrAttachLocalRefsAndRewrite(t *testing.T) {
	gh := func(s string) string { return "https://github.com/" + s }
	rw := []struct {
		body string
		urls map[string]string
		want string
	}{
		{`![after.png](after.png "after.png")`, map[string]string{"after.png": gh("a")}, `![after.png](https://github.com/a "after.png")`},
		{`<img alt="after.png" src="after.png">`, map[string]string{"after.png": gh("a")}, `<img alt="after.png" src="https://github.com/a">`},
		{"Demo:\n\n![demo](demo.webm)\n\nMore.", map[string]string{"demo.webm": gh("v")}, "Demo:\n\nhttps://github.com/v\n\nMore."},
		{"Video:\n![demo](demo.webm)\nIt shows it.", map[string]string{"demo.webm": gh("v")}, "Video:\n\nhttps://github.com/v\n\nIt shows it."},
		{"Video: ![demo](demo.webm) (40 s)", map[string]string{"demo.webm": gh("v")}, "Video:\n\nhttps://github.com/v\n\n(40 s)"},
		{"![demo](demo.webm)", map[string]string{"demo.webm": gh("v")}, gh("v")},
		{"![a](a.MP4)\n\n![b](b.mov)", map[string]string{"a.MP4": gh("a"), "b.mov": gh("b")}, gh("a") + "\n\n" + gh("b")},
		{"![a](demo%231.webm)\n\n![b](what%3F.mp4)", map[string]string{"demo%231.webm": gh("h"), "what%3F.mp4": gh("q")}, gh("h") + "\n\n" + gh("q")},
		{"![c](clip.webm.png)", map[string]string{"clip.webm.png": gh("i")}, "![c](https://github.com/i)"},
		{`<video src="demo.webm" controls></video>`, map[string]string{"demo.webm": gh("v")}, `<video src="https://github.com/v" controls></video>`},
		{"![a](after.png)\n\n![v](demo.webm)\n\n![b](after.png)", map[string]string{"after.png": gh("i"), "demo.webm": gh("v")}, "![a](https://github.com/i)\n\nhttps://github.com/v\n\n![b](https://github.com/i)"},
		// Code: fenced (backticks and tildes, a longer closing run), inline with one and two backticks, comments.
		{"![real](a.png)\n```md\n![example](example.png)\n```\n~~~~\n<img src=\"tilde.png\">\n~~~~\nWrite `![x](inline.png)` for an image.\n<img src=\"b.png\">",
			map[string]string{"a.png": gh("a"), "b.png": gh("b"), "example.png": gh("x"), "inline.png": gh("i"), "tilde.png": gh("t")},
			"![real](https://github.com/a)\n```md\n![example](example.png)\n```\n~~~~\n<img src=\"tilde.png\">\n~~~~\nWrite `![x](inline.png)` for an image.\n<img src=\"https://github.com/b\">"},
		{"``a ` ![x](x.png)`` ![y](y.png) ```` ![z](z.png)", map[string]string{"x.png": gh("x"), "y.png": gh("y"), "z.png": gh("z")}, "``a ` ![x](x.png)`` ![y](https://github.com/y) ```` ![z](https://github.com/z)"},
		{"é `ü ![x](x.png)` ![y](y.png)", map[string]string{"x.png": gh("x"), "y.png": gh("y")}, "é `ü ![x](x.png)` ![y](https://github.com/y)"},
		{"<IMG SRC='x.png'> <ſource src=\"y.png\">", map[string]string{"x.png": gh("x"), "y.png": gh("y")}, "<IMG SRC='https://github.com/x'> <ſource src=\"y.png\">"},
		// An <img src> in a video's alt text is the video's: the whole image becomes the bare URL.
		{"![Screen recording of the import wizard, showing the populated preview table and confirmation banner <img src=\"poster.png\">](demo.webm)",
			map[string]string{"poster.png": gh("p"), "demo.webm": gh("v")}, gh("v")},
		{"Intro\n![v <img src=\"poster.png\">](demo.webm) tail\n<img src=\"poster.png\">", map[string]string{"poster.png": gh("p"), "demo.webm": gh("v")},
			"Intro\n\nhttps://github.com/v\n\ntail\n<img src=\"https://github.com/p\">"},
		{"![x <img src=\"poster.png\">](after.png)", map[string]string{"poster.png": gh("p"), "after.png": gh("a")}, "![x <img src=\"https://github.com/p\">](https://github.com/a)"},
	}
	for _, tc := range rw {
		if got := attachRewriteBody(tc.body, tc.urls); got != tc.want {
			t.Errorf("rewrite %q:\n got %q\nwant %q", tc.body, got, tc.want)
		}
	}
	refs := []struct {
		body string
		want []prAttachRef
	}{
		{strings.Join([]string{
			"## Screenshots",
			`![before](before.png) ![after](shots/after%20dark.png "dark")`,
			`<img src="/abs/x.png" width="400"> <img src='~/y.webp'>`,
			"![remote](https://github.com/user-attachments/assets/abc) ![data](data:image/png;base64,AA) [link](notes.png)",
			"![again](before.png)",
		}, "\n"), []prAttachRef{{"before.png", "/w/before.png"}, {"shots/after%20dark.png", "/w/shots/after dark.png"}, {"/abs/x.png", "/abs/x.png"}, {"~/y.webp", "/home/u/y.webp"}}},
		{strings.Join([]string{
			`<!-- ![old](deleted.png) <img src="gone.png"> -->`,
			`![after](<shots/after dark.png> "dark") <img src="b.png"> ![hash](after%231.png)`,
			"<!-- unclosed ![x](tail.png)",
		}, "\n"), []prAttachRef{{"shots/after dark.png", "/w/shots/after dark.png"}, {"b.png", "/w/b.png"}, {"after%231.png", "/w/after#1.png"}}},
		{"![bad](100%.png) ![dot](../up/./a.png) ![frag](#x) ![proto](//cdn/x.png)", []prAttachRef{{"100%.png", "/w/100%.png"}, {"../up/./a.png", "/up/a.png"}}},
		{"![v <img src=\"poster.png\">](demo.webm)", []prAttachRef{{"demo.webm", "/w/demo.webm"}}},
	}
	for _, tc := range refs {
		if got := attachLocalRefs(tc.body, "/w", "/home/u"); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("refs %q:\n got %v\nwant %v", tc.body, got, tc.want)
		}
	}
	for in, want := range map[string]string{
		"https://github-broker.example.test/example-org/webapp.git\n": "example-org/webapp",
		"git@github.com:acme/web.git":                                 "acme/web", "https://github.com/acme/web": "acme/web", "nonsense": "",
	} {
		if got := repoFromRemote(in); got != want {
			t.Errorf("repoFromRemote(%q) = %q, want %q", in, got, want)
		}
	}
}

// fakeAttach answers /github/attachments: GET by checkMode, POST with a URL per file content, and
// a 500 for a file whose bytes start with "FAIL".
type fakeAttach struct {
	mu        sync.Mutex
	checkMode string
	uploads   []string
}

func (f *fakeAttach) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	if path != "/github/attachments" {
		w.WriteHeader(404)
		w.Write([]byte(`{"error":"No such CLI endpoint; this termag CLI may be newer than the orchestrator","code":"not_found"}`))
		return
	}
	if r.Method == "GET" {
		switch f.checkMode {
		case "on":
			w.Write([]byte(`{"enabled":true}`))
		case "disabled":
			w.WriteHeader(404)
			w.Write([]byte(`{"error":"PR attachments are not enabled for you","code":"attachments_disabled"}`))
		case "github":
			w.WriteHeader(412)
			w.Write([]byte(`{"error":"termag has no GitHub token for you to upload with","code":"github-required"}`))
		case "box":
			w.WriteHeader(403)
			w.Write([]byte(`{"error":"A box's own credential can't attach","code":"box_credential"}`))
		case "old":
			w.WriteHeader(404)
			w.Write([]byte(`{"error":"No such CLI endpoint; this termag CLI may be newer than the orchestrator","code":"not_found"}`))
		default:
			w.WriteHeader(500)
			w.Write([]byte(`{"error":"boom","code":"internal"}`))
		}
		return
	}
	body, _ := io.ReadAll(r.Body)
	f.uploads = append(f.uploads, r.URL.RawQuery+" "+r.Header.Get("Content-Type")+" "+fmt.Sprint(len(body)))
	if bytes.HasPrefix(body, []byte("FAIL")) {
		w.WriteHeader(500)
		w.Write([]byte(`{"error":"boom","code":"internal"}`))
		return
	}
	sum := sha256.Sum256(body)
	fmt.Fprintf(w, `{"url":"https://github.com/user-attachments/assets/%s","name":"x","contentType":"image/png"}`, hex.EncodeToString(sum[:4]))
}

// attachFixture writes a PR body directory: body.md (the given text) and a few files.
func attachFixture(t *testing.T, body string) string {
	dir := t.TempDir()
	files := map[string]string{"after.png": "PNG-after", "copy.png": "PNG-after", "other.png": "PNG-other", "demo.webm": "WEBM", "fail.png": "FAIL", "big.png": "", "poster.png": "PNG-poster"}
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Truncate(filepath.Join(dir, "big.png"), attachMaxBytes+1); err != nil {
		t.Fatal(err)
	}
	os.MkdirAll(filepath.Join(dir, "shots"), 0o755)
	os.WriteFile(filepath.Join(dir, "shots", "a b.png"), []byte("PNG-spaced"), 0o644)
	os.Mkdir(filepath.Join(dir, "adir.png"), 0o755)
	if err := os.WriteFile(filepath.Join(dir, "body.md"), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

var prAttachCases = []struct {
	name, check, body string
	extra             []string
}{
	{"one image", "", "Change\n\n![after](after.png)\n", nil},
	{"json", "", "![a](after.png)\n\n![b](copy.png) ![o](other.png)\n", []string{"--json"}},
	{"no local images", "", "![x](https://github.com/user-attachments/assets/old)\n", nil},
	{"no local images json", "", "plain\n\n", []string{"--json"}},
	{"video", "", "Demo:\n![demo](demo.webm)\nDone.\n", nil},
	{"spaced and encoded", "", "![a](<shots/a b.png>) ![b](shots/a%20b.png) <img src=\"other.png\">\n", []string{"--repo", "https://github.com/acme/site.git"}},
	{"repo with www and a slash", "", "![a](after.png)", []string{"--repo", " http://www.GitHub.com/acme/site/ "}},
	{"repo url in any case", "", "![a](after.png)", []string{"--repo", "HTTPS://WWW.github.COM/acme/site"}},
	{"bad repo", "", "![a](after.png)", []string{"--repo", "acme/web/other"}},
	{"bad repo json", "", "![a](after.png)", []string{"--repo", "nope", "--json"}},
	{"missing file", "", "![gone](gone.png)\n", nil},
	{"too big", "", "![big](big.png)\n", []string{"--json"}},
	{"a directory", "", "![d](adir.png)\n", []string{"--repo", "acme/web"}},
	{"upload fails after one", "", "![a](after.png)\n![f](fail.png)\n", []string{"--repo", "acme/web"}},
	{"code is left alone", "", "```\n![a](missing.png)\n```\n`![b](missing.png)` <!-- ![c](missing.png) -->\n", nil},
	{"check on", "on", "", []string{"--check"}},
	{"check on json", "on", "", []string{"--check", "--json"}},
	{"check disabled", "disabled", "", []string{"--check"}},
	{"check disabled json", "disabled", "", []string{"--check", "--json"}},
	{"check no github", "github", "", []string{"--check", "--json"}},
	{"check box credential", "box", "", []string{"--check"}},
	{"check old orchestrator", "old", "", []string{"--check"}},
	{"check fails", "fail", "", []string{"--check"}},
	{"check fails json", "fail", "", []string{"--check", "--json"}},
	{"no file", "", "", []string{}},
	{"invalid utf-8", "", "caf\xe9 \xf0\x9f ![a](after.png)\n", nil},
}

// prAttachUploads is how many uploads each case's run sends (both CLIs), so a case meant to upload
// can't pass on an error both print the same before any upload (no origin to name the repository,
// say). Cases not listed send none.
var prAttachUploads = map[string]int{
	"one image": 1, "json": 2, "video": 1, "spaced and encoded": 2, "repo with www and a slash": 1,
	"repo url in any case": 1, "upload fails after one": 2, "invalid utf-8": 1,
}

// The Node CLI and the Go binary print, upload and exit the same for each body. Both runs read
// the same files; each has its own home, so its own empty cache, and runs in a git checkout whose
// origin names acme/web, the repository when --repo doesn't name one.
func TestPrAttachMatchesNode(t *testing.T) {
	for _, tc := range prAttachCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			argv := []string{"pr", "attach"}
			if tc.body != "" {
				argv = append(argv, filepath.Join(attachFixture(t, tc.body), "body.md"))
			}
			argv = append(argv, tc.extra...)
			var fakes []*fakeAttach
			repo := attachRepoDir(t)
			node, goOut := attachParityRun(t, func() http.Handler {
				f := &fakeAttach{checkMode: tc.check}
				fakes = append(fakes, f)
				return f
			}, repo, repo, argv...)
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if len(fakes) != 2 {
				t.Fatalf("%d servers", len(fakes))
			}
			if !reflect.DeepEqual(fakes[0].uploads, fakes[1].uploads) {
				t.Errorf("uploads: Node %q, Go %q", fakes[0].uploads, fakes[1].uploads)
			}
			want := prAttachUploads[tc.name]
			if len(fakes[1].uploads) != want {
				t.Errorf("%d uploads, want %d (stdout and stderr: %s)", len(fakes[1].uploads), want, goOut)
			}
			if want > 0 && !strings.Contains(strings.Join(tc.extra, " "), "--repo") {
				for _, u := range fakes[1].uploads {
					if !strings.HasPrefix(u, "repo=acme%2Fweb&") {
						t.Errorf("upload %q is not to origin's acme/web", u)
					}
				}
			}
			if want > 0 && tc.name != "upload fails after one" && !strings.Contains(goOut, "https://github.com/user-attachments/assets/") {
				t.Errorf("no attachment URL in the output:\n%s", goOut)
			}
		})
	}
}

func prAttachCtx(t *testing.T, f *fakeAttach) (*Ctx, *bytes.Buffer, *bytes.Buffer) {
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	c, out, errb := testCtx(t)
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	return c, out, errb
}

// In-process, without Node: the lines, the uploads, and the cache across runs.
func TestPrAttachCommand(t *testing.T) {
	saved := attachGitRemote
	attachGitRemote = func() (string, bool) { return "https://github-broker.example.test/acme/web.git\n", true }
	t.Cleanup(func() { attachGitRemote = saved })
	gh := "https://github.com/user-attachments/assets/"
	afterURL := func() string { s := sha256.Sum256([]byte("PNG-after")); return gh + hex.EncodeToString(s[:4]) }()
	otherURL := func() string { s := sha256.Sum256([]byte("PNG-other")); return gh + hex.EncodeToString(s[:4]) }()

	dir := attachFixture(t, "![a](after.png)\n\n![b](copy.png)\n")
	body := filepath.Join(dir, "body.md")
	f := &fakeAttach{}
	c, out, errb := prAttachCtx(t, f)
	if code := Run([]string{"pr", "attach", body}, c); code != 0 {
		t.Fatal(errb.String())
	}
	if want := "![a](" + afterURL + ")\n\n![b](" + afterURL + ")\n"; out.String() != want {
		t.Errorf("stdout %q, want %q", out.String(), want)
	}
	if errb.String() != "attached after.png\nattached copy.png (already uploaded)\n" {
		t.Errorf("stderr %q", errb.String())
	}
	if want := []string{"repo=acme%2Fweb&name=after.png application/octet-stream 9"}; !reflect.DeepEqual(f.uploads, want) {
		t.Errorf("uploads %q, want %q", f.uploads, want)
	}
	// A rerun on the original body uploads nothing; --json lists the URLs and prints nothing on stderr.
	out.Reset()
	errb.Reset()
	if code := Run([]string{"pr", "attach", body, "--json"}, c); code != 0 || errb.Len() != 0 || len(f.uploads) != 1 {
		t.Fatalf("rerun: exit %d, stderr %q, uploads %q", code, errb.String(), f.uploads)
	}
	var got struct {
		Body        string `json:"body"`
		Attachments []struct{ Path, URL string }
	}
	if err := json.Unmarshal(out.Bytes(), &got); err != nil || len(got.Attachments) != 2 || got.Attachments[1].Path != "copy.png" || got.Attachments[1].URL != afterURL {
		t.Errorf("--json %s", out.String())
	}
	// Another repository uploads again; the cache keeps both, in order, as Node writes it.
	Run([]string{"pr", "attach", body, "--repo", "acme/site"}, c)
	if len(f.uploads) != 2 || !strings.HasPrefix(f.uploads[1], "repo=acme%2Fsite&") {
		t.Errorf("uploads %q", f.uploads)
	}
	cache, _ := os.ReadFile(attachCachePath(c.Home))
	s := sha256.Sum256([]byte("PNG-after"))
	h := hex.EncodeToString(s[:])
	if want := `{"acme/web:` + h + `":"` + afterURL + `","acme/site:` + h + `":"` + afterURL + `"}`; string(cache) != want {
		t.Errorf("cache %s\nwant %s", cache, want)
	}
	// An upload that fails keeps the ones before it; the next run uploads only what's left.
	os.WriteFile(body, []byte("![o](other.png)\n![f](fail.png)\n"), 0o644)
	if code := Run([]string{"pr", "attach", body}, c); code != 1 {
		t.Errorf("failing upload: exit %d", code)
	}
	os.WriteFile(body, []byte("![o](other.png)\n"), 0o644)
	out.Reset()
	f.uploads = nil
	Run([]string{"pr", "attach", body}, c)
	if len(f.uploads) != 0 || out.String() != "![o]("+otherURL+")\n" {
		t.Errorf("after a failure: uploads %q, stdout %q", f.uploads, out.String())
	}
	// A cache that can't be written: the same bytes are still uploaded once in a run.
	os.Remove(attachCachePath(c.Home))
	os.Mkdir(attachCachePath(c.Home), 0o755)
	os.WriteFile(body, []byte("![a](after.png) ![b](copy.png)"), 0o644)
	f.uploads = nil
	out.Reset()
	if code := Run([]string{"pr", "attach", body}, c); code != 0 || len(f.uploads) != 1 || !strings.Contains(out.String(), afterURL) {
		t.Errorf("unwritable cache: exit %d, uploads %q, stdout %q", code, f.uploads, out.String())
	}

	// --check and the refusals.
	for _, tc := range []struct {
		mode, out, err string
		json           bool
		code           int
	}{
		{"on", "on\n", "", false, 0},
		{"on", "{\n  \"enabled\": true\n}\n", "", true, 0},
		{"disabled", "off: PR attachments are not enabled for you\n", "", false, 0},
		{"github", "{\n  \"enabled\": false,\n  \"reason\": \"github-required\"\n}\n", "", true, 0},
		{"old", "off: No such CLI endpoint; this termag CLI may be newer than the orchestrator\n", "", false, 0},
		{"fail", "", "termag: boom\n", false, 1},
	} {
		c, out, errb := prAttachCtx(t, &fakeAttach{checkMode: tc.mode})
		argv := []string{"pr", "attach", "--check"}
		if tc.json {
			argv = append(argv, "--json")
		}
		if code := Run(argv, c); code != tc.code || out.String() != tc.out || errb.String() != tc.err {
			t.Errorf("--check %s: exit %d, stdout %q, stderr %q", tc.mode, code, out.String(), errb.String())
		}
	}
	attachGitRemote = func() (string, bool) { return "", false }
	for _, tc := range []struct {
		argv []string
		code int
		err  string
	}{
		{[]string{"pr", "attach"}, 2, "termag: Name the PR body file: `termag pr attach <dir>/body.md > <dir>/attached.md`\n"},
		{[]string{"pr", "attach", filepath.Join(dir, "nope.md")}, 3, "termag: Can't read " + filepath.Join(dir, "nope.md") + "\n"},
		{[]string{"pr", "attach", body}, 2, "termag: No origin remote here to take the repository from; pass --repo <owner/name>\n"},
	} {
		c, out, errb := prAttachCtx(t, &fakeAttach{})
		if code := Run(tc.argv, c); code != tc.code || out.Len() != 0 || errb.String() != tc.err {
			t.Errorf("%v: exit %d, stdout %q, stderr %q", tc.argv, code, out.String(), errb.String())
		}
	}
}

// attachRepoDir is a git checkout whose origin is acme/web, so a run without --repo uploads to it
// wherever the tests run (a CI checkout, a clone with no origin).
func attachRepoDir(t *testing.T) string {
	dir := t.TempDir()
	for _, args := range [][]string{{"init", "-q"}, {"remote", "add", "origin", "https://github.com/acme/web.git"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	return dir
}

// attachParityRun is parityRun run in dir with PWD=pwd (the shell's logical directory), as the
// termag-pr skill runs pr attach inside the checkout.
func attachParityRun(t *testing.T, newSrv func() http.Handler, dir, pwd string, argv ...string) (node, goOut string) {
	t.Helper()
	nodeArgv := fwdNodeCLI(t)
	goArgv := []string{fwdGoBinary(t)}
	var outs [2]string
	for i, base := range [][]string{nodeArgv, goArgv} {
		srv := httptest.NewServer(newSrv())
		host := srv.URL + "/termag"
		home := t.TempDir()
		xdg := filepath.Join(home, "xdg")
		l := newStoredLogin("tmcli_devicetokendevicetoken", "access", isoString(time.Now().Add(time.Hour)), "laptop", "a@b.c", "ab", "2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z")
		if err := SaveLogin(CredentialsPath(map[string]string{"XDG_CONFIG_HOME": xdg}, home), host, l); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(base[0], append(append([]string{}, base[1:]...), argv...)...)
		cmd.Dir = dir
		cmd.Env = []string{"HOME=" + home, "XDG_CONFIG_HOME=" + xdg, "PATH=" + os.Getenv("PATH"), "TERMAG_URL=" + host, "PWD=" + pwd,
			"TERMAG_TELEMETRY=0", "TERMAG_AGENT_CONFIG=" + filepath.Join(home, "none.json")}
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
		outs[i] = fmt.Sprintf("exit %d\n%s--\n%s", code, o.String(), e.String())
	}
	return outs[0], outs[1]
}

// From a checkout entered through a symlink (the shell's PWD is the link), a body named relative
// to it resolves against the real directory, as Node's path.resolve does: ../after.png is the
// file beside the real checkout, not the decoy beside the link.
func TestPrAttachSymlinkedCheckoutMatchesNode(t *testing.T) {
	root := t.TempDir()
	real := filepath.Join(root, "work", "web")
	links := filepath.Join(root, "links")
	for _, d := range []string{real, links} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	os.WriteFile(filepath.Join(root, "work", "after.png"), []byte("PNG-real"), 0o644)
	os.WriteFile(filepath.Join(links, "after.png"), []byte("PNG-decoy"), 0o644)
	os.WriteFile(filepath.Join(real, "body.md"), []byte("![after](../after.png)\n"), 0o644)
	link := filepath.Join(links, "web")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"pr", "attach", "body.md", "--repo", "acme/web"}, {"pr", "attach", "./body.md", "--repo", "acme/web", "--json"}} {
		var fakes []*fakeAttach
		node, goOut := attachParityRun(t, func() http.Handler { f := &fakeAttach{}; fakes = append(fakes, f); return f }, link, link, args...)
		if node != goOut {
			t.Errorf("%v\nNode:\n%s\nGo:\n%s", args, node, goOut)
		}
		real := sha256.Sum256([]byte("PNG-real"))
		want := "https://github.com/user-attachments/assets/" + hex.EncodeToString(real[:4])
		if !strings.Contains(goOut, want) || len(fakes) != 2 || len(fakes[0].uploads) != 1 || !reflect.DeepEqual(fakes[0].uploads, fakes[1].uploads) {
			t.Errorf("%v: want the real ../after.png uploaded once by each (%s):\n%s\nuploads %v", args, want, goOut, fakes)
		}
	}
	// In-process: attachResolve joins to the physical directory however the process got there.
	saved := attachPhysicalCwd
	attachPhysicalCwd = func() (string, error) { return real, nil }
	t.Cleanup(func() { attachPhysicalCwd = saved })
	if got := attachResolve("body.md"); got != filepath.Join(real, "body.md") {
		t.Errorf("attachResolve(body.md) = %q", got)
	}
	if got := attachResolve("/x/../y/body.md"); got != "/y/body.md" {
		t.Errorf("attachResolve(abs) = %q", got)
	}
}

// A video whose alt text holds an <img src>: Go uploads the video alone and prints its bare URL.
// Node uploads both and writes the poster's URL at an offset the video's rewrite moved: past the
// end here (a stray URL after the body), mid-URL for a shorter alt text. The comparison pins that
// Node still does, so the divergence stays a known, deliberate one.
func TestPrAttachVideoOwnsItsAltText(t *testing.T) {
	body := "Intro\n![Screen recording of the import wizard, showing the populated preview table and confirmation banner <img src=\"poster.png\">](demo.webm) tail\n"
	dir := attachFixture(t, body)
	webm := sha256.Sum256([]byte("WEBM"))
	videoURL := "https://github.com/user-attachments/assets/" + hex.EncodeToString(webm[:4])
	f := &fakeAttach{}
	c, out, errb := prAttachCtx(t, f)
	if code := Run([]string{"pr", "attach", filepath.Join(dir, "body.md"), "--repo", "acme/web"}, c); code != 0 {
		t.Fatalf("exit %d: %s", code, errb.String())
	}
	if want := "Intro\n\n" + videoURL + "\n\ntail\n"; out.String() != want {
		t.Errorf("stdout %q, want %q", out.String(), want)
	}
	if len(f.uploads) != 1 || !strings.Contains(f.uploads[0], "name=demo.webm") || errb.String() != "attached demo.webm\n" {
		t.Errorf("uploads %q, stderr %q", f.uploads, errb.String())
	}
	node, _ := parityRun(t, func() http.Handler { return &fakeAttach{} }, "pr", "attach", filepath.Join(dir, "body.md"), "--repo", "acme/web")
	poster := sha256.Sum256([]byte("PNG-poster"))
	if !strings.Contains(node, "attached poster.png") || !strings.Contains(node, "tail\nhttps://github.com/user-attachments/assets/"+hex.EncodeToString(poster[:4])) {
		t.Errorf("Node no longer uploads the poster and leaves its URL after the body; revisit the divergence:\n%s", node)
	}
}
