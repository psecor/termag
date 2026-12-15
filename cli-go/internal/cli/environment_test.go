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
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

const envListTwo = `{"environments":[
 {"id":"e1","name":"shop","kind":"inline","definition":{"repos":["acme/web"]},"updatedAt":"2026-11-20T09:05:00.000Z","createdBy":{"email":"a@b.c","name":"Ann"},"updatedBy":{"email":"a@b.c","name":"Ann"},"visibility":"personal","owner":{"email":"a@b.c","name":"Ann"}},
 {"id":"e2","name":"full-stack","kind":"pointer","file":{"repo":"example-org/webapp","branch":null,"path":".termag/environment.json"},"updatedAt":"2026-11-21T17:45:00.000Z","createdBy":null,"updatedBy":{"email":"kai@b.c","name":""},"visibility":"shared","owner":null},
 {"id":"e3","name":"gone","kind":"pointer","file":{"repo":"acme/api","branch":"next","path":"env.json"},"updatedAt":"2026-11-22T00:00:00.000Z","createdBy":null,"updatedBy":null,"visibility":"shared","owner":null}]}`

// envFake: GET /environments answers list; POST /environments makes the environment the body
// describes, refusing a shared one ("admin_only" unless the name is "mine-shared", then
// "not_shareable" for anything but a pointer — the GitHub reads the shared rules then make aren't
// simulated) and a name "bad". Records each request but /usage.
type envFake struct {
	mu       sync.Mutex
	list     string
	requests []string
}

func (f *envFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	reply := func(status int, body string) { w.WriteHeader(status); w.Write([]byte(body)) }
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+path+" "+string(body)))
	f.mu.Unlock()
	switch {
	case r.Method == "GET" && path == "/environments":
		reply(200, f.list)
	case r.Method == "POST" && path == "/environments":
		var in map[string]any
		_ = json.Unmarshal(body, &in)
		// The route's order (backend routes/environments.ts create): who may make a shared one, then
		// parseEnvironmentInput, then the store (a name already taken).
		if in["visibility"] == "shared" && in["name"] != "mine-shared" {
			reply(403, `{"error":"Only an admin creates a shared environment","code":"environment_admin_only"}`)
			return
		}
		fields, problem := envParseInput(in)
		if problem != "" {
			out, _ := json.Marshal(map[string]any{"error": problem, "code": "invalid_environment"})
			reply(400, string(out))
			return
		}
		// Then the shared rules (sharedRuleError): a shared environment is a pointer to a file on
		// a repository's default branch, never inline JSON. The rule's GitHub reads (the default
		// branch, the file on it, each repository's branch) aren't simulated, so a pointer passes.
		if in["visibility"] == "shared" && in["kind"] != "pointer" {
			reply(400, `{"error":"a shared environment runs from a file on a repository's default branch, not inline JSON; point it at .termag/environment.json on its repository's default branch","code":"environment_not_shareable"}`)
			return
		}
		if in["name"] == "taken" {
			reply(409, `{"error":"An environment named taken already exists","code":"conflict"}`)
			return
		}
		env := map[string]any{"id": "e9", "name": in["name"], "kind": in["kind"]}
		for k, v := range fields {
			env[k] = v
		}
		env["updatedAt"] = "2026-11-23T10:00:00.000Z"
		env["visibility"] = in["visibility"]
		env["owner"] = map[string]any{"email": "a@b.c", "name": "Ann"}
		out, _ := json.Marshal(map[string]any{"environment": env})
		reply(201, string(out))
	default:
		reply(404, `{"error":"No such CLI endpoint","code":"not_found"}`)
	}
}

var (
	envRepoRE = regexp.MustCompile(`^[\w.-]+/[\w.-]+$`)
	envPathRE = regexp.MustCompile(`^[A-Za-z0-9._/-]+$`)
)

// envRepoKey is boxSize.ts's repoKey for owner/name (the fake takes no URLs).
func envRepoKey(v any) string {
	s, ok := v.(string)
	if !ok || !envRepoRE.MatchString(strings.TrimSpace(s)) {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(s))
}

func envOutsideOrgs(repos []string) string {
	var out []string
	for _, r := range repos {
		if owner := strings.SplitN(r, "/", 2)[0]; owner != "example-org" && owner != "example-team" {
			out = append(out, r)
		}
	}
	if len(out) == 0 {
		return ""
	}
	verb := "is"
	if len(out) > 1 {
		verb = "are"
	}
	return fmt.Sprintf("%s %s not in our GitHub orgs (example-org, example-team): an environment's repositories are theirs", strings.Join(out, ", "), verb)
}

