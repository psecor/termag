package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeBoxChange is an orchestrator for box update, rename and resize and project archive: boxes
// with sizes, disks and resizes, answers chosen by box name, and a resize that is done by the
// next look at the list.
type fakeBoxChange struct {
	mu       sync.Mutex
	boxes    []map[string]any
	projects []map[string]any
	// requests: "METHOD path body", in order (the lists and /usage left out).
	requests []string
}

func newFakeBoxChange() *fakeBoxChange {
	f := &fakeBoxChange{}
	box := func(id, name, state string, size any, disk any, itype any) map[string]any {
		b := map[string]any{"id": id, "name": name, "addressable": true, "state": state, "agentConnected": state == "running",
			"error": nil, "size": size, "instanceType": itype, "diskGiB": disk, "resize": nil, "projects": []any{}}
		f.boxes = append(f.boxes, b)
		return b
	}
	box("b1", "alpha", "running", "small", 120, "m8g.large")
	box("b2", "parked", "stopped", "medium", 200, "m8g.xlarge")
	box("b3", "sleepy", "hibernated", "small", 120, "m8g.large")
	box("b4", "busy", "running", "small", 120, "m8g.large")
	box("b5", "bare", "running", nil, nil, nil)
	box("b6", "doomed", "running", "small", 120, "m8g.large")
	box("b7", "full", "running", "small", 120, "m8g.large")
	box("b8", "odd", "running", "large", 300, "r8g.xlarge")
	box("b9", "fresh", "running", "small", 120, "m8g.large")
	box("b10", "vanish", "running", "small", 120, "m8g.large")
	box("b11", "nulldisk", "running", "small", 120, "m8g.large")
	f.projects = []map[string]any{
		{"id": "p1", "name": "web", "ref": "alpha/web", "box": map[string]any{"id": "b1", "name": "alpha"}},
		{"id": "p2", "name": "locked", "ref": "alpha/locked", "box": map[string]any{"id": "b1", "name": "alpha"}},
		{"id": "p3", "name": "web", "ref": "parked/web", "box": map[string]any{"id": "b2", "name": "parked"}},
	}
	return f
}

func (f *fakeBoxChange) find(id string) map[string]any {
	for _, b := range f.boxes {
		if b["id"] == id {
			return b
		}
	}
	return nil
}

var resizeTypes = map[string]string{"small": "m8g.large", "medium": "m8g.xlarge", "large": "r8g.xlarge"}

