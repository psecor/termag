package cli

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeProjects is an orchestrator for project create: boxes, projects and environments, with
// answers chosen by name to cover each of the create's paths (an old orchestrator, a restore, a
// flag that's off, a race, a refusal, a warm box, a repository's setup and disk).
type fakeProjects struct {
	mu       sync.Mutex
	n        int
	boxes    []map[string]any
	projects []map[string]any
	requests []string // every request but the lists and /usage
	usage    []string // the usage reports' bodies
	// all is every request but /usage, the GET /boxes and /projects lookups and polls included,
	// for the Node comparison (allRequests).
	all []string
}

// allRequests is f.all with each run of adjacent list GETs sorted: Node looks up boxes and
// projects with Promise.all, so their order within one lookup is not fixed. Their count is.
func (f *fakeProjects) allRequests() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	isList := func(r string) bool { return r == "GET /boxes" || r == "GET /projects" }
	out := append([]string(nil), f.all...)
	for i := 0; i < len(out); {
		j := i
		for j < len(out) && isList(out[j]) {
			j++
		}
		if j > i {
			sort.Strings(out[i:j])
			i = j
		} else {
			i++
		}
	}
	return strings.Join(out, "\n")
}

func newFakeProjects() *fakeProjects {
	f := &fakeProjects{}
	f.addBox("devbox", "running")
	f.addBox("parked", "stopped")
	failed := f.addBox("failbox", "failed")
	failed["error"] = "EC2 said no"
	f.addProject(failed, "app", "claude")
	f.addProject(f.boxes[0], "existing", "codex")
	return f
}

func (f *fakeProjects) id(prefix string) string { f.n++; return fmt.Sprintf("%s%d", prefix, f.n) }

func (f *fakeProjects) addBox(name, state string) map[string]any {
	b := map[string]any{"id": f.id("b"), "name": name, "addressable": true, "state": state, "agentConnected": state == "running",
		"error": nil, "size": "small", "instanceType": "m8g.large", "diskGiB": 120, "setupEnabled": true, "projects": []any{}}
	f.boxes = append(f.boxes, b)
	return b
}

func (f *fakeProjects) addProject(box map[string]any, name, provider string) map[string]any {
	p := map[string]any{"id": f.id("p"), "name": name, "ref": fmt.Sprint(box["name"], "/", name), "provider": provider, "status": "idle",
		"box": map[string]any{"id": box["id"], "name": box["name"]}}
	f.projects = append(f.projects, p)
	return p
}

func (f *fakeProjects) box(id string) map[string]any {
	for _, b := range f.boxes {
		if b["id"] == id {
			return b
		}
	}
	return nil
}