// envParseInput mirrors the server's parseEnvironmentInput (backend services/environments.ts) for
// what the CLI sends: an inline definition names at least one of our repositories; a pointer names
// one of ours and a relative path of letters, digits, '.', '_', '-' and '/' (no colon). It returns
// the fields to store, or the server's reason.
func envParseInput(in map[string]any) (map[string]any, string) {
	switch in["kind"] {
	case "inline":
		var def any
		text, _ := in["definition"].(string)
		if err := json.Unmarshal([]byte(text), &def); err != nil {
			return nil, "the definition is not valid JSON"
		}
		obj, ok := def.(map[string]any)
		if !ok {
			return nil, "the definition is a JSON object"
		}
		var repos []string
		var bad []string
		if raw, ok := obj["repos"]; ok {
			list, ok := raw.([]any)
			if !ok {
				return nil, `the definition: "repos" is not a list`
			}
			for _, e := range list {
				v := e
				if m, ok := e.(map[string]any); ok {
					v = m["repo"]
				}
				key := envRepoKey(v)
				if key == "" {
					// parseRepos warns per repository; parseDefinition joins the warnings and refuses.
					bad = append(bad, fmt.Sprintf(`the definition: "repos": %s is not a GitHub repository (owner/name)`, CompactJSON(v)))
					continue
				}
				repos = append(repos, key)
			}
		}
		if len(bad) > 0 {
			return nil, strings.Join(bad, "; ")
		}
		if len(repos) == 0 {
			return nil, `the definition names at least one repository, in "repos": [{ "repo": "owner/name" }]`
		}
		if bad := envOutsideOrgs(repos); bad != "" {
			return nil, bad
		}
		return map[string]any{"definition": def}, ""
	case "pointer":
		file, _ := in["file"].(map[string]any)
		repo := envRepoKey(file["repo"])
		if repo == "" {
			b, _ := json.Marshal(file["repo"])
			return nil, fmt.Sprintf("%s is not a GitHub repository (owner/name)", b)
		}
		var branch any
		if b, ok := file["branch"].(string); ok && strings.TrimSpace(b) != "" {
			branch = strings.TrimSpace(b)
		}
		path := ".termag/environment.json"
		if p, ok := file["path"].(string); ok && strings.TrimSpace(p) != "" {
			path = strings.TrimSpace(p)
		}
		if len(path) > 200 {
			return nil, "the file's path is 1 to 200 characters"
		}
		if !envPathRE.MatchString(path) {
			return nil, "the file's path is letters, digits, '.', '_', '-' and '/'"
		}
		for _, part := range strings.Split(path, "/") {
			if part == "" || part == "." || part == ".." {
				return nil, "the file's path is relative to the repository's root, with no '.' or '..' parts"
			}
		}
		if bad := envOutsideOrgs([]string{repo}); bad != "" {
			return nil, bad
		}
		return map[string]any{"file": map[string]any{"repo": repo, "branch": branch, "path": path}}, ""
	}
	return nil, "kind is inline (a definition) or pointer (a file in a repository)"
}

// envFiles writes the definition files the lines read, in dir.
func envFiles(t *testing.T, dir string) {
	t.Helper()
	for name, body := range map[string]string{
		"def.json":     `{"repos":["example-org/webapp"],"resources":"large"}`,
		"weird.json":   "{\"repos\":[{\"repo\":\"Example-Org/Web\"}],\"x\":\"<&> \xff\xfe\"}",
		"badrepo.json": "{\"repos\":[\"a b\",\"<&>\"]}",
		"norepos.json": `{"repos":[]}`,
		"theirs.json":  `{"repos":["acme/web"]}`,
		"notjson":      `{"repos":`,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(dir, "adir"), 0o755); err != nil {
		t.Fatal(err)
	}
}