func (f *fakeBoxChange) ServeHTTP(w http.ResponseWriter, r *http.Request) {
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
		w.WriteHeader(204)
		return
	case r.Method == "GET" && path == "/boxes":
		reply(200, map[string]any{"boxes": f.boxes})
		// A resize under way is done by the next look: stopped for a box that was down, failed for doomed.
		for _, b := range f.boxes {
			rs, _ := b["resize"].(map[string]any)
			if rs == nil || rs["running"] != true {
				continue
			}
			rs["running"] = false
			switch {
			case b["name"] == "doomed":
				rs["phase"], rs["error"] = "failed", "EC2 has no r8g.xlarge capacity"
			case rs["down"] == true:
				rs["phase"] = "stopped"
				b["size"], b["instanceType"] = rs["to"], resizeTypes[fmt.Sprint(rs["to"])]
			default:
				rs["phase"] = "ready"
				b["size"], b["instanceType"], b["state"] = rs["to"], resizeTypes[fmt.Sprint(rs["to"])], "running"
			}
			delete(rs, "down")
		}
		return
	case r.Method == "GET" && path == "/projects":
		reply(200, map[string]any{"projects": f.projects})
		return
	}
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+path+" "+string(raw)))
	if strings.HasPrefix(path, "/projects/") && strings.HasSuffix(path, "/rename") {
		id := strings.TrimSuffix(strings.TrimPrefix(path, "/projects/"), "/rename")
		to, _ := in["name"].(string)
		switch {
		case to == "locked":
			refuse(409, "conflict", "A project named \"locked\" already exists on alpha")
		case to == "full":
			refuse(413, "quota_exceeded", "alpha is over its project quota")
		case to == "hot":
			w.Header().Set("Retry-After", "30")
			refuse(429, "rate_limited", "Too many requests; slow down")
		case to == "warm":
			refuse(429, "rate_limited", "Too many requests; slow down")
		case id == "p3":
			reply(200, map[string]any{})
		default:
			for _, p := range f.projects {
				if p["id"] == id {
					p["name"], p["ref"] = to, fmt.Sprint(p["box"].(map[string]any)["name"])+"/"+to
					reply(200, map[string]any{"project": p})
					return
				}
			}
			refuse(404, "not_found", "No such project")
		}
		return
	}
	if strings.HasPrefix(path, "/projects/") && strings.HasSuffix(path, "/archive") {
		id := strings.TrimSuffix(strings.TrimPrefix(path, "/projects/"), "/archive")
		if id == "p2" {
			refuse(409, "conflict", "alpha/locked has a turn running; stop it first")
			return
		}
		reply(200, map[string]any{"ok": true})
		return
	}
	parts := strings.Split(strings.TrimPrefix(path, "/boxes/"), "/")
	b := f.find(parts[0])
	if b == nil || len(parts) < 2 || r.Method != "POST" {
		refuse(404, "not_found", "No such box")
		return
	}
	name := b["name"]
	switch parts[1] {
	case "update":
		switch name {
		case "fresh":
			reply(200, map[string]any{"status": "current", "detail": "nothing to do"})
		case "full":
			reply(200, map[string]any{"status": "asked", "detail": "asked", "warning": "full's disk is 99% full; the update likely fails.\nFree space first: `termag ssh full -- termag-box-clean`"})
		case "odd":
			reply(200, map[string]any{"status": "deferred", "detail": "the agent restarts once its 2 cloud sessions end"})
		case "parked":
			refuse(409, "conflict", "parked is stopped; start it first")
		default:
			reply(200, map[string]any{"status": "asked", "detail": "asked"})
		}
	case "rename":
		to, _ := in["name"].(string)
		for _, o := range f.boxes {
			if o["name"] == to {
				refuse(409, "conflict", fmt.Sprintf("A box named \"%s\" already exists", to))
				return
			}
		}
		if name == "vanish" {
			reply(200, map[string]any{"box": nil})
			return
		}
		b["name"] = to
		reply(200, map[string]any{"box": b})
	case "disk":
		to, _ := in["sizeGb"].(float64)
		have, _ := b["diskGiB"].(int)
		switch {
		case name == "nulldisk":
			// An orchestrator that says the disk is already that size without saying which.
			reply(200, map[string]any{"box": b, "grow": nil, "alreadyGb": nil})
		case name == "sleepy":
			refuse(409, "conflict", "sleepy is hibernated; a disk grows only on a running box")
		case float64(have) == to:
			reply(200, map[string]any{"box": b, "grow": nil, "alreadyGb": have})
		case float64(have) > to:
			refuse(400, "failed", fmt.Sprintf("A disk never shrinks: %s is %d GB", name, have))
		default:
			b["diskGrow"] = map[string]any{"state": "running", "toGb": to}
			reply(202, map[string]any{"box": b, "grow": map[string]any{"state": "running", "toGb": to}})
		}
	case "resize":
		if name == "busy" && in["force"] != true {
			reply(409, map[string]any{"error": "busy has 1 turn running.", "code": "box_busy", "forceable": true,
				"blockers": []any{map[string]any{"reason": "a turn in web"}}})
			return
		}
		down := b["state"] == "stopped" || b["state"] == "hibernated"
		rs := map[string]any{"to": in["size"], "from": b["size"], "phase": "stopping", "running": true, "startedAt": "2026-11-23T10:00:00.000Z",
			"finishedAt": nil, "error": nil, "byAdmin": false, "reason": nil}
		b["resize"] = rs
		reply(202, map[string]any{"box": b, "resize": rs})
		rs["down"] = down
	default:
		refuse(404, "not_found", "No such CLI endpoint")
	}
}

