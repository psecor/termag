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

// fakePreview is an orchestrator for preview publish, revoke and request: two boxes, a few
// projects, the box credential's whoami, and answers chosen by link name or port.
type fakePreview struct {
	mu       sync.Mutex
	requests []string // every request but /usage
	polls    map[string]int
}

func newFakePreview() *fakePreview { return &fakePreview{polls: map[string]int{}} }

// log is every request, each pair of adjacent list GETs in one order: Node's resolveProject looks
// up boxes and projects with Promise.all, so which comes first is not fixed.
func (f *fakePreview) log() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := append([]string(nil), f.requests...)
	for i := 0; i+1 < len(out); i++ {
		if out[i] == "person GET /projects" && out[i+1] == "person GET /boxes" {
			out[i], out[i+1] = out[i+1], out[i]
		}
	}
	return strings.Join(out, "\n")
}

func previewLinkFor(name string, port any, audience string) map[string]any {
	return map[string]any{"id": "l-" + name, "name": name, "projectId": "p1", "workstream": "main", "port": port, "audience": audience,
		"hostMode": "localhost", "live": true, "expiresAt": "2026-11-24T10:30:00.000Z", "endedAt": nil, "endReason": nil,
		"url": "https://" + name + ".preview.example/", "host": nil}
}