func envLines(dir string) []struct {
	list string
	argv []string
} {
	p := func(n string) string { return filepath.Join(dir, n) }
	type line = struct {
		list string
		argv []string
	}
	return []line{
		{envListTwo, []string{"environment", "list"}},
		{envListTwo, []string{"environment", "list", "--json"}},
		{envListTwo, []string{"env", "ls"}},
		{`{"environments":[]}`, []string{"environment", "list"}},
		{`{"environments":[]}`, []string{"environment", "list", "--json"}},
		{envListTwo, []string{"environment", "list", "extra"}},
		{envListTwo, []string{"environment", "create", "web", "--file", p("def.json")}},
		{envListTwo, []string{"environment", "create", "web", "--file", p("def.json"), "--json"}},
		{envListTwo, []string{"environment", "create", "web", "--file", p("weird.json")}},
		{envListTwo, []string{"environment", "create", "web", "--file", p("missing.json")}},
		{envListTwo, []string{"environment", "create", "web", "--file", p("adir")}},
		{envListTwo, []string{"environment", "create", "web", "--file", p("notjson")}},
		// The server's own refusals (parseEnvironmentInput): no repository, one that isn't a
		// repository, one outside our orgs, a path with a colon.
		{envListTwo, []string{"environment", "create", "web", "--file", p("badrepo.json"), "--json"}},
		{envListTwo, []string{"environment", "create", "web", "--file", p("badrepo.json")}},
		{envListTwo, []string{"environment", "create", "web", "--file", p("norepos.json")}},
		{envListTwo, []string{"environment", "create", "web", "--file", p("theirs.json")}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "acme/web"}},
		{envListTwo, []string{"environment", "create", "taken", "--file", p("def.json")}},
		{envListTwo, []string{"environment", "create", "web", "-"}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "example-org/webapp:main:.termag/full-stack/environment.json"}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "example-org/webapp"}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "example-org/webapp::a:b:c.json", "--json"}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "example-org/webapp::a:b:c.json"}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "example-org/webapp::env/a.json", "--json"}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "example-org/webapp:dev:../a.json"}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "acme/web:dev", "--shared"}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "acme/web:dev", "--shared", "--json"}},
		{envListTwo, []string{"environment", "create", "mine-shared", "--pointer", "example-org/web:", "--shared"}},
		{envListTwo, []string{"environment", "create", "mine-shared", "--pointer", "acme/web:", "--shared"}},
		{envListTwo, []string{"environment", "create", "web", "--file", p("def.json"), "--shared"}},
		{envListTwo, []string{"environment", "create", "web", "-", "--shared"}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "acme:dev"}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "äcme/web"}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", ""}},
		{envListTwo, []string{"environment", "create", "web", "--pointer=", "--file", p("def.json")}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "a/b", "--file", p("def.json")}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "a/b", "-"}},
		{envListTwo, []string{"environment", "create", "web"}},
		{envListTwo, []string{"environment", "create", "web", "x.json"}},
		{envListTwo, []string{"environment", "create"}},
		{envListTwo, []string{"environment", "create", "", "--pointer", "a/b"}},
		{envListTwo, []string{"env", "create", "web", "--pointer", "example-team/b"}},
	}
}

// Node and Go print the same, byte for byte, exit the same and send the same requests, for each line.
func TestEnvironmentListCreateMatchesNode(t *testing.T) {
	dir := t.TempDir()
	envFiles(t, dir)
	for _, tc := range envLines(dir) {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			t.Parallel()
			var fakes []*envFake
			node, goOut := parityRun(t, func() http.Handler { f := &envFake{list: tc.list}; fakes = append(fakes, f); return f }, tc.argv...)
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if len(fakes) == 2 && strings.Join(fakes[0].requests, "\n") != strings.Join(fakes[1].requests, "\n") {
				t.Errorf("requests:\nNode %q\nGo   %q", fakes[0].requests, fakes[1].requests)
			}
		})
	}
}