var boxChangeLines = [][]string{
	// box update.
	{"box", "update"},
	{"box", "update", "alpha"},
	{"box", "update", "alpha", "--json"},
	{"box", "update", "fresh"},
	{"box", "update", "full"},
	{"box", "update", "full", "--json"},
	{"box", "update", "odd"},
	{"box", "update", "parked"},
	{"box", "update", "parked", "--json"},
	{"box", "update", "nope"},
	{"box", "update", "alpha/web"},
	{"box", "update", "b1"},
	// box rename (and its alias).
	{"box", "rename", "alpha"},
	{"box", "rename"},
	{"box", "rename", "alpha", "beta"},
	{"box", "rename", "alpha", "beta", "--json"},
	{"box", "mv", "alpha", "beta"},
	{"box", "rename", "alpha", "alpha"},
	{"box", "rename", "alpha", "alpha", "--json"},
	{"box", "rename", "alpha", "parked"},
	{"box", "rename", "alpha", "bad name"},
	{"box", "rename", "alpha", "a/b"},
	{"box", "rename", "nope", "beta"},
	// box resize: the size, the disk, both.
	{"box", "resize", "alpha"},
	{"box", "resize"},
	{"box", "resize", "alpha", "huge"},
	{"box", "resize", "alpha", " LARGE ", "--disk", "49"},
	{"box", "resize", "alpha", "m8g.large"},
	{"box", "resize", "alpha", ""},
	{"box", "resize", "alpha", "large"},
	{"box", "resize", "alpha", "large", "--yes"},
	{"box", "resize", "alpha", "Large", "--yes", "--json"},
	{"box", "resize", "alpha", "small", "--yes"},
	{"box", "resize", "alpha", "small", "--yes", "--json"},
	{"box", "resize", "alpha", "large", "--yes", "--wait"},
	{"box", "resize", "alpha", "large", "--yes", "--wait", "--json"},
	{"box", "resize", "alpha", "large", "--yes", "--wait", "--timeout", "0o170"},
	{"box", "resize", "alpha", "large", "--yes", "--timeout", "0b"},
	{"box", "resize", "parked", "large", "--yes"},
	{"box", "resize", "parked", "large", "--yes", "--wait"},
	{"box", "resize", "sleepy", "medium"},
	{"box", "resize", "busy", "large", "--yes"},
	{"box", "resize", "busy", "large", "--yes", "--json"},
	{"box", "resize", "busy", "large", "--yes", "--force"},
	{"box", "resize", "doomed", "large", "--yes", "--wait"},
	{"box", "resize", "doomed", "large", "--yes", "--wait", "--json"},
	{"box", "resize", "bare", "medium", "--yes", "--wait"},
	{"box", "resize", "alpha", "--disk", "200"},
	{"box", "resize", "alpha", "--disk", "200", "--yes"},
	{"box", "resize", "alpha", "--disk", " 200 ", "--yes", "--json"},
	{"box", "resize", "alpha", "--disk", "120", "--yes"},
	{"box", "resize", "alpha", "--disk", "120", "--yes", "--json"},
	{"box", "resize", "alpha", "--disk", "100", "--yes"},
	{"box", "resize", "alpha", "--disk", "2e2", "--yes"},
	{"box", "resize", "alpha", "--disk", "0x96", "--yes"},
	{"box", "resize", "bare", "--disk", "200", "--yes"},
	{"box", "resize", "nulldisk", "--disk", "200", "--yes"},
	{"box", "resize", "nulldisk", "--disk", "200", "--yes", "--json"},
	{"box", "resize", "sleepy", "--disk", "200", "--yes"},
	{"box", "resize", "alpha", "small", "--disk", "200", "--yes"},
	{"box", "resize", "alpha", "large", "--disk", "200", "--yes"},
	{"box", "resize", "alpha", "large", "--disk", "200", "--yes", "--json"},
	{"box", "resize", "alpha", "large", "--disk", "120", "--yes"},
	{"box", "resize", "alpha", "large", "--disk", "120", "--yes", "--wait", "--json"},
	{"box", "resize", "alpha", "large", "--disk", "200"},
	{"box", "resize", "parked", "large", "--disk", "250"},
	{"box", "resize", "sleepy", "large", "--disk", "250", "--yes"},
	{"box", "resize", "alpha", "large", "--disk", "100", "--yes"},
	{"box", "resize", "nope", "large", "--yes"},
	// project rename (and its alias).
	{"project", "rename"},
	{"project", "rename", "alpha/web"},
	{"project", "rename", "alpha/web", "site"},
	{"project", "rename", "alpha/web", "site", "--json"},
	{"project", "mv", "alpha/web", "site"},
	{"project", "rename", "alpha/web", "alpha/site"},
	{"project", "rename", "alpha/web", "parked/site"},
	{"project", "rename", "alpha/web", "a/b/c"},
	{"project", "rename", "alpha", "alpha/site"},
	{"project", "rename", "alpha", "site"},
	{"project", "rename", "alpha/web", "bad name"},
	{"project", "rename", "alpha/web", "/site"},
	{"project", "rename", "b1/web", "site"},
	{"project", "rename", "alpha/nope", "site"},
	{"project", "rename", "nope/web", "site", "--json"},
	{"project", "rename", "alpha/web", "locked"},
	{"project", "rename", "alpha/web", "locked", "--json"},
	{"project", "rename", "alpha/web", "full"},
	{"project", "rename", "alpha/web", "full", "--json"},
	{"project", "rename", "alpha/web", "hot"},
	{"project", "rename", "alpha/web", "hot", "--json"},
	{"project", "rename", "alpha/web", "warm"},
	{"project", "rename", "alpha/web", "site", "extra"},
	// project archive.
	{"project", "archive"},
	{"project", "archive", "alpha/web"},
	{"project", "archive", "alpha/web", "--yes"},
	{"project", "archive", "alpha/web", "--yes", "--json"},
	{"project", "archive", "b1/web", "--yes"},
	{"project", "archive", "alpha/locked", "--yes"},
	{"project", "archive", "alpha/locked", "--yes", "--json"},
	{"project", "archive", "alpha/nope", "--yes"},
	{"project", "archive", "nope/web", "--yes"},
	{"project", "archive", "alpha", "--yes"},
	{"project", "archive", "a/b/c", "--yes"},
}

