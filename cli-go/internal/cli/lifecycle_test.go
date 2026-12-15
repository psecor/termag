package cli

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeBoxes is an orchestrator with a few boxes whose states the lifecycle endpoints move.
type fakeBoxes struct {
	mu    sync.Mutex
	boxes []map[string]any
	// requests: "METHOD path body", in order (GET /boxes and /usage left out).
	requests []string
}

func newFakeBoxes() *fakeBoxes {
	box := func(id, name, state string, projects ...map[string]any) map[string]any {
		if projects == nil {
			projects = []map[string]any{}
		}
		return map[string]any{"id": id, "name": name, "addressable": true, "state": state, "agentConnected": state == "running",
			"error": nil, "size": "small", "instanceType": "m8g.large", "projects": projects}
	}
	return &fakeBoxes{boxes: []map[string]any{
		box("b1", "alpha", "running", map[string]any{"id": "p1", "name": "web", "label": ""}, map[string]any{"id": "p2", "name": "orch", "label": "space orchestrator for s"}),
		box("b2", "parked", "stopped"),
		box("b3", "busy", "running"),
		box("b4", "racing", "hibernated"),
		box("b5", "waking", "stopped"),
		box("b6", "dying", "stopping"),
		box("b7", "vanishing", "stopped"),
		box("b8", "fading", "running"),
	}}
}

func (f *fakeBoxes) find(id string) map[string]any {
	for _, b := range f.boxes {
		if b["id"] == id {
			return b
		}
	}
	return nil
}

func (f *fakeBoxes) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	body, _ := io.ReadAll(r.Body)
	reply := func(status int, v any) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	if r.Method == "GET" && path == "/boxes" {
		reply(200, map[string]any{"boxes": f.boxes})
		// A box that was asked to start is up by the next look; a stopping one gets there.
		for _, b := range f.boxes {
			switch b["state"] {
			case "starting":
				b["state"], b["agentConnected"] = "running", true
			case "stopping":
				b["state"] = "stopped"
			}
		}
		return
	}
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+path+" "+string(body)))
	parts := strings.Split(strings.TrimPrefix(path, "/boxes/"), "/")
	b := f.find(parts[0])
	if b == nil {
		reply(404, map[string]any{"error": "No such box", "code": "not_found"})
		return
	}
	action := ""
	if len(parts) > 1 {
		action = parts[1]
	}
	switch {
	case r.Method == "POST" && (action == "start" || action == "stop") && (b["name"] == "vanishing" || b["name"] == "fading"):
		// Terminated between the orchestrator accepting the action and reading the box again.
		reply(202, map[string]any{"box": nil})
	case r.Method == "POST" && action == "start":
		if b["name"] == "racing" {
			b["state"] = "starting"
			reply(409, map[string]any{"error": "A start is already under way", "code": "conflict"})
			return
		}
		b["state"] = "starting"
		reply(200, map[string]any{"box": b})
	case r.Method == "POST" && action == "stop":
		if b["name"] == "busy" && !strings.Contains(string(body), `"force":true`) {
			reply(409, map[string]any{"error": "busy runs 2 Claude Code cloud sessions.", "code": "box_busy", "forceable": true,
				"blockers": []any{map[string]any{"reason": "cloud session one"}, map[string]any{"reason": "cloud session two"}}})
			return
		}
		b["state"] = "stopping"
		reply(200, map[string]any{"box": b})
	case r.Method == "POST" && action == "keep-running":
		hours := any(4)
		if b["name"] == "parked" {
			hours = nil
		}
		reply(200, map[string]any{"lifecycle": map[string]any{"idleHibernateHours": nil, "hibernatedTerminateDays": 7, "warning": nil, "idleLimitHours": hours, "idleLimitSource": "default"}})
	case r.Method == "PATCH" && action == "lifecycle":
		var in map[string]any
		_ = json.Unmarshal(body, &in)
		lc := map[string]any{"idleHibernateHours": 4, "hibernatedTerminateDays": 1, "warning": nil, "idleLimitHours": 4, "idleLimitSource": "own"}
		for k, v := range in {
			lc[k] = v
		}
		if in["idleHibernateHours"] == nil {
			if _, ok := in["idleHibernateHours"]; ok {
				lc["idleLimitSource"], lc["idleLimitHours"] = "default", 6
			}
		}
		if v, ok := in["hibernatedTerminateDays"].(float64); ok && v > 30 {
			lc["warning"] = "That is longer than most boxes need."
		}
		reply(200, map[string]any{"lifecycle": lc})
	case r.Method == "DELETE" && action == "":
		n := len(b["projects"].([]map[string]any))
		reply(200, map[string]any{"archivedProjects": n})
	default:
		reply(404, map[string]any{"error": "Not found", "code": "not_found"})
	}
}