// Pinned in-process, so they hold without Node: the lines and the requests each sends.
func TestEnvironmentListCreateCommands(t *testing.T) {
	dir := t.TempDir()
	envFiles(t, dir)
	def := filepath.Join(dir, "def.json")
	cases := []struct {
		list     string
		argv     []string
		stdin    string
		code     int
		out, err string
		requests []string
	}{
		{envListTwo, []string{"environment", "list"}, "", 0,
			"NAME        WHO       DEFINITION                                         EDITED                BY\n" +
				"shop        personal  inline                                             " + FormatDate("2026-11-20T09:05:00.000Z") + "  Ann\n" +
				"full-stack  shared    file example-org/webapp::.termag/environment.json  " + FormatDate("2026-11-21T17:45:00.000Z") + "  kai@b.c\n" +
				"gone        shared    file acme/api:next:env.json                        " + FormatDate("2026-11-22T00:00:00.000Z") + "  someone no longer in termag\n", "",
			[]string{"GET /environments"}},
		{`{"environments":[]}`, []string{"environment", "list"}, "", 0, "No environments yet. `termag environment create <name> --file <path.json>` makes one.\n", "", []string{"GET /environments"}},
		{`{"environments":[]}`, []string{"environment", "list", "--json"}, "", 0, "[]\n", "", []string{"GET /environments"}},
		{envListTwo, []string{"environment", "create", "web", "--file", def}, "", 0,
			"Created personal environment web (inline).\nNext: termag project create <box>/<name> --agent claude --new-box --environment web\n", "",
			[]string{`POST /environments {"name":"web","kind":"inline","definition":"{\"repos\":[\"example-org/webapp\"],\"resources\":\"large\"}","visibility":"personal"}`}},
		{envListTwo, []string{"environment", "create", "web", "-"}, `{"repos":["example-org/web"]}`, 0,
			"Created personal environment web (inline).\nNext: termag project create <box>/<name> --agent claude --new-box --environment web\n", "",
			[]string{`POST /environments {"name":"web","kind":"inline","definition":"{\"repos\":[\"example-org/web\"]}","visibility":"personal"}`}},
		{envListTwo, []string{"environment", "create", "web", "-"}, `{"repos":[]}`, 2, "",
			"termag: the definition names at least one repository, in \"repos\": [{ \"repo\": \"owner/name\" }]\n",
			[]string{`POST /environments {"name":"web","kind":"inline","definition":"{\"repos\":[]}","visibility":"personal"}`}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "example-org/web:dev:env/a.json"}, "", 0,
			"Created personal environment web (file example-org/web:dev:env/a.json).\nNext: termag project create <box>/<name> --agent claude --new-box --environment web\n", "",
			[]string{`POST /environments {"name":"web","kind":"pointer","file":{"repo":"example-org/web","branch":"dev","path":"env/a.json"},"visibility":"personal"}`}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "example-org/web:dev:a:b.json"}, "", 2, "",
			"termag: the file's path is letters, digits, '.', '_', '-' and '/'\n",
			[]string{`POST /environments {"name":"web","kind":"pointer","file":{"repo":"example-org/web","branch":"dev","path":"a:b.json"},"visibility":"personal"}`}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "acme/web", "--shared"}, "", 1, "",
			"termag: Only an admin creates a shared environment.\n  Drop --shared to make it yours: termag environment create web --pointer acme/web\n",
			[]string{`POST /environments {"name":"web","kind":"pointer","file":{"repo":"acme/web"},"visibility":"shared"}`}},
		// An admin's shared environment is a pointer, never inline JSON (sharedRuleError).
		{envListTwo, []string{"environment", "create", "mine-shared", "-", "--shared"}, `{"repos":["example-org/web"]}`, 2, "",
			"termag: a shared environment runs from a file on a repository's default branch, not inline JSON; point it at .termag/environment.json on its repository's default branch\n",
			[]string{`POST /environments {"name":"mine-shared","kind":"inline","definition":"{\"repos\":[\"example-org/web\"]}","visibility":"shared"}`}},
		// Every repository the definition can't use is refused, joined as the server joins them.
		{envListTwo, []string{"environment", "create", "web", "--file", filepath.Join(dir, "badrepo.json")}, "", 2, "",
			"termag: the definition: \"repos\": \"a b\" is not a GitHub repository (owner/name); the definition: \"repos\": \"<&>\" is not a GitHub repository (owner/name)\n",
			[]string{`POST /environments {"name":"web","kind":"inline","definition":"{\"repos\":[\"a b\",\"<&>\"]}","visibility":"personal"}`}},
		{envListTwo, []string{"environment", "create", "web", "--pointer", "acme:dev"}, "", 2, "",
			"termag: --pointer takes <owner/name>:<branch>:<path>, e.g. example-org/webapp:main:.termag/full-stack/environment.json; \"acme:dev\" doesn't start with owner/name\n", nil},
		{envListTwo, []string{"environment", "create", "web", "--file", filepath.Join(dir, "missing.json")}, "", 2, "", "termag: Can't read " + filepath.Join(dir, "missing.json") + "\n", nil},
		{envListTwo, []string{"environment", "create", "web"}, "", 2, "",
			"termag: Give the definition one way: --file <path.json>, - (stdin), or --pointer <owner/name>:<branch>:<path>. Usage: termag environment create <name> (--file <path.json> | - | --pointer <owner/name>:<branch>:<path>) [--shared]\n", nil},
		{envListTwo, []string{"environment", "create", "web", "x.json"}, "", 2, "",
			"termag: Unexpected \"x.json\". Usage: termag environment create <name> (--file <path.json> | - | --pointer <owner/name>:<branch>:<path>) [--shared]\n", nil},
		{envListTwo, []string{"environment", "create"}, "", 2, "",
			"termag: Missing the environment's name. Usage: termag environment create <name> (--file <path.json> | - | --pointer <owner/name>:<branch>:<path>) [--shared]\n", nil},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := &envFake{list: tc.list}
			srv := httptest.NewServer(f)
			defer srv.Close()
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			c.Stdin = strings.NewReader(tc.stdin)
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			if code := Run(tc.argv, c); code != tc.code {
				t.Errorf("exit %d, want %d (%s)", code, tc.code, errb.String())
			}
			if out.String() != tc.out {
				t.Errorf("stdout:\n%q\nwant\n%q", out.String(), tc.out)
			}
			if errb.String() != tc.err {
				t.Errorf("stderr %q, want %q", errb.String(), tc.err)
			}
			if strings.Join(f.requests, "\n") != strings.Join(tc.requests, "\n") {
				t.Errorf("requests %q, want %q", f.requests, tc.requests)
			}
		})
	}
}