func (f *fakeProjects) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	raw, _ := io.ReadAll(r.Body)
	var in map[string]any
	_ = json.Unmarshal(raw, &in)
	reply := func(status int, v any) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}
	refuse := func(status int, code, msg string) { reply(status, map[string]any{"error": msg, "code": code}) }
	switch {
	case path == "/usage":
		f.usage = append(f.usage, string(raw))
		w.WriteHeader(204)
		return
	}
	f.all = append(f.all, strings.TrimSpace(r.Method+" "+path+" "+string(raw)))
	switch {
	case r.Method == "GET" && path == "/boxes":
		reply(200, map[string]any{"boxes": f.boxes})
		// A box launching is up by the next look; one called doomed fails instead.
		for _, b := range f.boxes {
			if b["state"] == "starting" { // a box start --wait (or an ask's) is up by the next look
				b["state"], b["agentConnected"] = "running", true
			}
			if b["state"] == "provisioning" {
				if b["name"] == "doomed" {
					b["state"], b["error"] = "failed", "no capacity"
				} else {
					b["state"], b["agentConnected"] = "running", true
				}
			}
		}
		return
	case r.Method == "GET" && path == "/projects":
		reply(200, map[string]any{"projects": f.projects})
		return
	}
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+path+" "+string(raw)))
	switch {
	case r.Method == "GET" && strings.HasPrefix(path, "/environments/"):
		name := strings.TrimSuffix(strings.TrimPrefix(path, "/environments/"), "/resolved")
		switch name {
		case "shop", "changed":
			reply(200, map[string]any{"repos": []any{map[string]any{"repo": "acme/web", "branch": "next"}, map[string]any{"repo": "acme/api", "branch": nil}}})
		case "empty":
			reply(200, map[string]any{"repos": []any{}})
		default:
			refuse(404, "not_found", "No such environment")
		}
	case r.Method == "POST" && path == "/boxes":
		name, _ := in["name"].(string)
		for _, b := range f.boxes {
			if b["name"] == name && b["name"] != "failbox" {
				refuse(409, "conflict", fmt.Sprintf("A box named \"%s\" already exists", name))
				return
			}
		}
		if name == "failbox" {
			refuse(409, "conflict", "failbox/app waits on that box; Retry on the project relaunches it")
			return
		}
		if name == "ghostbox" {
			// Made, then terminated before the orchestrator read it back (the list leaves out terminated boxes).
			reply(201, map[string]any{"box": nil, "claimed": false})
			return
		}
		b := f.addBox(name, "provisioning")
		b["agentConnected"] = false
		res := map[string]any{"box": b, "claimed": false}
		if s, ok := in["size"].(string); ok {
			b["size"] = s
		}
		if d, ok := in["diskGiB"].(float64); ok {
			b["diskGiB"] = d
			if d < 120 {
				b["diskGiB"] = 120
				res["disk"] = map[string]any{"requestedGiB": d, "diskGiB": 120, "raised": true, "floorKnown": true}
			}
		}
		if s, ok := in["setupEnabled"].(bool); ok {
			b["setupEnabled"] = s
		}
		if in["flavor"] == "minimal" {
			b["flavor"] = "minimal"
		}
		if d, ok := in["diskGiB"].(float64); ok && name == "unsure" {
			res["disk"] = map[string]any{"requestedGiB": d, "diskGiB": d, "raised": false, "floorKnown": false}
		}
		from, _ := in["from"].(string)
		if strings.HasSuffix(from, "/bare") {
			applied := in["setupEnabled"] != true
			res["repoSetup"] = map[string]any{"setupEnabled": false, "repos": []any{"acme/bare"}, "applied": applied}
			if applied {
				b["setupEnabled"] = false
			}
		}
		if strings.HasSuffix(from, "/big") {
			b["size"] = "4vcpu-32gib"
			b["instanceType"] = nil
			res["warnings"] = []any{`acme/big's .termag/environment.json: "resources" is "xl"`}
		}
		if in["environment"] == "shop" {
			res["warnings"] = []any{"shop's file, acme/web:env:x.json, is not there"}
		}
		switch name {
		case "warm":
			b["state"], b["agentConnected"] = "running", true
			res["claimed"] = true
		case "pooled":
			res["claimed"] = true
			res["pool"] = "environment"
		case "noclaim":
			delete(res, "claimed")
		}
		reply(201, res)
	case r.Method == "POST" && strings.HasSuffix(path, "/clone/retry"):
		id := strings.TrimSuffix(strings.TrimPrefix(path, "/projects/"), "/clone/retry")
		for _, p := range f.projects {
			if p["id"] == id {
				old := f.box(p["box"].(map[string]any)["id"].(string))
				var kept []map[string]any
				for _, b := range f.boxes {
					if b["id"] != old["id"] {
						kept = append(kept, b)
					}
				}
				f.boxes = kept
				nb := f.addBox(old["name"].(string), "provisioning")
				nb["agentConnected"] = false
				p["box"] = map[string]any{"id": nb["id"], "name": nb["name"]}
				reply(200, map[string]any{"project": p})
				return
			}
		}
		refuse(404, "not_found", "No such project")
	case r.Method == "POST" && path == "/projects":
		box := f.box(fmt.Sprint(in["boxId"]))
		name, _ := in["name"].(string)
		agent, _ := in["agent"].(string)
		if box == nil {
			refuse(404, "not_found", "No such box")
			return
		}
		if name == "ghost" {
			// Made, then gone before the orchestrator read it back (backend projectView finds nothing).
			reply(201, map[string]any{"project": nil, "repoUrl": nil, "restored": false, "model": in["model"], "effort": in["effort"]})
			return
		}
		for _, p := range f.projects {
			if p["name"] == name && p["box"].(map[string]any)["id"] == box["id"] {
				refuse(409, "conflict", fmt.Sprintf("A project named \"%s\" already exists on %s.", name, box["name"]))
				return
			}
		}
		if box["state"] == "provisioning" && box["name"] == "oldprov" {
			refuse(409, "conflict", "The box's agent is not connected yet.")
			return
		}
		switch name {
		case "bad":
			refuse(400, "failed", "That name is reserved.")
			return
		case "racing":
			f.addProject(box, name, "claude")
			refuse(409, "conflict", "Another create got there first")
			return
		}
		if in["environment"] == "changed" {
			refuse(409, "environment_repos_changed", "changed changed since you read it.")
			return
		}
		p := f.addProject(box, name, agent)
		res := map[string]any{"project": p, "repoUrl": nil, "restored": false, "model": in["model"], "effort": in["effort"]}
		if m, ok := in["model"].(string); ok && strings.HasPrefix(m, "fireworks") {
			res["model"] = "fireworks:accounts/fireworks/models/kimi-k3"
		}
		if froms, ok := in["from"].([]any); ok { // a multi-repo project: a checkout of each, in --from order
			var repos []any
			for _, x := range froms {
				name := fmt.Sprint(x)
				repos = append(repos, map[string]any{"name": name[strings.LastIndex(name, "/")+1:], "url": "https://github.com/acme/" + name})
			}
			res["repos"] = repos
			res["repoUrl"] = repos[0].(map[string]any)["url"] // as cliLifecyclePrisma: the first source's
		}
		if from, ok := in["from"].(string); ok {
			if strings.Contains(from, "://") {
				res["repoUrl"] = from
			} else {
				res["repoUrl"] = "https://github.com/example-org/" + from + ".git"
			}
		}
		if in["environment"] == "shop" {
			res["repos"] = []any{map[string]any{"name": "web", "url": "https://github.com/acme/web"}, map[string]any{"name": "api", "url": "https://github.com/acme/api"}}
			res["warnings"] = []any{"shop's file, acme/web:env:x.json, is not there"}
		}
		switch name {
		case "old", "fromold":
			delete(res, "model")
			delete(res, "effort")
			delete(res, "repoUrl")
			delete(res, "restored")
		case "off":
			res["model"], res["effort"] = nil, nil
			res["modelIgnored"] = "choosing the model is not on for you yet"
			res["effortIgnored"] = "choosing the effort is not on for you yet"
		case "back":
			res["restored"], res["model"], res["effort"], res["repoUrl"] = true, "haiku", "high", nil
		case "back2":
			res["restored"], res["model"], res["effort"], res["repoUrl"] = true, nil, nil, nil
		case "odd":
			res["model"] = "sonnet" // a new project on another model than asked
		}
		reply(201, res)
	default:
		refuse(404, "not_found", "No such CLI endpoint")
	}
}

