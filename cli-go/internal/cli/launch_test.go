package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// fakeLaunch is an orchestrator with POST /api/cli/v1/launch, answering as mode says.
type fakeLaunch struct {
	mode   string
	posts  int
	bodies []map[string]any
}

func (f *fakeLaunch) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/termag/api/cli/v1/launch" || r.Method != "POST" {
		w.WriteHeader(404)
		_, _ = io.WriteString(w, `{"error":"No such CLI endpoint; this termag CLI may be newer than the orchestrator","code":"not_found"}`)
		return
	}
	f.posts++
	var b map[string]any
	_ = json.NewDecoder(r.Body).Decode(&b)
	f.bodies = append(f.bodies, b)
	w.Header().Set("content-type", "application/json")
	switch f.mode {
	case "off":
		w.WriteHeader(404)
		_, _ = io.WriteString(w, `{"error":"termag launch is not on for you (chat-agents-panel-enabled)","code":"agents-panel-off"}`)
	case "old":
		w.WriteHeader(404)
		_, _ = io.WriteString(w, `{"error":"No such CLI endpoint; this termag CLI may be newer than the orchestrator","code":"not_found"}`)
	case "nosession":
		w.WriteHeader(409)
		_, _ = io.WriteString(w, `{"error":"this isn't a session termag can check","code":"no_session"}`)
	default:
		auto := ""
		first := `{"outcome":"held"}`
		if f.mode == "newbox" {
			auto = `,"autoWanted":"new-box"`
		}
		if f.mode == "refused" {
			first = `{"outcome":"refused","error":"The box failed","code":"offline"}`
		}
		// What the orchestrator always answers: a launched session starts read-only.
		trust := `"trusted":false,"readOnlyBecause":"a launched session never gets this session's trust; to give it Full access, open it in termag and choose Trust this repository above its composer"`
		w.WriteHeader(201)
		_, _ = io.WriteString(w, `{"address":"ws:wnew0001","workstreamId":"wnew0001","projectId":"pnew","projectName":"widgets-2","workstream":"main",`+
			`"title":"Fix it","box":{"id":"i-a2","name":"termag-2"},"placement":{"how":"auto","reason":[]`+auto+`},`+
			`"model":{"provider":"claude-chat","model":"opus","fromCaller":true},`+trust+`,"firstMessage":`+first+`}`)
	}
}

func TestLaunch(t *testing.T) {
	cases := []struct {
		mode  string
		argv  []string
		stdin string
		code  int
		out   []string
		err   []string
		posts int
	}{
		{"", []string{"launch", "--title", " Fix it ", "look at the e2e run"}, "", 0, []string{"ws:wnew0001\n"},
			[]string{`started "Fix it" as termag-2/widgets-2 on opus; it reports nothing back (termag send ws:wnew0001 to reach it)`}, 1},
		{"", []string{"launch", "--title", "Fix it", "-"}, "from stdin\n", 0, []string{"ws:wnew0001\n"}, nil, 1},
		{"", []string{"launch", "--title", "Fix it", "go", "--json"}, "", 0, []string{`"address": "ws:wnew0001"`, `"workstreamId": "wnew0001"`, `"projectId": "pnew"`, `"workstream": "main"`}, nil, 1},
		{"newbox", []string{"launch", "--title", "Fix it", "go"}, "", 0, []string{"ws:wnew0001"}, []string{"Runs on: Auto wanted a new box"}, 1},
		{"refused", []string{"launch", "--title", "Fix it", "go"}, "", 0, []string{"ws:wnew0001"}, []string{"its first prompt was refused (The box failed); send it with termag send ws:wnew0001"}, 1},
		{"", []string{"launch", "--title", "Fix it", "go"}, "", 0, []string{"ws:wnew0001"}, []string{"termag: it starts read-only: a launched session never gets this session's trust; to give it Full access, open it in termag and choose Trust this repository above its composer"}, 1},
		{"off", []string{"launch", "--title", "Fix it", "go"}, "", 3, nil, []string{"termag launch isn't on for you on this orchestrator (chat-agents-panel-enabled)"}, 1},
		{"old", []string{"launch", "--title", "Fix it", "go"}, "", 3, nil, []string{"This orchestrator has no termag launch yet"}, 1},
		{"nosession", []string{"launch", "--title", "Fix it", "go"}, "", 1, nil, []string{"(no_session)"}, 1},
		{"", []string{"launch", "go"}, "", 2, nil, []string{"Give the new session a title with --title"}, 0},
		{"", []string{"launch", "--title", "  ", "go"}, "", 2, nil, []string{"Give the new session a title with --title"}, 0},
		{"", []string{"launch", "--title", "Fix it"}, "", 2, nil, []string{"Give the first prompt as an argument, or `-`"}, 0},
		{"", []string{"launch", "--title", "Fix it", "-"}, "  \n", 2, nil, []string{"The prompt is empty"}, 0},
		{"", []string{"launch", "--title", "Fix it", "a", "b"}, "", 2, nil, []string{"Too many arguments"}, 0},
	}
	for _, tc := range cases {
		t.Run(tc.mode+" "+strings.Join(tc.argv, " "), func(t *testing.T) {
			f := &fakeLaunch{mode: tc.mode}
			srv := httptest.NewServer(f)
			defer srv.Close()
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			c.Env["TERMAG_PROJECT_ID"] = "pcaller"
			c.Env["TERMAG_WORKSTREAM"] = "main"
			c.Stdin = strings.NewReader(tc.stdin)
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			if code := Run(tc.argv, c); code != tc.code {
				t.Errorf("exit %d, want %d (stderr %q)", code, tc.code, errb.String())
			}
			for _, s := range tc.out {
				if !strings.Contains(out.String(), s) {
					t.Errorf("stdout lacks %q:\n%s", s, out.String())
				}
			}
			for _, s := range tc.err {
				if !strings.Contains(errb.String(), s) {
					t.Errorf("stderr lacks %q: %q", s, errb.String())
				}
			}
			if f.posts != tc.posts {
				t.Errorf("%d POSTs, want %d", f.posts, tc.posts)
			}
		})
	}
}

// Text mode's stdout is the address alone, and the body carries the title, the prompt and the sender.
func TestLaunchRequest(t *testing.T) {
	f := &fakeLaunch{}
	srv := httptest.NewServer(f)
	defer srv.Close()
	c, out, _ := testCtx(t)
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	c.Env["TERMAG_PROJECT_ID"] = "pcaller"
	c.Env["TERMAG_WORKSTREAM"] = "main"
	c.Stdin = strings.NewReader("line one\nline two\n")
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	if code := Run([]string{"launch", "--title", "Fix it", "-"}, c); code != 0 {
		t.Fatalf("exit %d", code)
	}
	if out.String() != "ws:wnew0001\n" {
		t.Errorf("stdout %q, want the address alone", out.String())
	}
	got := f.bodies[0]
	if got["title"] != "Fix it" || got["text"] != "line one\nline two\n" {
		t.Errorf("body %v", got)
	}
	sender, _ := got["sender"].(map[string]any)
	if sender["projectId"] != "pcaller" || sender["workstream"] != "main" {
		t.Errorf("sender %v", got["sender"])
	}
}