// Node and Go print the same, byte for byte, exit the same and send the same requests, for each line.
func TestBoxChangeMatchesNode(t *testing.T) {
	for _, argv := range boxChangeLines {
		t.Run(strings.Join(argv, " "), func(t *testing.T) {
			t.Parallel()
			var fakes []*fakeBoxChange
			node, goOut := parityRun(t, func() http.Handler { f := newFakeBoxChange(); fakes = append(fakes, f); return f }, argv...)
			if os.Getenv("PARITY_DEBUG") != "" {
				t.Logf("Node:\n%s", node)
			}
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if len(fakes) == 2 && strings.Join(fakes[0].requests, "\n") != strings.Join(fakes[1].requests, "\n") {
				t.Errorf("requests:\nNode:\n%s\nGo:\n%s", strings.Join(fakes[0].requests, "\n"), strings.Join(fakes[1].requests, "\n"))
			}
		})
	}
}

// A rename answered without its project: Node throws a TypeError reading its ref (exit 1, nothing on
// stdout), Go exits 1 with a line of its own, under --json too.
func TestProjectRenameNoProjectExitsAsNode(t *testing.T) {
	for _, argv := range [][]string{{"project", "rename", "parked/web", "site"}, {"project", "rename", "parked/web", "site", "--json"}} {
		t.Run(strings.Join(argv, " "), func(t *testing.T) {
			t.Parallel()
			node, goOut := parityRun(t, func() http.Handler { return newFakeBoxChange() }, argv...)
			head := func(s string) string { return s[:strings.Index(s, "--\n")+3] }
			if head(node) != "exit 1\n--\n" || head(goOut) != "exit 1\n--\n" {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
		})
	}
}

// A box terminated while its rename was accepted comes back as { box: null }. Node throws a
// TypeError reading its name (exit 1, nothing on stdout); Go exits 1 with a line of its own, as
// box start and stop do (TestBoxLifecycleVanishedBoxExitsAsNode).
func TestBoxRenameVanishedBoxExitsAsNode(t *testing.T) {
	for _, argv := range [][]string{{"box", "rename", "vanish", "gone"}, {"box", "rename", "vanish", "gone", "--json"}} {
		t.Run(strings.Join(argv, " "), func(t *testing.T) {
			t.Parallel()
			node, goOut := parityRun(t, func() http.Handler { return newFakeBoxChange() }, argv...)
			head := func(s string) string { return s[:strings.Index(s, "--\n")+3] }
			if head(node) != "exit 1\n--\n" || head(goOut) != "exit 1\n--\n" {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if !strings.Contains(node, "Cannot read properties of null") {
				t.Errorf("Node no longer throws on a null box; match what it says now:\n%s", node)
			}
		})
	}
}

// A box terminated between the create being accepted and read back comes back as { box: null }.
// Node throws a TypeError on its fields (exit 1, nothing on stdout, under --json too); Go exits 1
// with a line of its own and never prints created: true or polls for a box with no id. The same
// holds for project create --new-box, which shares ensureBox.
func TestBoxCreateVanishedBoxExitsAsNode(t *testing.T) {
	for _, argv := range [][]string{
		{"box", "create", "ghostbox"}, {"box", "create", "ghostbox", "--json"}, {"box", "create", "ghostbox", "--wait"},
		{"box", "create", "ghostbox", "--wait", "--json"},
		{"project", "create", "ghostbox/app", "--agent", "claude", "--new-box"},
		{"project", "create", "ghostbox/app", "--agent", "claude", "--new-box", "--json"},
	} {
		t.Run(strings.Join(argv, " "), func(t *testing.T) {
			t.Parallel()
			node, goOut := parityRun(t, func() http.Handler { return newFakeProjects() }, argv...)
			head := func(s string) string { return s[:strings.Index(s, "--\n")+3] }
			// Both stdout sections are empty: Node's TypeError lands on stderr, and a Node
			// output change must fail this test rather than pass it.
			if head(node) != "exit 1\n--\n" || head(goOut) != "exit 1\n--\n" {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if !strings.Contains(node, "Cannot read properties of null") {
				t.Errorf("Node no longer throws on a null box; match what it says now:\n%s", node)
			}
			if !strings.Contains(goOut, "ghostbox was removed while it was being created; run `termag box list`") {
				t.Errorf("Go:\n%s", goOut)
			}
		})
	}
}

// jsTemplateText is `${v}` for a JSON value: null is "null" (not the "" a string unmarshal gives).
func TestJSTemplateText(t *testing.T) {
	for raw, want := range map[string]string{`null`: "null", `"x"`: "x", `""`: "", `120`: "120", `1.50`: "1.5", `true`: "true", `{"a":1}`: `{"a":1}`} {
		if got := jsTemplateText(json.RawMessage(raw)); got != want {
			t.Errorf("jsTemplateText(%s) = %q, want %q", raw, got, want)
		}
	}
	if got := jsTemplateText(nil); got != "undefined" {
		t.Errorf("jsTemplateText(nil) = %q, want undefined", got)
	}
}

var boxCreateLines = [][]string{
	// Usage errors, in Node's order.
	{"box", "create"},
	{"box", "create", "a/b"},
	{"box", "create", "bad name"},
	{"box", "create", "nb", "--size", "huge"},
	{"box", "create", "nb", "--size", "huge", "--disk", "10"},
	{"box", "create", "nb", "--disk", "49"},
	{"box", "create", "nb", "--disk", "301"},
	{"box", "create", "nb", "--disk", "1e2"},
	{"box", "create", "nb", "--disk", "0o144"},
	{"box", "create", "nb", "--setup", "--no-setup"},
	{"box", "create", "nb", "--from", "  "},
	{"box", "create", "nb", "--from="},
	{"box", "create", "nb", "--timeout", "0"},
	{"box", "create", "nb", "--timeout", "0x"},
	// Made.
	{"box", "create", "nb"},
	{"box", "create", "nb", "--json"},
	{"box", "create", "nb", "--size", " LARGE ", "--disk", "200"},
	{"box", "create", "nb", "--size", "Medium", "--disk", " 300 ", "--json"},
	{"box", "create", "nb", "--disk", "60"},
	{"box", "create", "nb", "--disk", "60", "--json"},
	{"box", "create", "unsure", "--disk", "150"},
	{"box", "create", "unsure", "--disk", "150", "--wait"},
	{"box", "create", "nb", "--wait"},
	{"box", "create", "nb", "--wait", "--json"},
	{"box", "create", "nb", "--wait", "--timeout", "0o1130"},
	{"box", "create", "nb", "--wait", "--disk", "60"},
	{"box", "create", "nb", "--no-setup"},
	{"box", "create", "nb", "--no-setup", "--wait"},
	{"box", "create", "nb", "--no-setup", "--json"},
	{"box", "create", "nb", "--setup"},
	{"box", "create", "nb", "--from", "https://github.com/acme/bare"},
	{"box", "create", "nb", "--from", "https://github.com/acme/bare", "--wait"},
	{"box", "create", "nb", "--from", "https://github.com/acme/bare", "--setup"},
	{"box", "create", "nb", "--from", "https://github.com/acme/big", "--no-setup"},
	{"box", "create", "nb", "--from", " https://github.com/acme/big ", "--json"},
	{"box", "create", "nb", "--minimal"},
	{"box", "create", "nb", "--minimal", "--wait"},
	{"box", "create", "nb", "--minimal", "--json"},
	{"box", "create", "nb", "--for-ask"},
	{"box", "create", "nb", "--for-ask", "--json"},
	{"box", "create", "warm"},
	{"box", "create", "warm", "--json"},
	{"box", "create", "warm", "--wait"},
	{"box", "create", "pooled"},
	{"box", "create", "noclaim", "--json"},
	{"box", "create", "doomed", "--wait"},
	{"box", "create", "doomed", "--wait", "--json"},
	// Already there.
	{"box", "create", "devbox"},
	{"box", "create", "devbox", "--json"},
	{"box", "create", "devbox", "--if-not-exists"},
	{"box", "create", "devbox", "--if-not-exists", "--json"},
	{"box", "create", "devbox", "--if-not-exists", "--wait"},
	{"box", "create", "parked", "--if-not-exists"},
	{"box", "create", "parked", "--if-not-exists", "--wait"},
	{"box", "create", "failbox", "--if-not-exists"},
	{"box", "create", "nb", "--if-not-exists"},
}

func TestBoxCreateMatchesNode(t *testing.T) {
	for _, argv := range boxCreateLines {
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

// Pinned in-process, so they hold without Node: the lines and the requests each sends.
func TestBoxCreateAndChangeCommands(t *testing.T) {
	cases := []struct {
		argv     []string
		code     int
		out, err string
		requests []string
	}{
		{[]string{"box", "create", "nb"}, 0, "Creating box nb (provisioning, small, 120 GB disk); `termag box create nb --wait --if-not-exists` waits for it.\n", "",
			[]string{`POST /boxes {"name":"nb"}`}},
		{[]string{"box", "create", "nb", "--size", "large", "--disk", "200", "--wait"}, 0, "Created box nb (large, 200 GB disk); it is running.\n", "nb: provisioning (0s)\n",
			[]string{`POST /boxes {"name":"nb","size":"large","diskGiB":200}`}},
		{[]string{"box", "create", "nb", "--no-setup", "--wait"}, 0,
			"Created box nb (small, 120 GB disk, termag setup off); it is running. " + pcSetupOff + "\n", "nb: provisioning (0s)\n",
			[]string{`POST /boxes {"name":"nb","setupEnabled":false}`}},
		{[]string{"box", "create", "nb", "--minimal", "--for-ask"}, 0, "Creating minimal box nb (provisioning, small, 120 GB disk); `termag box create nb --wait --if-not-exists` waits for it.\n", pcForAsk + "\n",
			[]string{`POST /boxes {"name":"nb","createdFor":"ask","flavor":"minimal"}`}},
		{[]string{"box", "create", "nb", "--from", "https://github.com/acme/bare"}, 0,
			"Creating box nb (provisioning, small, 120 GB disk, termag setup off); `termag box create nb --wait --if-not-exists` waits for it.\n",
			"termag: nb has termag setup off: acme/bare's .termag/environment.json says \"setupEnabled\": false; `--setup` turns it on. " + pcSetupOff + "\n",
			[]string{`POST /boxes {"name":"nb","from":"https://github.com/acme/bare","useRepoSetup":true}`}},
		{[]string{"box", "create", "unsure", "--disk", "150"}, 0, "Creating box unsure (provisioning, small, 150 GB disk); `termag box create unsure --wait --if-not-exists` waits for it.\n",
			"termag: --disk 150 may be raised to the image's minimum when the box launches; `termag box list` shows the disk it got\n",
			[]string{`POST /boxes {"name":"unsure","diskGiB":150}`}},
		{[]string{"box", "create", "ghostbox"}, 1, "", "termag: ghostbox was removed while it was being created; run `termag box list`\n", []string{`POST /boxes {"name":"ghostbox"}`}},
		{[]string{"box", "create", "warm"}, 0, "Created box warm (running, small, 120 GB disk).\n", "", []string{`POST /boxes {"name":"warm"}`}},
		{[]string{"box", "create", "devbox", "--if-not-exists"}, 0, "Box devbox already exists (running, small, 120 GB disk).\n", "", nil},
		{[]string{"box", "create", "devbox"}, 1, "", "termag: A box named \"devbox\" already exists\n", []string{`POST /boxes {"name":"devbox"}`}},
		{[]string{"box", "create", "nb", "--disk", "0o144"}, 2, "", "termag: --disk takes a whole number of GB from 50 to 300\n", nil},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := newFakeProjects()
			srv := httptest.NewServer(f)
			t.Cleanup(srv.Close)
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			if code := Run(tc.argv, c); code != tc.code {
				t.Errorf("exit %d, want %d (stderr %q)", code, tc.code, errb.String())
			}
			if out.String() != tc.out {
				t.Errorf("stdout %q\n  want %q", out.String(), tc.out)
			}
			if errb.String() != tc.err {
				t.Errorf("stderr %q\n  want %q", errb.String(), tc.err)
			}
			if strings.Join(f.requests, "\n") != strings.Join(tc.requests, "\n") {
				t.Errorf("requests %q\n    want %q", f.requests, tc.requests)
			}
		})
	}
	change := []struct {
		argv     []string
		code     int
		out, err string
		requests []string
	}{
		{[]string{"box", "update", "alpha"}, 0, "alpha: " + boxUpdateText["asked"] + "\n", "", []string{"POST /boxes/b1/update"}},
		{[]string{"box", "update", "fresh"}, 0, "fresh: " + boxUpdateText["current"] + "\n", "", []string{"POST /boxes/b9/update"}},
		{[]string{"box", "update", "odd"}, 0, "odd: the agent restarts once its 2 cloud sessions end\n", "", []string{"POST /boxes/b8/update"}},
		{[]string{"box", "update", "full"}, 0, "full: " + boxUpdateText["asked"] + "\n",
			"termag: full's disk is 99% full; the update likely fails.\ntermag: Free space first: `termag ssh full -- termag-box-clean`\n", []string{"POST /boxes/b7/update"}},
		{[]string{"box", "rename", "alpha", "beta"}, 0, "Renamed alpha to beta.\n",
			"ssh reaches it as termag-beta now; re-run `termag ssh-config --install` if your ssh config names termag-alpha.\n", []string{`POST /boxes/b1/rename {"name":"beta"}`}},
		{[]string{"box", "rename", "alpha", "alpha"}, 0, "alpha already has that name.\n", "", nil},
		{[]string{"box", "rename", "vanish", "gone"}, 1, "", "termag: vanish was removed while it was being renamed; run `termag box list`\n", []string{`POST /boxes/b10/rename {"name":"gone"}`}},
		{[]string{"box", "resize", "alpha", "large"}, 2, "", "termag: Resize alpha to large? It stops for two to three minutes, and anything running on it stops.: pass --yes to confirm when no terminal is attached\n", nil},
		{[]string{"box", "resize", "alpha", "large", "--yes"}, 0, "Resizing alpha to large; `termag box list` shows when it is done, or run with --wait.\n", "", []string{`POST /boxes/b1/resize {"size":"large"}`}},
		{[]string{"box", "resize", "alpha", "large", "--yes", "--wait"}, 0, "alpha is now large (r8g.xlarge) and running.\n", "alpha: stopping (0s)\n", []string{`POST /boxes/b1/resize {"size":"large"}`}},
		{[]string{"box", "resize", "parked", "large", "--yes", "--wait"}, 0, "parked is now large (r8g.xlarge) and stopped; `termag box start parked` starts it.\n", "parked: stopping (0s)\n", []string{`POST /boxes/b2/resize {"size":"large"}`}},
		{[]string{"box", "resize", "doomed", "large", "--yes", "--wait"}, 1, "", "doomed: stopping (0s)\ntermag: Resizing doomed failed: EC2 has no r8g.xlarge capacity\n", []string{`POST /boxes/b6/resize {"size":"large"}`}},
		{[]string{"box", "resize", "busy", "large", "--yes"}, 1, "", "termag: busy has 1 turn running. Pass --force to resize anyway.\n", []string{`POST /boxes/b4/resize {"size":"large"}`}},
		{[]string{"box", "resize", "busy", "large", "--yes", "--force"}, 0, "Resizing busy to large; `termag box list` shows when it is done, or run with --wait.\n", "", []string{`POST /boxes/b4/resize {"size":"large","force":true}`}},
		{[]string{"box", "resize", "alpha", "--disk", "200", "--yes"}, 0, "Growing alpha's disk from 120 GB to 200 GB; it stays up, and `termag box list` shows the new size once it has grown.\n", "", []string{`POST /boxes/b1/disk {"sizeGb":200}`}},
		{[]string{"box", "resize", "alpha", "--disk", "120", "--yes"}, 0, "alpha's disk is already 120 GB; nothing to grow.\n", "", []string{`POST /boxes/b1/disk {"sizeGb":120}`}},
		{[]string{"box", "resize", "nulldisk", "--disk", "200", "--yes"}, 0, "nulldisk's disk is already null GB; nothing to grow.\n", "", []string{`POST /boxes/b11/disk {"sizeGb":200}`}},
		{[]string{"box", "resize", "bare", "--disk", "200", "--yes"}, 0, "Growing bare's disk to 200 GB; it stays up, and `termag box list` shows the new size once it has grown.\n", "", []string{`POST /boxes/b5/disk {"sizeGb":200}`}},
		{[]string{"box", "resize", "alpha", "large", "--disk", "200", "--yes"}, 0, "Growing alpha's disk from 120 GB to 200 GB, then resizing it to large; `termag box list` shows when it is done, or run with --wait.\n", "",
			[]string{`POST /boxes/b1/disk {"sizeGb":200}`, `POST /boxes/b1/resize {"size":"large"}`}},
		{[]string{"box", "resize", "alpha", "large", "--disk", "120", "--yes"}, 0, "Resizing alpha to large; `termag box list` shows when it is done, or run with --wait.\n", "",
			[]string{`POST /boxes/b1/disk {"sizeGb":120}`, `POST /boxes/b1/resize {"size":"large"}`}},
		{[]string{"box", "resize", "alpha", "small"}, 0, "alpha is already small.\n", "", nil},
		{[]string{"box", "resize", "alpha"}, 2, "", "termag: Give the size, --disk <GB>, or both. Usage: " + specByName["box resize"].Usage + "\n", nil},
		{[]string{"box", "resize", "alpha", "m8g.large"}, 2, "", "termag: The size is one of small, medium, large, not \"m8g.large\" (sizes only, never an instance type)\n", nil},
		{[]string{"project", "rename", "alpha/web", "alpha/site"}, 0, "Renamed alpha/web to alpha/site.\n", "", []string{"POST /projects/p1/rename {\"name\":\"site\"}"}},
		{[]string{"project", "rename", "alpha/web", "parked/site"}, 2, "", "termag: A project stays on its box; give just the new name\n", nil},
		{[]string{"project", "rename", "alpha/web", "hot"}, 8, "", "termag: Too many requests; slow down\n" +
			"termag: rate-limited; retry only with backoff (error: rate_limited, retry: backoff) — wait at least 30 s (the server's Retry-After), then retry with exponential backoff and jitter, never in a tight loop\n", []string{"POST /projects/p1/rename {\"name\":\"hot\"}"}},
		{[]string{"project", "rename", "alpha/web", "site", "--json"}, 0, "{\n  \"project\": {\n    \"box\": {\n      \"id\": \"b1\",\n      \"name\": \"alpha\"\n    },\n    \"id\": \"p1\",\n    \"name\": \"site\",\n    \"ref\": \"alpha/site\"\n  },\n  \"renamedFrom\": \"alpha/web\"\n}\n", "", []string{"POST /projects/p1/rename {\"name\":\"site\"}"}},
		{[]string{"project", "archive", "alpha/web", "--yes"}, 0, "Archived alpha/web.\n", "", []string{"POST /projects/p1/archive"}},
		{[]string{"project", "archive", "alpha/web", "--yes", "--json"}, 0, "{\n  \"project\": {\n    \"id\": \"p1\",\n    \"ref\": \"alpha/web\"\n  },\n  \"archived\": true\n}\n", "", []string{"POST /projects/p1/archive"}},
		{[]string{"project", "archive", "alpha/web"}, 2, "", "termag: Archive alpha/web: pass --yes to confirm when no terminal is attached\n", nil},
		{[]string{"project", "archive", "alpha/nope", "--yes"}, 3, "", "termag: No project \"nope\" on alpha. Run `termag project list`.\n", nil},
	}
	for _, tc := range change {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := newFakeBoxChange()
			srv := httptest.NewServer(f)
			t.Cleanup(srv.Close)
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			if code := Run(tc.argv, c); code != tc.code {
				t.Errorf("exit %d, want %d (stderr %q)", code, tc.code, errb.String())
			}
			if out.String() != tc.out {
				t.Errorf("stdout %q\n  want %q", out.String(), tc.out)
			}
			if errb.String() != tc.err {
				t.Errorf("stderr %q\n  want %q", errb.String(), tc.err)
			}
			if strings.Join(f.requests, "\n") != strings.Join(tc.requests, "\n") {
				t.Errorf("requests %q\n    want %q", f.requests, tc.requests)
			}
		})
	}
}

// At a terminal, a busy box's blockers are listed and the resize asked about; a yes forces it.
func TestBoxResizeAsksAtATerminal(t *testing.T) {
	for _, tc := range []struct {
		answers  []bool
		code     int
		out, err string
		asked    []string
		requests []string
	}{
		{[]bool{true, true}, 0, "Resizing busy to large; `termag box list` shows when it is done, or run with --wait.\n", "  busy: a turn in web\n",
			[]string{"Resize busy to large? It stops for two to three minutes, and anything running on it stops. [y/N] ", "Resize busy anyway? [y/N] "},
			[]string{`POST /boxes/b4/resize {"size":"large"}`, `POST /boxes/b4/resize {"size":"large","force":true}`}},
		{[]bool{true, false}, 1, "", "  busy: a turn in web\ntermag: Cancelled\n",
			[]string{"Resize busy to large? It stops for two to three minutes, and anything running on it stops. [y/N] ", "Resize busy anyway? [y/N] "},
			[]string{`POST /boxes/b4/resize {"size":"large"}`}},
		{[]bool{false}, 1, "", "termag: Cancelled\n",
			[]string{"Resize busy to large? It stops for two to three minutes, and anything running on it stops. [y/N] "}, nil},
	} {
		t.Run(fmt.Sprint(tc.answers), func(t *testing.T) {
			f := newFakeBoxChange()
			srv := httptest.NewServer(f)
			t.Cleanup(srv.Close)
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			c.Interactive = true
			var asked []string
			c.Confirm = func(q string) bool { asked = append(asked, q); return tc.answers[len(asked)-1] }
			if code := Run([]string{"box", "resize", "busy", "large"}, c); code != tc.code {
				t.Errorf("exit %d, want %d", code, tc.code)
			}
			if out.String() != tc.out || errb.String() != tc.err || strings.Join(asked, "|") != strings.Join(tc.asked, "|") {
				t.Errorf("stdout %q stderr %q asked %q", out.String(), errb.String(), asked)
			}
			if strings.Join(f.requests, "\n") != strings.Join(tc.requests, "\n") {
				t.Errorf("requests %q, want %q", f.requests, tc.requests)
			}
		})
	}
}