var projectCreateLines = [][]string{
	// Usage errors, in Node's order.
	{"project", "create"},
	{"project", "create", "devbox"},
	{"project", "create", "a/b/c", "--agent", "claude"},
	{"project", "create", "devbox/bad name", "--agent", "claude"},
	{"project", "create", "devbox/x"},
	{"project", "create", "devbox/x", "--agent="},
	{"project", "create", "devbox/x", "--agent", "claude", "--from", "  "},
	{"project", "create", "devbox/x", "--agent", "claude", "--environment", "Bad_Name"},
	{"project", "create", "devbox/x", "--agent", "claude", "--environment", "shop", "--from", "webapp"},
	{"project", "create", "devbox/x", "--agent", "claude", "--timeout", "5"},
	{"project", "create", "devbox/x", "--agent", "claude", "--size", "small"},
	{"project", "create", "devbox/x", "--agent", "claude", "--setup"},
	{"project", "create", "devbox/x", "--agent", "claude", "--no-setup"},
	{"project", "create", "devbox/x", "--agent", "claude", "--disk", "200"},
	{"project", "create", "nb/x", "--agent", "claude", "--new-box", "--size", "huge"},
	{"project", "create", "nb/x", "--agent", "claude", "--new-box", "--disk", "49"},
	{"project", "create", "nb/x", "--agent", "claude", "--new-box", "--disk", "1e2"},
	{"project", "create", "nb/x", "--agent", "claude", "--new-box", "--setup", "--no-setup"},
	{"project", "create", "n.b/x", "--agent", "claude", "--new-box"},
	{"project", "create", "nb/x", "--agent", "claude", "--new-box", "--timeout", "0"},
	// --timeout is Number(): binary and octal literals too (0o170 is 120 s), the rest refused.
	{"project", "create", "nb/x", "--agent", "claude", "--new-box", "--timeout", "0o170"},
	{"project", "create", "nb/x", "--agent", "claude", "--new-box", "--timeout", "0B1111000", "--json"},
	{"project", "create", "devbox/x", "--agent", "claude", "--timeout", "0o170"},
	{"project", "create", "nb/x", "--agent", "claude", "--new-box", "--timeout", "0o9"},
	{"project", "create", "nb/x", "--agent", "claude", "--new-box", "--timeout", "0b"},
	// --model is compared after toLowerCase(): Kelvin's K (U+212A) lowers to k, İ to i plus a dot.
	{"project", "create", "devbox/x", "--agent", "claude", "--model", "HAI\u212aU"},
	{"project", "create", "devbox/x", "--agent", "claude", "--model", "OPUS", "--json"},
	{"project", "create", "devbox/x", "--agent", "claude", "--model", "HA\u0130KU"},
	{"project", "create", "devbox/x", "--agent", "claude", "--model", "FIREWOR\u212aS:kimi-k3"},
	{"project", "create", "devbox/x", "--agent", "claude", "--effort", "HIGH"},
	{"project", "create", "devbox/x", "--agent", "codex", "--model", "opus"},
	{"project", "create", "devbox/x", "--agent", "claude", "--model", "gpt-5"},
	{"project", "create", "devbox/x", "--agent", "claude", "--model", "codex:gpt-6.2-sol"},
	{"project", "create", "devbox/x", "--agent", "claude-chat", "--model", "codex:"},
	{"project", "create", "devbox/x", "--agent", "cursor", "--model", "fireworks:kimi-k3"},
	{"project", "create", "devbox/x", "--agent", "claude", "--model", "fireworks:"},
	{"project", "create", "devbox/x", "--agent", "claude", "--model", "fireworksx"},
	{"project", "create", "devbox/x", "--agent", "claude-chat", "--effort", "ultra"},
	// On an existing box.
	{"project", "create", "devbox/new", "--agent", "claude"},
	{"project", "create", "devbox/new", "--agent", "claude", "--json"},
	{"project", "create", "b1/new", "--agent", "claude"}, // the box by id
	{"project", "create", "nobox/new", "--agent", "claude"},
	{"project", "create", "devbox/existing", "--agent", "claude"},
	{"project", "create", "devbox/existing", "--agent", "claude", "--if-not-exists"},
	{"project", "create", "devbox/existing", "--agent", "claude", "--if-not-exists", "--json"},
	{"project", "create", "devbox/racing", "--agent", "claude", "--if-not-exists"},
	{"project", "create", "devbox/racing", "--agent", "claude"},
	{"project", "create", "devbox/bad", "--agent", "claude"},
	{"project", "create", "devbox/bad", "--agent", "claude", "--json"},
	{"project", "create", "devbox/g", "--agent", "claude", "--from", "webapp"},
	{"project", "create", "devbox/g", "--agent", "claude", "--from", "https://github.com/acme/web"},
	{"project", "create", "devbox/fromold", "--agent", "claude", "--from", "webapp"},
	{"project", "create", "devbox/back", "--agent", "claude", "--from", "webapp", "--model", "opus", "--effort", "max"},
	{"project", "create", "devbox/back", "--agent", "claude", "--model", "haiku", "--effort", "high"},
	{"project", "create", "devbox/back", "--agent", "claude", "--effort", "default"},
	{"project", "create", "devbox/back2", "--agent", "claude", "--model", "opus", "--effort", "default"},
	{"project", "create", "devbox/back2", "--agent", "claude", "--effort", "low"},
	{"project", "create", "devbox/fast", "--agent", "claude", "--model", " Opus "},
	{"project", "create", "devbox/gpt", "--agent", "claude-chat", "--model", "Codex:gpt-6.2-sol"},
	{"project", "create", "devbox/kimi", "--agent", "claude-chat", "--model", "Fireworks:kimi-k3"},
	{"project", "create", "devbox/pi", "--agent", "pi", "--model", "fireworks"},
	{"project", "create", "devbox/old", "--agent", "claude", "--model", "haiku", "--effort", "max"},
	{"project", "create", "devbox/old", "--agent", "claude", "--effort", "default"},
	{"project", "create", "devbox/off", "--agent", "claude", "--model", "opus", "--effort", "XHigh"},
	{"project", "create", "devbox/odd", "--agent", "claude", "--model", "opus"},
	{"project", "create", "devbox/shop", "--agent", "claude", "--environment", " Shop "},
	{"project", "create", "devbox/shop", "--agent", "claude", "--environment", "shop", "--json", "--for-ask"},
	{"project", "create", "devbox/e", "--agent", "claude", "--environment", "empty"},
	{"project", "create", "devbox/e", "--agent", "claude", "--environment", "nope"},
	{"project", "create", "devbox/e", "--agent", "claude", "--environment", "changed"},
	{"project", "create", "devbox/existing", "--agent", "claude", "--environment", "nope", "--if-not-exists"},
	// --new-box.
	{"project", "create", "devbox/fresh", "--agent", "claude", "--new-box"},
	{"project", "create", "warm/app", "--agent", "claude", "--new-box", "--size", "LARGE", "--disk", "300"},
	{"project", "create", "warm/app", "--agent", "claude", "--new-box", "--json"},
	{"project", "create", "nb/app", "--agent", "claude", "--new-box", "--from", "research", "--disk", "60"},
	{"project", "create", "nb/app", "--agent", "claude", "--new-box", "--from", "https://github.com/acme/bare"},
	{"project", "create", "nb/app", "--agent", "claude", "--new-box", "--from", "https://github.com/acme/bare", "--setup", "--json"},
	{"project", "create", "nb/app", "--agent", "claude", "--new-box", "--no-setup", "--from", "https://github.com/acme/big"},
	{"project", "create", "pooled/shop", "--agent", "claude", "--new-box", "--environment", "shop"},
	{"project", "create", "noclaim/app", "--agent", "claude", "--new-box", "--json"},
	{"project", "create", "oldprov/app", "--agent", "claude", "--new-box", "--model", "sonnet"},
	{"project", "create", "doomed/app", "--agent", "claude", "--new-box"},
	{"project", "create", "devbox/existing", "--agent", "claude", "--new-box", "--if-not-exists"},
	{"project", "create", "parked/app", "--agent", "claude", "--new-box", "--if-not-exists"},
	{"project", "create", "failbox/app", "--agent", "claude", "--new-box", "--if-not-exists", "--no-setup"},
	{"project", "create", "nb/bad", "--agent", "claude", "--new-box", "--from", "webapp"},
	{"project", "create", "nb/e", "--agent", "claude", "--new-box", "--environment", "changed"},
}