// parityRunStdin is parityRun with stdin fed to both CLIs: parity_run_test.go stays identical across
// the port branches, so the piped create (`environment create <name> -`) gets its own runner here.
func parityRunStdin(t *testing.T, newSrv func() http.Handler, stdin []byte, argv ...string) (node, goOut string) {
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
		cmd.Env = []string{"HOME=" + home, "XDG_CONFIG_HOME=" + xdg, "PATH=" + os.Getenv("PATH"), "TERMAG_URL=" + host,
			"TERMAG_TELEMETRY=0", "TERMAG_AGENT_CONFIG=" + filepath.Join(home, "none.json")}
		cmd.Stdin = bytes.NewReader(stdin)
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

// A definition piped in (`-`) is created, or refused, the same by Node and Go: output, exit code and
// the request body, the definition's text (invalid UTF-8 included) as sent.
func TestEnvironmentCreateFromStdinMatchesNode(t *testing.T) {
	for _, tc := range []struct {
		stdin string
		argv  []string
		code  int // Node's exit code, so a success here is one
	}{
		{`{"repos":["example-org/webapp"],"resources":"large"}`, []string{"environment", "create", "web", "-"}, 0},
		{"{\"repos\": [\"example-org/web\"]}\n", []string{"environment", "create", "web", "-", "--json"}, 0},
		{"{\"repos\":[{\"repo\":\"Example-Org/Web\"}],\"x\":\"<&> \xff\xfe\"}", []string{"environment", "create", "web", "-"}, 0},
		// A shared environment is never inline JSON: an admin's stdin definition is refused too.
		{`{"repos":["example-org/web"]}`, []string{"environment", "create", "mine-shared", "-", "--shared"}, 2},
		{`{"repos":["example-org/web"]}`, []string{"environment", "create", "web", "-", "--shared"}, 1},
		{`{"repos":[]}`, []string{"environment", "create", "web", "-"}, 2},
		{`{"repos":["acme/web"]}`, []string{"environment", "create", "web", "-", "--json"}, 2},
		{`{"repos":`, []string{"environment", "create", "web", "-"}, 2},
		{"", []string{"environment", "create", "web", "-"}, 2},
	} {
		t.Run(strings.Join(tc.argv, " ")+" <"+tc.stdin, func(t *testing.T) {
			t.Parallel()
			var fakes []*envFake
			node, goOut := parityRunStdin(t, func() http.Handler { f := &envFake{list: envListTwo}; fakes = append(fakes, f); return f }, []byte(tc.stdin), tc.argv...)
			if !strings.HasPrefix(node, fmt.Sprintf("exit %d\n", tc.code)) {
				t.Errorf("Node now exits otherwise than %d:\n%s", tc.code, node)
			}
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if len(fakes) == 2 && strings.Join(fakes[0].requests, "\n") != strings.Join(fakes[1].requests, "\n") {
				t.Errorf("requests:\nNode %q\nGo   %q", fakes[0].requests, fakes[1].requests)
			}
		})
	}
}