// The Node CLI and the Go binary print the same, byte for byte, and exit the same, for every
// lifecycle line the Go binary now runs itself.
func TestBoxLifecycleMatchesNode(t *testing.T) {
	cases := [][]string{
		{"box", "keep", "alpha"},
		{"box", "keep", "alpha", "--json"},
		{"box", "keep", "parked"},
		{"box", "keep", "b1"}, // by id
		{"box", "keep", "nope"},
		{"box", "keep", "nope", "--json"},
		{"box", "keep", "alpha/web"},
		{"box", "keep"},
		{"box", "start", "parked"},
		{"box", "start", "parked", "--json"},
		{"box", "start", "alpha"},
		{"box", "start", "racing"},
		{"box", "start", "waking", "--wait"},
		{"box", "start", "waking", "--wait", "--json"},
		{"box", "start", "alpha", "--timeout", "0"},
		{"box", "start", "alpha", "--timeout", "0o454"},
		{"box", "start", "alpha", "--wait", "--timeout", "0O17", "--json"},
		{"box", "start", "alpha", "--wait", "--timeout", "0b101"},
		{"box", "start", "alpha", "--timeout", "0B2"},
		{"box", "start", "alpha", "--timeout", "0o8"},
		{"box", "start", "alpha", "--timeout", "0b0"},
		{"box", "start", "alpha", "--timeout", "0x"},
		{"box", "stop", "alpha"},
		{"box", "stop", "alpha", "--json"},
		{"box", "stop", "parked"},
		{"box", "stop", "dying", "--json"},
		{"box", "stop", "busy"},
		{"box", "stop", "busy", "--json"},
		{"box", "stop", "busy", "--force"},
		{"box", "stop", "busy", "--yes"},
		{"box", "set", "alpha", "--auto-park", "4h"},
		{"box", "set", "alpha", "--auto-park", "OFF"},
		{"box", "set", "alpha", "--terminate-after", "1"},
		{"box", "set", "alpha", "--terminate-after", "45d", "--auto-park", "2"},
		{"box", "set", "alpha", "--terminate-after", "off", "--json"},
		{"box", "set", "alpha", "--auto-park", "4 hours"},
		{"box", "set", "alpha", "--terminate-after", "1.5d"},
		{"box", "set", "alpha"},
		{"box", "rm", "alpha", "--yes"},
		{"box", "rm", "alpha", "--yes", "--json"},
		{"box", "rm", "parked", "--yes"},
		{"box", "rm", "parked"},
		{"box", "terminate", "parked", "--yes"},
	}
	for _, argv := range cases {
		t.Run(strings.Join(argv, " "), func(t *testing.T) {
			t.Parallel()
			node, goOut := parityRun(t, func() http.Handler { return newFakeBoxes() }, argv...)
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
		})
	}
}

func lifecycleCtx(t *testing.T, f *fakeBoxes) (*Ctx, *bytes.Buffer, *bytes.Buffer) {
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	c, out, errb := testCtx(t)
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	return c, out, errb
}