// Node and Go print the same, byte for byte, and exit the same, for each line.
func TestProjectCreateMatchesNode(t *testing.T) {
	for _, argv := range projectCreateLines {
		t.Run(strings.Join(argv[2:], " "), func(t *testing.T) {
			t.Parallel()
			var fakes []*fakeProjects
			node, goOut := parityRun(t, func() http.Handler { f := newFakeProjects(); fakes = append(fakes, f); return f }, argv...)
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if len(fakes) == 2 && fakes[0].allRequests() != fakes[1].allRequests() {
				t.Errorf("requests, lookups and polls included:\nNode:\n%s\nGo:\n%s", fakes[0].allRequests(), fakes[1].allRequests())
			}
		})
	}
}

// A project made, then gone before the orchestrator read it back, answers { project: null }. Node
// throws a TypeError on its ref there (exit 1, nothing on stdout); Go exits 1 too, with a line of
// its own, on every path: also --new-box --json, where Node prints project: null and exits 0.
func TestProjectCreateVanishedProject(t *testing.T) {
	for _, tc := range []struct {
		argv     []string
		nodeCode int
	}{
		{[]string{"project", "create", "devbox/ghost", "--agent", "claude"}, 1},
		{[]string{"project", "create", "devbox/ghost", "--agent", "claude", "--json"}, 1},
		{[]string{"project", "create", "devbox/ghost", "--agent", "claude", "--model", "opus", "--from", "https://github.com/acme/web"}, 1},
		{[]string{"project", "create", "newbox/ghost", "--agent", "claude", "--new-box", "--json"}, 0},
	} {
		t.Run(strings.Join(tc.argv[2:], " "), func(t *testing.T) {
			t.Parallel()
			node, goOut := parityRun(t, func() http.Handler { return newFakeProjects() }, tc.argv...)
			if !strings.HasPrefix(node, fmt.Sprintf("exit %d\n", tc.nodeCode)) {
				t.Errorf("Node now does otherwise; look again at what Go should do:\n%s", node)
			}
			if tc.nodeCode == 1 && !strings.Contains(node, "Cannot read properties of null") {
				t.Errorf("Node no longer throws on a null project:\n%s", node)
			}
			msg := "devbox/ghost was removed while it was being created; run `termag project list`"
			switch {
			case strings.HasPrefix(tc.argv[2], "newbox"):
				// After a new box, inside the refusal that names the box and the retry, as Node's
				// projectOnNewBox wraps any project error there.
				msg = "the project was not created: newbox/ghost was removed while it was being created; run `termag project list`. Retry with `termag project create newbox/ghost --agent claude`"
			}
			if !strings.HasPrefix(goOut, "exit 1\n--\n") || !strings.Contains(goOut, msg) {
				t.Errorf("Go:\n%s\nwant exit 1, nothing on stdout, and %q", goOut, msg)
			}
		})
	}
}