func (f *fakePreview) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	raw, _ := io.ReadAll(r.Body)
	var in map[string]any
	_ = json.Unmarshal(raw, &in)
	reply := func(status int, v any) { w.WriteHeader(status); _ = json.NewEncoder(w).Encode(v) }
	refuse := func(status int, code, msg string) { reply(status, map[string]any{"error": msg, "code": code}) }
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	asBox := strings.HasPrefix(r.Header.Get("Authorization"), "Bearer tmag_")
	who := "person"
	if asBox {
		who = "box"
	}
	q := ""
	if r.URL.RawQuery != "" {
		q = "?" + r.URL.RawQuery
	}
	f.requests = append(f.requests, strings.TrimSpace(who+" "+r.Method+" "+path+q+" "+string(raw)))
	switch {
	case r.Method == "GET" && path == "/whoami":
		cred := map[string]any{"kind": "device", "deviceName": "laptop"}
		if asBox {
			cred = map[string]any{"kind": "box", "boxId": "b1"}
		}
		reply(200, map[string]any{"user": map[string]any{"email": "a@b.c", "unixUsername": "ab"}, "credential": cred})
	case r.Method == "GET" && path == "/boxes":
		reply(200, map[string]any{"boxes": []any{
			map[string]any{"id": "b1", "name": "devbox", "state": "running"},
			map[string]any{"id": "b2", "name": "other", "state": "running"},
		}})
	case r.Method == "GET" && path == "/projects":
		reply(200, map[string]any{"projects": []any{
			map[string]any{"id": "p1", "name": "web", "ref": "devbox/web", "box": map[string]any{"id": "b1", "name": "devbox"}, "workstreams": []any{"main", "feature-x"}},
			map[string]any{"id": "p2", "name": "API_Server", "ref": "devbox/API_Server", "box": map[string]any{"id": "b1", "name": "devbox"}, "workstreams": []any{}},
			map[string]any{"id": "p3", "name": "web", "ref": "other/web", "box": map[string]any{"id": "b2", "name": "other"}, "workstreams": []any{}},
		}})
	case r.Method == "POST" && path == "/preview-links":
		name, _ := in["name"].(string)
		audience, _ := in["audience"].(string)
		if in["project"] == "p3" {
			refuse(404, "not_found", "Not found")
			return
		}
		if name == "taken" {
			refuse(409, "conflict", `The name "taken" is someone else's`)
			return
		}
		link := previewLinkFor(name, in["port"], audience)
		if in["workstream"] != nil {
			link["workstream"] = in["workstream"]
		}
		res := map[string]any{"link": link, "renewed": false, "shareUrl": link["url"]}
		switch {
		case strings.HasPrefix(name, "confirm"):
			emails := in["emails"]
			if emails == nil {
				emails = []any{}
			}
			reply(202, map[string]any{"confirm": map[string]any{"url": "https://app.example/confirm/" + name, "expiresAt": "2026-11-23T10:10:00.000Z",
				"status": "/preview-links/confirm/" + name}, "audience": audience, "emails": emails})
			return
		case name == "renewed":
			res["renewed"] = true
		case name == "noted":
			res["shareUrl"] = nil
			res["note"] = "Only you and the project's collaborators can open it."
		case name == "hosted":
			link["host"] = "hosted.preview.example"
		}
		if audience == "link" {
			res["shareUrl"] = fmt.Sprint(link["url"], "?t=secret")
		}
		reply(201, res)
	case r.Method == "GET" && strings.HasPrefix(path, "/preview-links/confirm/"):
		name := strings.TrimPrefix(path, "/preview-links/confirm/")
		f.polls[name]++
		st := map[string]any{"state": "pending", "expiresAt": "2026-11-23T10:10:00.000Z", "failure": nil, "link": nil, "shareUrl": nil}
		switch name {
		case "confirmyes":
			if f.polls[name] > 1 {
				st["state"] = "confirmed"
				st["link"] = map[string]any{"id": "l9", "name": name, "port": 5173, "audience": "people", "expiresAt": "2026-11-24T10:30:00.000Z", "url": "https://confirmyes.preview.example/"}
			}
		case "confirmlink":
			st["state"] = "confirmed"
			st["link"] = map[string]any{"id": "l9", "name": name, "port": 5173, "audience": "link", "expiresAt": "2026-11-24T10:30:00.000Z", "url": "https://confirmlink.preview.example/"}
			st["shareUrl"] = "https://confirmlink.preview.example/?t=secret"
		case "confirmempty":
			st["state"] = "confirmed"
		case "confirmno":
			st["state"] = "declined"
		case "confirmexp":
			st["state"] = "expired"
		case "confirmfail":
			st["state"] = "failed"
			st["failure"] = "the port isn't listening"
		case "confirmfail2":
			st["state"] = "failed"
		}
		reply(200, st)
	case r.Method == "GET" && path == "/preview-links":
		reply(200, map[string]any{"links": []any{previewLinkFor("web", 5173, "owner"), previewLinkFor("docs", 3000, "link")}})
	case r.Method == "DELETE" && strings.HasPrefix(path, "/preview-links/"):
		l := previewLinkFor(strings.TrimPrefix(path, "/preview-links/l-"), 5173, "owner")
		l["live"], l["endedAt"], l["endReason"] = false, "2026-11-23T10:00:00.000Z", "revoked"
		reply(200, map[string]any{"link": l})
	case r.Method == "POST" && path == "/preview-link-requests":
		port, _ := in["port"].(float64)
		req := map[string]any{"id": "rq1", "port": port, "note": in["note"], "expiresAt": "2026-11-24T09:15:42.123Z"}
		switch port {
		case 5173:
			reply(201, map[string]any{"state": "pending", "repeated": false, "request": req})
		case 5174:
			reply(200, map[string]any{"state": "pending", "repeated": true, "request": req})
		case 5175:
			reply(200, map[string]any{"state": "approved", "decidedAt": "2026-11-23T08:01:59.000Z", "askAgainAfter": "2026-11-23T20:01:59.000Z", "request": req})
		case 5176:
			reply(200, map[string]any{"state": "declined", "decidedAt": nil, "request": req})
		case 5177:
			reply(200, map[string]any{"state": "expired", "decidedAt": "2026-11-22T08:00:00.000Z", "askAgainAfter": "2026-11-23T20:00:00.000Z", "request": req})
		case 5178:
			refuse(404, "not_found", "No such project")
		default:
			refuse(429, "rate_limited", "This box asked 10 times this hour; wait a while")
		}
	default:
		refuse(404, "not_found", "No such CLI endpoint")
	}
}

// previewEnv is one run's surroundings: a home with its device sign-in, optionally the box's own
// credential and a checkout to run in.
type previewEnv struct {
	box      bool   // write the box's agent config, for this orchestrator
	cwd      string // under home ("termag/projects/web"), made; "" for the test's own directory
	git      bool   // make cwd a git work tree
	repos    []string
	symHome  bool // HOME is a symlink to the real home; the CLI runs in the real path
	runtime  bool // an XDG_RUNTIME_DIR of its own (for preview run's agent socket)
	newAgent func(t *testing.T, runtime, home string) *fakeAgent
}

