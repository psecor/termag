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

// fakeAskBox is the orchestrator for `termag ask --new-box`: fakeProjects' boxes, projects and
// environments, and fakeAsk's /ask routes. On top of those:
//
//   - devbox/multi is a multi-repo project already there: a bare ask of it is refused 409
//     repo_required with its repositories, web and api;
//   - parked/app is on a stopped box: an ask of it is refused 409 box_offline until the box is up,
//     and POST /boxes/:id/start starts it (up by the next list);
//   - a box named quota is refused 413 quota_exceeded, throttled 429 rate_limited (Retry-After 30).
type fakeAskBox struct {
	mu       sync.Mutex
	projects *fakeProjects
	ask      *fakeAsk
	requests []string // every request but /usage, the lists and polls
}

var fakeBoxStartRE = regexp.MustCompile(`^/boxes/([^/]+)/start$`)

func newFakeAskBox() *fakeAskBox {
	f := &fakeAskBox{projects: newFakeProjects(), ask: newFakeAsk()}
	f.projects.addProject(f.projects.boxes[0], "multi", "claude")
	f.projects.addProject(f.projects.boxes[1], "app", "claude")
	return f
}

func (f *fakeAskBox) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	raw, _ := io.ReadAll(r.Body)
	r.Body = io.NopCloser(strings.NewReader(string(raw)))
	var in map[string]any
	_ = json.Unmarshal(raw, &in)
	route := r.Method + " " + path
	if path != "/usage" && route != "GET /boxes" && route != "GET /projects" && !strings.HasPrefix(route, "GET /ask/messages/") {
		f.mu.Lock()
		f.requests = append(f.requests, strings.TrimSpace(route+" "+string(raw)))
		f.mu.Unlock()
	}
	refuse := func(status int, body any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}
	switch {
	case route == "POST /boxes" && in["name"] == "quota":
		refuse(413, map[string]any{"error": "You are at your box quota (10 of 10)", "code": "quota_exceeded"})
		return
	case route == "POST /boxes" && in["name"] == "throttled":
		w.Header().Set("Retry-After", "30")
		refuse(429, map[string]any{"error": "Too many requests; slow down", "code": "rate_limited"})
		return
	case fakeBoxStartRE.MatchString(path) && r.Method == "POST":
		p := f.projects
		p.mu.Lock()
		b := p.box(fakeBoxStartRE.FindStringSubmatch(path)[1])
		if b != nil {
			b["state"], b["agentConnected"] = "starting", false
		}
		p.mu.Unlock()
		if b == nil {
			refuse(404, map[string]any{"error": "No such box", "code": "not_found"})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"box": b})
		return
	case route == "POST /ask":
		target, _ := in["target"].(string)
		if target == "devbox/multi" {
			refuse(409, map[string]any{"error": "devbox/multi holds several repositories; name one as devbox/multi:<repo>", "code": "repo_required", "status": "rejected", "repos": []any{"web", "api"}})
			return
		}
		p := f.projects
		p.mu.Lock()
		state := ""
		for _, b := range p.boxes {
			if b["name"] == strings.Split(target, "/")[0] {
				state, _ = b["state"].(string)
			}
		}
		p.mu.Unlock()
		if state == "stopped" {
			refuse(409, map[string]any{"error": "parked is stopped", "code": "box_offline", "status": "rejected", "message": in["messageId"], "thread": nil})
			return
		}
		f.ask.ServeHTTP(w, r)
		return
	case strings.HasPrefix(path, "/ask"):
		f.ask.ServeHTTP(w, r)
		return
	}
	f.projects.ServeHTTP(w, r)
}