// Pinned in-process, so they hold without Node: the lines and the requests each sends.
func TestProjectCreateCommand(t *testing.T) {
	cases := []struct {
		argv     []string
		code     int
		out, err string
		requests []string
	}{
		{[]string{"devbox/new", "--agent", "claude"}, 0, "Created devbox/new (claude).\n", "",
			[]string{`POST /projects {"boxId":"b1","name":"new","agent":"claude"}`}},
		{[]string{"devbox/g", "--agent", "claude", "--from", "webapp", "--model", "Opus", "--effort", "XHigh", "--for-ask"}, 0,
			"Created devbox/g (claude); its agent pane clones https://github.com/example-org/webapp.git first.\n", pcForAsk + "\n",
			[]string{`POST /projects {"boxId":"b1","name":"g","agent":"claude","from":"webapp","createdFor":"ask","model":"opus","effort":"xhigh"}`}},
		{[]string{"devbox/existing", "--agent", "claude", "--if-not-exists"}, 0, "devbox/existing already exists (codex).\n", "", nil},
		{[]string{"devbox/existing", "--agent", "claude"}, 1, "", "termag: A project named \"existing\" already exists on devbox.\n",
			[]string{`POST /projects {"boxId":"b1","name":"existing","agent":"claude"}`}},
		{[]string{"devbox/shop", "--agent", "claude", "--environment", "shop"}, 0, "Created devbox/shop (claude); it clones web, api first.\n",
			"termag: shop runs acme/web at next, acme/api\ntermag: warning: shop's file, acme/web:env:x.json, is not there\n",
			[]string{"GET /environments/shop/resolved", `POST /projects {"boxId":"b1","name":"shop","agent":"claude","environment":"shop","environmentRepos":[{"repo":"acme/web","branch":"next"},{"repo":"acme/api"}]}`}},
		{[]string{"devbox/e", "--agent", "claude", "--environment", "empty"}, 0, "Created devbox/e (claude).\n", "",
			[]string{"GET /environments/empty/resolved", `POST /projects {"boxId":"b1","name":"e","agent":"claude","environment":"empty","environmentRepos":[]}`}},
		{[]string{"devbox/e", "--agent", "claude", "--environment", "nope"}, 3, "", "termag: There is no environment named \"nope\"\n", []string{"GET /environments/nope/resolved"}},
		{[]string{"devbox/old", "--agent", "claude", "--model", "haiku", "--effort", "max"}, 0, "Created devbox/old (claude).\n",
			"termag: warning: the orchestrator ignored --model haiku (it predates it); devbox/old starts on its default model\ntermag: warning: --effort max was ignored: the orchestrator predates it; it runs at the default effort\n", nil},
		{[]string{"devbox/back", "--agent", "claude", "--model", "opus", "--effort", "max"}, 0, "Created devbox/back (claude).\n",
			"termag: warning: devbox/back was restored from the archive and keeps its model (haiku); --model opus applies only to a new project\ntermag: warning: devbox/back was restored from the archive and keeps its effort (high); --effort max applies only to a new project\n", nil},
		{[]string{"devbox/x", "--agent", "codex", "--model", "opus"}, 2, "", "termag: --model picks a Claude model, and codex is not Claude Code; leave it out, or use --agent claude\n", nil},
		{[]string{"devbox/x", "--agent", "claude", "--size", "small"}, 2, "", "termag: --size goes with --new-box; an existing box keeps its size\n", nil},
		{[]string{"warm/app", "--agent", "claude", "--new-box", "--size", "large"}, 0, "Created box warm. Created warm/app (claude).\n",
			"Created box warm (large, 120 GB disk) (a warm box, ready now); warm/app is set up on it once it is running.\n",
			[]string{`POST /boxes {"name":"warm","size":"large"}`, `POST /projects {"boxId":"b6","name":"app","agent":"claude"}`}},
		{[]string{"nb/app", "--agent", "claude", "--new-box", "--disk", "60", "--from", "https://github.com/acme/bare"}, 0,
			"Created box nb (termag setup off). Created nb/app (claude); its agent pane clones https://github.com/acme/bare first.\n",
			"termag: nb has termag setup off: acme/bare's .termag/environment.json says \"setupEnabled\": false; `--setup` turns it on. " + pcSetupOff + "\n" +
				"Created box nb (small, 120 GB disk) with termag setup off; nb/app is set up on it once it is running.\n" +
				"nb: provisioning (0s)\n" +
				"termag: --disk 60 is below the image's 120 GB minimum; using 120 GB\n",
			[]string{`POST /boxes {"name":"nb","diskGiB":60,"from":"https://github.com/acme/bare","useRepoSetup":true}`,
				`POST /projects {"boxId":"b6","name":"app","agent":"claude","from":"https://github.com/acme/bare"}`}},
		{[]string{"failbox/app", "--agent", "claude", "--new-box", "--if-not-exists", "--no-setup"}, 0, "Created box failbox. failbox/app already exists (claude).\n",
			"Box failbox failed to launch; relaunching it with failbox/app.\nCreated box failbox (small, 120 GB disk); failbox/app is set up on it once it is running.\nfailbox: provisioning (0s)\n",
			[]string{`POST /boxes {"name":"failbox","setupEnabled":false}`, `POST /projects/p4/clone/retry {"setupEnabled":false}`}},
		{[]string{"doomed/app", "--agent", "claude", "--new-box"}, 1, "",
			"Created box doomed (small, 120 GB disk); doomed/app is set up on it once it is running.\ndoomed: provisioning (0s)\ntermag: Box doomed failed: no capacity. doomed/app waits on it: Retry on the project in the web UI launches a new box.\n",
			[]string{`POST /boxes {"name":"doomed"}`, `POST /projects {"boxId":"b6","name":"app","agent":"claude"}`}},
		{[]string{"nb/bad", "--agent", "claude", "--new-box", "--from", "webapp"}, 2, "",
			"Created box nb (small, 120 GB disk); nb/bad is set up on it once it is running.\ntermag: Box nb is still being created, but the project was not created: That name is reserved. Retry with `termag project create nb/bad --agent claude --from webapp`\n",
			[]string{`POST /boxes {"name":"nb","from":"webapp","useRepoSetup":true}`, `POST /projects {"boxId":"b6","name":"bad","agent":"claude","from":"webapp"}`}},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := newFakeProjects()
			srv := httptest.NewServer(f)
			t.Cleanup(srv.Close)
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			if code := Run(append([]string{"project", "create"}, tc.argv...), c); code != tc.code {
				t.Errorf("exit %d, want %d (stderr %q)", code, tc.code, errb.String())
			}
			if out.String() != tc.out {
				t.Errorf("stdout %q\n  want %q", out.String(), tc.out)
			}
			if errb.String() != tc.err {
				t.Errorf("stderr %q\n  want %q", errb.String(), tc.err)
			}
			if tc.requests != nil && strings.Join(f.requests, "\n") != strings.Join(tc.requests, "\n") {
				t.Errorf("requests %q\n    want %q", f.requests, tc.requests)
			}
		})
	}
	// --json keeps the box and the project as sent.
	f := newFakeProjects()
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	c, out, _ := testCtx(t)
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	Run([]string{"project", "create", "noclaim/app", "--agent", "claude", "--new-box", "--json"}, c)
	var got map[string]json.RawMessage
	if err := json.Unmarshal(out.Bytes(), &got); err != nil {
		t.Fatal(out.String())
	}
	keys := []string{}
	dec := json.NewDecoder(bytes.NewReader(out.Bytes()))
	dec.Token()
	for dec.More() {
		k, _ := dec.Token()
		keys = append(keys, k.(string))
		var skip json.RawMessage
		dec.Decode(&skip)
	}
	if strings.Join(keys, ",") != "box,boxCreated,project,created,repoUrl" || !strings.Contains(string(got["box"]), `"instanceType": "m8g.large"`) {
		t.Errorf("--json %s", out.String())
	}
}

// The retry advice on a refused project create keeps the refusal's status and body, so its usage
// report names the API's code and HTTP status (without them: "usage", no status, from the 400 alone).
func TestProjectCreateRefusalReportsTheAPIError(t *testing.T) {
	f := newFakeProjects()
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	c, _, _ := testCtx(t)
	delete(c.Env, "TERMAG_TELEMETRY")
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	if code := Run([]string{"project", "create", "nb/bad", "--agent", "claude", "--new-box", "--from", "webapp"}, c); code != 2 {
		t.Fatalf("exit %d", code)
	}
	f.mu.Lock() // ServeHTTP appends under it; the response alone does not order the read after it
	usage := append([]string(nil), f.usage...)
	f.mu.Unlock()
	if len(usage) != 1 || !strings.HasSuffix(usage[0], `"errorCode":"failed","httpStatus":400}`) {
		t.Errorf("usage reports %q", usage)
	}
}