// previewParityRun is parityRun (parity_run_test.go) with a working directory, a box credential and
// an agent socket. Paths under the run's home and runtime directory read <home> and <run>.
func previewParityRun(t *testing.T, newSrv func() http.Handler, env previewEnv, argv ...string) (node, goOut string, agents [2]string) {
	t.Helper()
	nodeArgv := fwdNodeCLI(t)
	goArgv := []string{fwdGoBinary(t)}
	var outs [2]string
	for i, base := range [][]string{nodeArgv, goArgv} {
		srv := httptest.NewServer(newSrv())
		host := srv.URL + "/termag"
		real := t.TempDir()
		home := real
		if env.symHome {
			home = filepath.Join(t.TempDir(), "linked-home")
			if err := os.Symlink(real, home); err != nil {
				t.Fatal(err)
			}
		}
		xdg := filepath.Join(real, "xdg")
		l := newStoredLogin("tmcli_devicetokendevicetoken", "access", isoString(time.Now().Add(time.Hour)), "laptop", "a@b.c", "ab", "2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z")
		if err := SaveLogin(CredentialsPath(map[string]string{"XDG_CONFIG_HOME": xdg}, home), host, l); err != nil {
			t.Fatal(err)
		}
		agentConfig := filepath.Join(real, "none.json")
		if env.box {
			agentConfig = filepath.Join(real, "agent.config.json")
			cfg := fmt.Sprintf(`{"termag_url":"%s/ws/agent","token":"tmag_boxtokenboxtoken"}`, strings.Replace(host, "http://", "ws://", 1))
			if err := os.WriteFile(agentConfig, []byte(cfg), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		dir := ""
		if env.cwd != "" {
			dir = filepath.Join(real, env.cwd)
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			if env.git {
				if out, err := exec.Command("git", "init", "-q", dir).CombinedOutput(); err != nil {
					t.Fatalf("git init: %v %s", err, out)
				}
			}
			for _, r := range env.repos {
				if err := os.MkdirAll(filepath.Join(dir, r, ".git"), 0o755); err != nil {
					t.Fatal(err)
				}
			}
		}
		vars := []string{"HOME=" + home, "XDG_CONFIG_HOME=" + xdg, "PATH=" + os.Getenv("PATH"), "TERMAG_URL=" + host,
			"TERMAG_TELEMETRY=0", "TERMAG_AGENT_CONFIG=" + agentConfig}
		runtime := ""
		var agent *fakeAgent
		if env.runtime {
			var err error
			if runtime, err = os.MkdirTemp("", "pv"); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { os.RemoveAll(runtime) })
			vars = append(vars, "XDG_RUNTIME_DIR="+runtime)
			if env.newAgent != nil {
				agent = env.newAgent(t, runtime, real)
			}
		}
		cmd := exec.Command(base[0], append(append([]string{}, base[1:]...), argv...)...)
		cmd.Env = vars
		cmd.Dir = dir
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
		norm := func(s string) string {
			if runtime != "" {
				s = strings.ReplaceAll(s, runtime, "<run>")
			}
			return strings.ReplaceAll(s, real, "<home>")
		}
		outs[i] = norm(fmt.Sprintf("exit %d\n%s--\n%s", code, o.String(), e.String()))
		if agent != nil {
			agents[i] = norm(agent.log())
		}
	}
	return outs[0], outs[1], agents
}

var previewPublishCases = []struct {
	env  previewEnv
	argv []string
}{
	// Usage errors, in Node's order.
	{previewEnv{}, []string{"preview", "publish"}},
	{previewEnv{}, []string{"preview", "publish", ""}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", ""}},
	{previewEnv{}, []string{"preview", "publish", "devbox", "5173"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web@feat x", "5173"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/w eb", "5173"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "0"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "65536"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "0x50"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--audience", "world"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--audience", "people"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--email", "x@y.z"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--ttl", "0"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--ttl", "1.5"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--ttl", "169", "--json"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--ttl", "abc"}},
	// --ttl is Number(): hex, octal, binary and exponents too.
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--ttl", "0x10"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--ttl", "0o17", "--json"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--ttl", " 1e2 "}},
	// By name.
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "05173", "--json"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web@feature-x", "5173"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web@nope", "5173"}},
	{previewEnv{}, []string{"preview", "publish", "b1/web", "5173", "--name", "renewed"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/API_Server", "8080"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--name", ""}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--name", "noted"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--name", "hosted", "--public-host"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--audience", "link", "--ttl", "48"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--audience", "people", "--email", "x@y.z", "--email", "q@r.s"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--name", "taken"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--name", "taken", "--json"}},
	{previewEnv{}, []string{"preview", "publish", "other/web", "5173"}},
	{previewEnv{}, []string{"preview", "publish", "nobox/web", "5173"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/nope", "5173"}},
	// A sign-in made on a box: the confirm.
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--name", "confirmyes", "--audience", "people", "--email", "x@y.z"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--name", "confirmlink", "--audience", "link"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--name", "confirmlink", "--audience", "link", "--json"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--name", "confirmempty", "--audience", "link"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--name", "confirmno", "--audience", "link"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--name", "confirmexp", "--audience", "link", "--json"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--name", "confirmfail", "--audience", "link"}},
	{previewEnv{}, []string{"preview", "publish", "devbox/web", "5173", "--name", "confirmfail2", "--audience", "link"}},
	// <port> alone: the checkout this runs in, on the box the box credential names.
	{previewEnv{}, []string{"preview", "publish", "5173"}},
	{previewEnv{box: true}, []string{"preview", "publish", "5173"}},
	{previewEnv{box: true, cwd: "termag/projects/web"}, []string{"preview", "publish", "5173"}},
	{previewEnv{box: true, cwd: "termag/projects/web/src/app"}, []string{"preview", "publish", "5173", "--json"}},
	{previewEnv{box: true, cwd: "termag/projects/web/.worktrees/feature-x"}, []string{"preview", "publish", "5173"}},
	{previewEnv{box: true, cwd: "termag/projects/web/.worktrees/gone"}, []string{"preview", "publish", "5173"}},
	{previewEnv{box: true, cwd: "termag/projects/web/.worktrees"}, []string{"preview", "publish", "5173"}},
	{previewEnv{box: true, cwd: "termag/projects/.hidden"}, []string{"preview", "publish", "5173"}},
	{previewEnv{box: true, cwd: "termag/projects"}, []string{"preview", "publish", "5173"}},
	{previewEnv{box: true, cwd: "termag/projects/nope"}, []string{"preview", "publish", "5173"}},
	{previewEnv{box: true, cwd: "termag/projects/API_Server"}, []string{"preview", "publish", "5173"}},
	{previewEnv{cwd: "termag/projects/web"}, []string{"preview", "publish", "5173"}},
	// A symlinked home: the checkout is found by its resolved path.
	{previewEnv{box: true, cwd: "termag/projects/web", symHome: true}, []string{"preview", "publish", "5173"}},
	// revoke.
	{previewEnv{}, []string{"preview", "revoke"}},
	{previewEnv{}, []string{"preview", "revoke", "web"}},
	{previewEnv{}, []string{"preview", "revoke", "web", "--yes"}},
	{previewEnv{}, []string{"preview", "revoke", "docs", "--yes", "--json"}},
	{previewEnv{}, []string{"preview", "revoke", "nope", "--yes"}},
	// request.
	{previewEnv{}, []string{"preview", "request"}},
	{previewEnv{}, []string{"preview", "request", "http"}},
	{previewEnv{}, []string{"preview", "request", "5173"}},
	{previewEnv{cwd: "termag/projects/web"}, []string{"preview", "request", "5173"}},
	{previewEnv{box: true, cwd: "termag/projects/web"}, []string{"preview", "request", "5173"}},
	{previewEnv{box: true, cwd: "termag/projects/web"}, []string{"preview", "request", "5173", "--note", "the Vite \"dev\" server <x>"}},
	{previewEnv{box: true, cwd: "termag/projects/web/.worktrees/feature-x/sub"}, []string{"preview", "request", "5174"}},
	{previewEnv{box: true, cwd: "termag/projects/web"}, []string{"preview", "request", "5175"}},
	{previewEnv{box: true, cwd: "termag/projects/web"}, []string{"preview", "request", "5176"}},
	{previewEnv{box: true, cwd: "termag/projects/web"}, []string{"preview", "request", "5177"}},
	{previewEnv{box: true, cwd: "termag/projects/web"}, []string{"preview", "request", "5177", "--json"}},
	{previewEnv{box: true, cwd: "termag/projects/web"}, []string{"preview", "request", "5178"}},
	{previewEnv{box: true, cwd: "termag/projects/web"}, []string{"preview", "request", "5178", "--json"}},
	{previewEnv{box: true, cwd: "termag/projects/web"}, []string{"preview", "request", "5179"}},
	{previewEnv{box: true, cwd: "termag/projects/web", symHome: true}, []string{"preview", "request", "5173"}},
}

// Node and Go print the same, byte for byte, exit the same and send the same requests, for each line.
func TestPreviewPublishRevokeRequestMatchNode(t *testing.T) {
	for _, tc := range previewPublishCases {
		name := strings.Join(tc.argv[1:], " ")
		if tc.env.cwd != "" {
			name = tc.env.cwd + ": " + name
		}
		if tc.env.box {
			name = "box " + name
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var fakes []*fakePreview
			node, goOut, _ := previewParityRun(t, func() http.Handler { f := newFakePreview(); fakes = append(fakes, f); return f }, tc.env, tc.argv...)
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if len(fakes) == 2 && fakes[0].log() != fakes[1].log() {
				t.Errorf("requests:\nNode:\n%s\nGo:\n%s", fakes[0].log(), fakes[1].log())
			}
		})
	}
}

// previewCtx is an in-process run against a fakePreview, in dir (relative to home; "" for none).
func previewCtx(t *testing.T, f *fakePreview, box bool, dir string) (*Ctx, *bytes.Buffer, *bytes.Buffer) {
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	c, out, errb := testCtx(t)
	host := srv.URL + "/termag"
	c.Env["TERMAG_URL"] = host
	c.Env["TERMAG_AGENT_CONFIG"] = filepath.Join(c.Home, "none.json")
	writeLogin(t, c, host, time.Hour)
	if box {
		p := filepath.Join(c.Home, "agent.config.json")
		cfg := fmt.Sprintf(`{"termag_url":"%s/ws/agent","token":"tmag_boxtokenboxtoken"}`, strings.Replace(host, "http://", "ws://", 1))
		if err := os.WriteFile(p, []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		c.Env["TERMAG_AGENT_CONFIG"] = p
	}
	cwd := t.TempDir()
	if dir != "" {
		cwd = filepath.Join(c.Home, dir)
		if err := os.MkdirAll(cwd, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	old := previewCwd
	previewCwd = func(*Ctx) string { return cwd }
	t.Cleanup(func() { previewCwd = old })
	return c, out, errb
}

// Pinned in-process, so they hold without Node: the lines and the requests each sends.
func TestPreviewPublishRevokeRequestCommands(t *testing.T) {
	cases := []struct {
		box      bool
		dir      string
		argv     []string
		code     int
		out, err string
		requests []string
	}{
		{false, "", []string{"publish", "devbox/web", "5173"}, 0,
			"Published port 5173 of devbox/web as web, for you and the project's collaborators, until 2026-11-24 10:30 UTC.\nShare: https://web.preview.example/\n", "",
			[]string{"person GET /boxes", "person GET /projects", `person POST /preview-links {"project":"p1","workstream":"main","port":5173,"name":"web","audience":"owner"}`}},
		{false, "", []string{"publish", "devbox/API_Server@main", "8080", "--audience", "people", "--email", "x@y.z", "--ttl", "0x10", "--public-host"}, 0,
			"Published port 8080 of devbox/API_Server as api-server, for the people named, you and the project's collaborators, until 2026-11-24 10:30 UTC.\nShare: https://api-server.preview.example/\n", "",
			[]string{"person GET /boxes", "person GET /projects", `person POST /preview-links {"project":"p2","workstream":"main","port":8080,"name":"api-server","audience":"people","emails":["x@y.z"],"ttlHours":16,"hostMode":"public"}`}},
		{false, "", []string{"publish", "devbox/web@feature-x", "5173", "--audience", "link"}, 0,
			"Published port 5173 of devbox/web@feature-x as web-feature-x, for anyone signed in to termag with the link, until 2026-11-24 10:30 UTC.\nShare this link; it carries the link's token and is shown only now:\n  https://web-feature-x.preview.example/?t=secret\n", "", nil},
		{false, "", []string{"publish", "devbox/web", "5173", "--ttl", "1.5"}, 2, "", "termag: --ttl takes a whole number of hours, 1 to 168\n", []string{}},
		{false, "", []string{"publish", "other/web", "5173"}, 3, "", "termag: Preview links aren't available for other/web (they're off, or it isn't your project or shared with you)\n", nil},
		{false, "", []string{"publish", "devbox/web", "5173", "--name", "confirmyes", "--audience", "people", "--email", "x@y.z"}, 0,
			"Open this link to confirm sharing with x@y.z: https://app.example/confirm/confirmyes\n(This sign-in was made on a box, so sharing beyond you needs your click in the browser. Waiting…)\n" +
				"Published port 5173 of devbox/web as confirmyes, for the people named, you and the project's collaborators, until 2026-11-24 10:30 UTC.\nShare: https://confirmyes.preview.example/\n", "", nil},
		{false, "", []string{"publish", "devbox/web", "5173", "--name", "confirmno", "--audience", "link", "--json"}, 1, "",
			"Open this link to confirm sharing with anyone signed in to termag with the link: https://app.example/confirm/confirmno\n(This sign-in was made on a box, so sharing beyond you needs your click in the browser. Waiting…)\n" +
				`{"error":{"code":"failed","message":"Declined in the browser; nothing was published"}}` + "\n", nil},
		{true, "termag/projects/web/.worktrees/feature-x/src", []string{"publish", "5173"}, 0,
			"Published port 5173 of devbox/web@feature-x as web-feature-x, for you and the project's collaborators, until 2026-11-24 10:30 UTC.\nShare: https://web-feature-x.preview.example/\n", "",
			[]string{"box GET /whoami", "person GET /projects", `person POST /preview-links {"project":"p1","workstream":"feature-x","port":5173,"name":"web-feature-x","audience":"owner"}`}},
		{false, "termag/projects/web", []string{"publish", "5173"}, 2, "", "termag: " + previewNotACheckout + "\n", []string{}},
		{false, "", []string{"revoke", "web", "--yes"}, 0, "Revoked web. The name stays yours for 30 days.\n", "", []string{"person GET /preview-links", "person DELETE /preview-links/l-web"}},
		{false, "", []string{"revoke", "web"}, 2, "", "termag: Revoke web (port 5173), ending it for everyone using it: pass --yes to confirm when no terminal is attached\n", []string{"person GET /preview-links"}},
		{true, "termag/projects/web", []string{"request", "5173", "--note", "vite"}, 0,
			"Asked the box's owner to share port 5173 of web (request rq1).\nThey decide in termag or on Slack, until 2026-11-24 09:15 UTC. Nothing is shared until they do.\n", "",
			[]string{`box POST /preview-link-requests {"project":"web","workstream":"main","port":5173,"note":"vite"}`}},
		{true, "termag/projects/web/.worktrees/feature-x", []string{"request", "5175"}, 0,
			"The owner published port 5175 of web@feature-x at 2026-11-23 08:01 UTC. Ask them for the link; it isn't shown here. (request rq1)\nThey won't be asked about this port again before 2026-11-23 20:01 UTC.\n", "", nil},
		{true, "termag/projects/web", []string{"request", "5178"}, 3, "", "termag: Preview link requests aren't available for web (they're off, or the project isn't on this box)\n", nil},
		{false, "termag/projects/web", []string{"request", "5173"}, 2, "", "termag: This isn't a termag box: `termag preview request` asks a box's owner, from the box\n", []string{}},
		{true, "", []string{"request", "5173"}, 2, "", "termag: Run this in a workstream's checkout on its box (~/termag/projects/<project>)\n", []string{}},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := newFakePreview()
			c, out, errb := previewCtx(t, f, tc.box, tc.dir)
			if code := Run(append([]string{"preview"}, tc.argv...), c); code != tc.code {
				t.Errorf("exit %d, want %d (stderr %q)", code, tc.code, errb.String())
			}
			if out.String() != tc.out {
				t.Errorf("stdout %q\n  want %q", out.String(), tc.out)
			}
			if errb.String() != tc.err {
				t.Errorf("stderr %q\n  want %q", errb.String(), tc.err)
			}
			if tc.requests != nil && f.log() != strings.Join(tc.requests, "\n") {
				t.Errorf("requests %q\n    want %q", f.log(), strings.Join(tc.requests, "\n"))
			}
		})
	}
}

func TestPreviewSuggestName(t *testing.T) {
	for _, tc := range []struct{ project, ws, want string }{
		{"web", "main", "web"}, {"web", "feature-x", "web-feature-x"}, {"API_Server", "main", "api-server"},
		{"--a", "main", ""}, {"ab", "main", ""}, {"abc", "main", "abc"},
		{"Kelvin", "main", "kelvin"},      // Kelvin's K lowers to k
		{"İstanbul", "main", "i-stanbul"}, // İ lowers to i and a combining dot
		{strings.Repeat("a", 39) + "-b", "main", strings.Repeat("a", 39)},
	} {
		if got := previewSuggestName(tc.project, tc.ws); got != tc.want {
			t.Errorf("suggestName(%q, %q) = %q, want %q", tc.project, tc.ws, got, tc.want)
		}
	}
}

// jsTemplate is `${v}`: JSON null is "null" (a template literal prints null as null), not undefined.
func TestJsTemplate(t *testing.T) {
	for in, want := range map[any]string{nil: "null", "x": "x", 2.5: "2.5", true: "true"} {
		if got := jsTemplate(in); got != want {
			t.Errorf("jsTemplate(%v): %q, want %q", in, got, want)
		}
	}
}