var askNewBoxLines = [][]string{
	// Usage, in Node's order.
	{"ask", "--new-box"},
	{"ask", "--new-box", "nb/app"},
	{"ask", "--new-box", "nb/app", "hi", "--thread", "thread00001"},
	{"ask", "--new-box", "nb/app@ws", "hi"},
	{"ask", "--new-box", "nb/x.y", "hi"},
	{"ask", "--new-box", "nb/app", "hi", "--size", "huge"},
	{"ask", "--new-box", "nb/app", "hi", "--disk", "49"},
	{"ask", "--new-box", "nb/app", "hi", "--from", "webapp", "--from", " "},
	{"ask", "--new-box", "nb/app", "hi", "--environment", "Bad_Name"},
	{"ask", "--new-box", "nb/app", "hi", "--environment", "shop", "--from", "webapp"},
	{"ask", "--new-box", "nb/app", "hi", "--timeout", "0"},
	{"ask", "--new-box", "nb/app", "  "},
	{"ask", "nb/app", "hi", "--size", "small"},
	// A new box and project, then the ask.
	{"ask", "--new-box", "nb/app", "What is in here?", "--title", "Look around"},
	{"ask", "--new-box", "nb/app", "What is in here?", "--json"},
	{"ask", "--new-box", "nb/app", "hi", "--no-wait", "--size", "LARGE", "--disk", "60"},
	{"ask", "--new-box", "nb/app", "hi", "--from", "webapp", "--model", "opus", "--effort", "high"},
	{"ask", "--new-box", "nb/app", "hi", "--from", "webapp", "--model", "fireworks:kimi-k3"},
	{"ask", "--new-box", "nb/app", "hi", "--from", "https://github.com/acme/bare"},
	{"ask", "--new-box", "nb/app", "hi", "--from", "https://github.com/acme/big"},
	// Several --from: a multi-repo project, asked at its first checkout unless :<repo> names one.
	{"ask", "--new-box", "nb/app", "hi", "--from", "acme/web", "--from", "acme/api"},
	{"ask", "--new-box", "nb/app", "hi", "--from", "acme/web", "--from", "acme/api", "--json"},
	{"ask", "--new-box", "nb/app:api", "hi", "--from", "acme/web", "--from", "acme/api"},
	{"ask", "--new-box", "pooled/shop", "hi", "--environment", "shop"},
	{"ask", "--new-box", "nb/e", "hi", "--environment", "changed"},
	// Already there: a warm box, a multi-repo project, a stopped box with and without the project.
	{"ask", "--new-box", "warm/app", "hi"},
	{"ask", "--new-box", "devbox/existing", "hi", "--no-wait"},
	{"ask", "--new-box", "devbox/multi", "hi"},
	{"ask", "--new-box", "devbox/multi", "hi", "--json"},
	{"ask", "--new-box", "parked/app", "hi"},
	{"ask", "--new-box", "parked/app", "hi", "--no-wait"},
	{"ask", "--new-box", "parked/new", "hi"},
	// Failures: a box that failed with its project waiting, one that fails now, a refused project.
	{"ask", "--new-box", "failbox/app", "hi"},
	{"ask", "--new-box", "doomed/app", "hi"},
	{"ask", "--new-box", "nb/bad", "hi", "--from", "acme/web", "--from", "acme/api"},
	{"ask", "--new-box", "nb/bad", "hi", "--json"},
	{"ask", "--new-box", "oldprov/app", "hi"},
	// 413 quota_exceeded is exit 7, 429 rate_limited exit 8, with and without --json.
	{"ask", "--new-box", "quota/app", "hi"},
	{"ask", "--new-box", "quota/app", "hi", "--json"},
	{"ask", "--new-box", "throttled/app", "hi"},
	{"ask", "--new-box", "throttled/app", "hi", "--json"},
}

var askMessageIDRE = regexp.MustCompile(`"messageId":"[^"]*"`)

// Node and Go print the same, byte for byte, exit the same, and send the same requests (the
// ask's messageId aside, which each CLI makes up), for each `ask --new-box` line.
func TestAskNewBoxMatchesNode(t *testing.T) {
	nodeOuts, goOuts := make([]string, len(askNewBoxLines)), make([]string, len(askNewBoxLines))
	t.Cleanup(func() { paritySaveDemo(t, "ask-new-box", nodeOuts, goOuts) })
	for i, argv := range askNewBoxLines {
		t.Run(strings.Join(argv[1:], " "), func(t *testing.T) {
			t.Parallel()
			var fakes []*fakeAskBox
			node, goOut := parityRun(t, func() http.Handler { f := newFakeAskBox(); fakes = append(fakes, f); return f }, argv...)
			nodeOuts[i] = "$ termag " + strings.Join(argv, " ") + "\n" + node
			goOuts[i] = "$ termag " + strings.Join(argv, " ") + "\n" + goOut
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if len(fakes) == 2 {
				n := askMessageIDRE.ReplaceAllString(strings.Join(fakes[0].requests, "\n"), `"messageId":"<id>"`)
				g := askMessageIDRE.ReplaceAllString(strings.Join(fakes[1].requests, "\n"), `"messageId":"<id>"`)
				if n != g {
					t.Errorf("requests:\nNode:\n%s\nGo:\n%s", n, g)
				}
				if fakes[0].projects.allRequests() != fakes[1].projects.allRequests() {
					t.Errorf("box and project requests, lookups and polls included:\nNode:\n%s\nGo:\n%s", fakes[0].projects.allRequests(), fakes[1].projects.allRequests())
				}
			}
		})
	}
}