// The same lines, pinned in-process (they run without Node too), with the requests each sends.
func TestBoxLifecycleCommands(t *testing.T) {
	cases := []struct {
		argv     []string
		code     int
		out, err string
		requests []string
	}{
		{[]string{"box", "keep", "alpha"}, 0, "Kept alpha running: it parks after another 4 h with no activity.\n", "", []string{"POST /boxes/b1/keep-running"}},
		{[]string{"box", "keep", "parked"}, 0, "Kept parked running.\n", "", []string{"POST /boxes/b2/keep-running"}},
		{[]string{"box", "keep", "alpha", "--json"}, 0, "{\n  \"box\": {\n    \"id\": \"b1\",\n    \"name\": \"alpha\"\n  },\n  \"lifecycle\": {\n    \"hibernatedTerminateDays\": 7,\n    \"idleHibernateHours\": null,\n    \"idleLimitHours\": 4,\n    \"idleLimitSource\": \"default\",\n    \"warning\": null\n  }\n}\n", "", []string{"POST /boxes/b1/keep-running"}},
		{[]string{"box", "keep", "nope"}, 3, "", "termag: No box named \"nope\". Run `termag box list`.\n", nil},
		{[]string{"box", "keep", "a/b"}, 2, "", "termag: \"a/b\" names a project; a box is named without a slash\n", nil},
		{[]string{"box", "keep"}, 2, "", "termag: Missing the box. Usage: termag box keep <box>\n", nil},
		{[]string{"box", "start", "parked"}, 0, "Starting parked (starting).\n", "", []string{"POST /boxes/b2/start"}},
		{[]string{"box", "start", "alpha"}, 0, "alpha is already running.\n", "", nil},
		{[]string{"box", "start", "racing"}, 0, "racing is already starting.\n", "", []string{"POST /boxes/b4/start"}},
		{[]string{"box", "start", "waking", "--wait"}, 0, "waking is running.\n", "waking: starting (0s)\n", []string{"POST /boxes/b5/start"}},
		{[]string{"box", "start", "dying", "--wait"}, 0, "dying is running.\n", "dying: stopping, starting it once that finishes\ndying: starting (0s)\n", []string{"POST /boxes/b6/start"}},
		{[]string{"box", "start", "x", "--timeout=-1"}, 2, "", "termag: --timeout takes a number of seconds\n", nil},
		{[]string{"box", "start", "alpha", "--wait", "--timeout", "0o454"}, 0, "alpha is running.\n", "", nil},
		{[]string{"box", "start", "x", "--timeout", "0o9"}, 2, "", "termag: --timeout takes a number of seconds\n", nil},
		{[]string{"box", "start", "vanishing"}, 1, "", "termag: vanishing was removed while it was being started; run `termag box list`\n", []string{"POST /boxes/b7/start"}},
		{[]string{"box", "start", "vanishing", "--json"}, 1, "", `{"error":{"code":"failed","message":"vanishing was removed while it was being started; run ` + "`termag box list`" + `"}}` + "\n", []string{"POST /boxes/b7/start"}},
		{[]string{"box", "stop", "fading"}, 1, "", "termag: fading was removed while it was being stopped; run `termag box list`\n", []string{"POST /boxes/b8/stop"}},
		{[]string{"box", "stop", "alpha"}, 0, "Stopping alpha; its disk and projects are kept.\n", "", []string{"POST /boxes/b1/stop"}},
		{[]string{"box", "stop", "parked"}, 0, "parked is already stopped.\n", "", nil},
		{[]string{"box", "stop", "busy"}, 1, "", "termag: busy runs 2 Claude Code cloud sessions. Pass --force to stop it anyway.\n", []string{"POST /boxes/b3/stop"}},
		{[]string{"box", "stop", "busy", "--force"}, 0, "Stopping busy; its disk and projects are kept.\n", "", []string{`POST /boxes/b3/stop {"force":true}`}},
		{[]string{"box", "stop", "busy", "--yes"}, 1, "", "termag: busy runs 2 Claude Code cloud sessions. Pass --force to stop it anyway.\n", []string{"POST /boxes/b3/stop"}},
		{[]string{"box", "set", "alpha", "--terminate-after", "45d", "--auto-park", "2"}, 0, "alpha is stopped after 2 h idle.\nalpha is terminated 45 days after auto-park stops it, or 90 days by default while it has work that isn't pushed anywhere.\n", "Warning: That is longer than most boxes need.\n", []string{`PATCH /boxes/b1/lifecycle {"idleHibernateHours":2,"hibernatedTerminateDays":45}`}},
		{[]string{"box", "set", "alpha", "--auto-park", "off"}, 0, "alpha has no idle setting of its own, so it is stopped after 6 h idle.\n", "", []string{`PATCH /boxes/b1/lifecycle {"idleHibernateHours":null}`}},
		{[]string{"box", "set", "alpha", "--terminate-after", "1"}, 0, "alpha is terminated 1 day after auto-park stops it, or 90 days by default while it has work that isn't pushed anywhere.\n", "", []string{`PATCH /boxes/b1/lifecycle {"hibernatedTerminateDays":1}`}},
		{[]string{"box", "set", "alpha", "--terminate-after", "off"}, 0, "alpha is never terminated automatically.\n", "", []string{`PATCH /boxes/b1/lifecycle {"hibernatedTerminateDays":null}`}},
		{[]string{"box", "set", "alpha", "--auto-park", "4 hours"}, 2, "", "termag: --auto-park takes a number of hours (like 1h) or off, not \"4 hours\"\n", nil},
		{[]string{"box", "set", "alpha"}, 2, "", "termag: Give --auto-park, --terminate-after or both. Usage: termag box set <box> [--auto-park <hours>h|off] [--terminate-after <days>d|off]\n", nil},
		{[]string{"box", "rm", "alpha", "--yes"}, 0, "Terminated alpha and archived 2 project(s).\n", "", []string{`DELETE /boxes/b1 {"confirmed":true}`}},
		{[]string{"box", "rm", "parked", "--yes"}, 0, "Terminated parked.\n", "", []string{`DELETE /boxes/b2 {"confirmed":true}`}},
		{[]string{"box", "rm", "alpha"}, 2, "", "termag: Terminate alpha and archive its projects (web, orch (space orchestrator for s)): pass --yes to confirm when no terminal is attached\n", nil},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := newFakeBoxes()
			c, out, errb := lifecycleCtx(t, f)
			if code := Run(tc.argv, c); code != tc.code {
				t.Errorf("exit %d, want %d (stderr %q)", code, tc.code, errb.String())
			}
			if out.String() != tc.out {
				t.Errorf("stdout %q, want %q", out.String(), tc.out)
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

// At a terminal, a busy box's blockers are listed and the stop asked about; a yes forces it.
// `box rm` asks before it terminates; a no is "Cancelled" and sends nothing.
// A box terminated while a start or stop was accepted comes back as { box: null }. Node throws a
// TypeError reading its name (exit 1, nothing on stdout, under --json too); Go exits 1 with a line
// of its own. The exit code and the empty stdout are the contract compared here; the message is not.
func TestBoxLifecycleVanishedBoxExitsAsNode(t *testing.T) {
	for _, argv := range [][]string{
		{"box", "start", "vanishing"}, {"box", "start", "vanishing", "--json"}, {"box", "start", "vanishing", "--wait"},
		{"box", "stop", "fading"}, {"box", "stop", "fading", "--json"},
	} {
		t.Run(strings.Join(argv, " "), func(t *testing.T) {
			t.Parallel()
			node, goOut := parityRun(t, func() http.Handler { return newFakeBoxes() }, argv...)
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

func TestBoxLifecycleAsksAtATerminal(t *testing.T) {
	cases := []struct {
		argv     []string
		answer   bool
		code     int
		out, err string
		asked    string
		requests []string
	}{
		{[]string{"box", "stop", "busy"}, true, 0, "Stopping busy; its disk and projects are kept.\n", "  cloud session one\n  cloud session two\n",
			"Stop busy anyway? [y/N] ", []string{"POST /boxes/b3/stop", `POST /boxes/b3/stop {"force":true}`}},
		{[]string{"box", "stop", "busy"}, false, 1, "", "  cloud session one\n  cloud session two\ntermag: Cancelled\n",
			"Stop busy anyway? [y/N] ", []string{"POST /boxes/b3/stop"}},
		{[]string{"box", "rm", "alpha"}, true, 0, "Terminated alpha and archived 2 project(s).\n", "",
			"Terminate alpha and archive its projects (web, orch (space orchestrator for s))? [y/N] ", []string{`DELETE /boxes/b1 {"confirmed":true}`}},
		{[]string{"box", "rm", "parked"}, false, 1, "", "termag: Cancelled\n", "Terminate parked? [y/N] ", nil},
	}
	for _, tc := range cases {
		t.Run(fmt.Sprintf("%s %v", strings.Join(tc.argv, " "), tc.answer), func(t *testing.T) {
			f := newFakeBoxes()
			c, out, errb := lifecycleCtx(t, f)
			c.Interactive = true
			var asked string
			c.Confirm = func(q string) bool { asked = q; return tc.answer }
			if code := Run(tc.argv, c); code != tc.code {
				t.Errorf("exit %d, want %d", code, tc.code)
			}
			if out.String() != tc.out || errb.String() != tc.err || asked != tc.asked {
				t.Errorf("stdout %q stderr %q asked %q", out.String(), errb.String(), asked)
			}
			if strings.Join(f.requests, "\n") != strings.Join(tc.requests, "\n") {
				t.Errorf("requests %q, want %q", f.requests, tc.requests)
			}
		})
	}
}