// The ask --new-box lines reach what they are named for, in Go alone (no Node needed).
func TestAskNewBoxPaths(t *testing.T) {
	cases := []struct {
		argv []string
		exit int
		want []string
	}{
		{[]string{"ask", "--new-box", "nb/app", "hi", "--from", "acme/web", "--from", "acme/api"}, 0,
			[]string{`POST /boxes {"name":"nb","from":["acme/web","acme/api"],"createdFor":"ask","setupEnabled":true,"useRepoSetup":true}`,
				`"from":["acme/web","acme/api"]`, `"target":"nb/app:web"`, `"newBox":true`, "termag: asking nb/app:web, the first --from's checkout; name another as nb/app:<repo>"}},
		{[]string{"ask", "--new-box", "devbox/multi", "hi"}, 0, []string{`"target":"devbox/multi:web"`, "the project's first repository"}},
		{[]string{"ask", "--new-box", "parked/app", "hi"}, 0, []string{"POST /boxes/b2/start", "termag: parked is stopped; starting it, then asking"}},
		{[]string{"ask", "--new-box", "nb/app", "hi", "--from", "https://github.com/acme/bare"}, 0,
			[]string{`acme/bare's .termag/environment.json says "setupEnabled": false, but an ask needs termag setup, so nb has it on`}},
		{[]string{"ask", "--new-box", "nb/bad", "hi"}, 2, []string{"Box nb is still being created, but the project was not created: That name is reserved. Retry with `termag ask --new-box nb/bad -`"}},
		{[]string{"ask", "--new-box", "quota/app", "hi"}, 7, []string{"retry: never"}},
		{[]string{"ask", "--new-box", "throttled/app", "hi"}, 8, []string{"wait at least 30 s"}},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv[1:], " "), func(t *testing.T) {
			t.Parallel()
			f := newFakeAskBox()
			out := goRunAgainst(t, f, tc.argv...)
			all := out + "\n" + strings.Join(f.requests, "\n")
			if !strings.HasPrefix(out, fmt.Sprintf("exit %d\n", tc.exit)) {
				t.Errorf("want exit %d:\n%s", tc.exit, out)
			}
			for _, w := range tc.want {
				if !strings.Contains(all, w) {
					t.Errorf("missing %q in\n%s", w, all)
				}
			}
		})
	}
}

// goRunAgainst is parityRun's Go half alone: the binary against h, signed in, as "exit N\n<stdout>--\n<stderr>".
func goRunAgainst(t *testing.T, h http.Handler, argv ...string) string {
	t.Helper()
	srv := httptest.NewServer(h)
	defer srv.Close()
	host := srv.URL + "/termag"
	home := t.TempDir()
	xdg := filepath.Join(home, "xdg")
	l := newStoredLogin("tmcli_devicetokendevicetoken", "access", isoString(time.Now().Add(time.Hour)), "laptop", "a@b.c", "ab", "2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z")
	if err := SaveLogin(CredentialsPath(map[string]string{"XDG_CONFIG_HOME": xdg}, home), host, l); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(fwdGoBinary(t), argv...)
	cmd.Env = []string{"HOME=" + home, "XDG_CONFIG_HOME=" + xdg, "PATH=" + os.Getenv("PATH"), "TERMAG_URL=" + host,
		"TERMAG_TELEMETRY=0", "TERMAG_AGENT_CONFIG=" + filepath.Join(home, "none.json")}
	var o, e bytes.Buffer
	cmd.Stdout, cmd.Stderr = &o, &e
	err := cmd.Run()
	code := 0
	if ee, ok := err.(*exec.ExitError); ok {
		code = ee.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf("exit %d\n%s--\n%s", code, o.String(), e.String())
}
