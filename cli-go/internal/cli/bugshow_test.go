package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// bugShowReports are GET /bug-reports/:id's answers, by id: one with every row, one with every
// field null or empty (credential "user", cliVersion "": ?? keeps it, || would not), one never triaged.
var bugShowReports = map[string]string{
	"bug9": `{"report":{"id":"bug9","title":"put 403 again","body":"Ran it.\n\nGot a 403. \n\n","status":"duplicate","severity":"medium","area":"spaces",
"createdAt":"2026-10-30T11:05:00.000Z","triagedAt":"2026-10-31T08:00:00.000Z","command":"termag space put x s:y","errorOutput":"termag: 403\n  at put\n\n",
"linkUrl":"https://github.com/example-org/termag/issues/12","duplicateOfId":"bug7","workstream":"fix-put","credential":"box",
"agentProvider":"claude","agentModel":"claude-opus-5-5","agentVersion":"claude-code 2.1.312","cliVersion":"0.4.1000+abcd1234",
"boxAgentCommit":"deadbeef","boxAgentCapabilities":["cli-go-fallback-v1","git-tunnel"],"boxImage":"ami-123","redacted":["github-token","aws-key"]},
"reporter":{"user":"c@d.e","box":"alpha","project":"repo"},
"events":[{"actor":"admin@x.y","createdAt":"2026-10-31T08:00:00.000Z","status":"duplicate","duplicateOfId":"bug7","linkUrl":null,"note":"same   as\nbug7"},
{"actor":"admin@x.y","createdAt":"2026-10-31T09:00:00.000Z","status":null,"duplicateOfId":null,"linkUrl":"https://github.com/example-org/termag/issues/12","note":null},
{"actor":"admin@x.y","createdAt":"2026-10-31T10:00:00.000Z","status":null,"duplicateOfId":null,"linkUrl":"","note":"` + strings.Repeat("long note ", 20) + `"},
{"actor":"admin@x.y","createdAt":"2026-10-31T11:00:00.000Z","status":"triaged","duplicateOfId":"bug7","linkUrl":null,"note":""},
{"actor":"admin@x.y","createdAt":"2026-10-31T12:00:00.000Z","status":null,"duplicateOfId":null,"linkUrl":null,"note":null}],
"duplicateOf":{"id":"bug7","title":"space put 403s through the broker, a title long enough to be cut — ünïcödé 🎉"},
"duplicates":[{"id":"bug11","title":"x","status":"duplicate"},{"id":"bug12","title":"y","status":"duplicate"}]}`,
	"bug1": `{"report":{"id":"bug1","title":"t","body":"b","status":"new","severity":"low","area":"other","createdAt":"bad date","triagedAt":null,
"command":"","errorOutput":null,"linkUrl":null,"duplicateOfId":null,"workstream":"ws","credential":"user","agentProvider":"","agentModel":null,
"agentVersion":"codex 1.0","cliVersion":"","boxAgentCommit":null,"boxImage":null,"redacted":[]},
"reporter":{"user":"a@b.c","box":null,"project":null},"events":[],"duplicateOf":null,"duplicates":[]}`,
	"bug2": `{"report":{"id":"bug2","title":"t2","body":"body","status":"new","severity":"high","area":"cli","createdAt":"2026-11-01T00:00:00.000Z","triagedAt":null,
"command":null,"errorOutput":"","linkUrl":null,"duplicateOfId":null,"workstream":null,"credential":"box","agentProvider":null,"agentModel":null,
"agentVersion":null,"cliVersion":null,"boxAgentCommit":null,"boxAgentCapabilities":[],"boxImage":null,"redacted":[],"extra":1.5},
"reporter":{"user":"a@b.c","box":"beta","project":"p"},"events":[],"duplicateOf":null,"duplicates":[]}`,
}

// bugShowFake answers GET and PATCH /bug-reports/:id, recording each request but /usage.
type bugShowFake struct {
	mu       sync.Mutex
	requests []string
	auths    []string
}

func (f *bugShowFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	raw, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+path+" "+string(raw)))
	f.auths = append(f.auths, r.Header.Get("Authorization"))
	f.mu.Unlock()
	id := strings.TrimPrefix(path, "/bug-reports/")
	fail := func(status int, body string) { w.WriteHeader(status); w.Write([]byte(body)) }
	if id == "forbidden" {
		fail(403, `{"error":"Only termag admins can read or triage bug reports","code":"forbidden"}`)
		return
	}
	// The real route for counts sits before /:id (backend routes/cliBugReports.ts): totals, no report.
	if id == "counts" && r.Method == "GET" {
		w.Write([]byte(`{"counts":{"new":3,"triaged":1,"duplicate":2,"fixed":0,"wontfix":0}}`))
		return
	}
	detail, ok := bugShowReports[id]
	if !ok {
		fail(404, `{"error":"No bug report `+id+`","code":"not_found"}`)
		return
	}
	switch r.Method {
	case "GET":
		w.Write([]byte(detail))
	case "PATCH":
		var d map[string]json.RawMessage
		_ = json.Unmarshal([]byte(detail), &d)
		report := newObject()
		_ = report.UnmarshalJSON(d["report"])
		var in map[string]any
		_ = json.Unmarshal(raw, &in)
		if link, ok := in["link"].(string); ok {
			if link != "" && !strings.HasPrefix(link, "https://github.com/") {
				fail(400, `{"error":"link must be a GitHub issue or pull request URL","code":"invalid"}`)
				return
			}
			if link == "" {
				report.Set("linkUrl", nil)
			} else {
				report.Set("linkUrl", link)
			}
		}
		// parseTriageChange (backend services/bugReports.ts): its refusals are 400s with no code.
		refuse := func(msg string) { fail(400, `{"error":"`+msg+`"}`) }
		status, hasStatus := in["status"].(string)
		if hasStatus && !contains([]string{"new", "triaged", "duplicate", "fixed", "wontfix"}, status) {
			refuse("status is one of new, triaged, duplicate, fixed, wontfix")
			return
		}
		if dup, ok := in["duplicateOf"].(string); ok && dup != "" {
			dup = strings.TrimSpace(dup)
			// parseTriageChange rejects the id's shape before any lookup: A-Za-z0-9_- and at most 80.
			if len(dup) > 80 || strings.IndexFunc(dup, func(r rune) bool {
				return !(r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == '-')
			}) >= 0 {
				refuse("duplicateOf is a bug report id")
				return
			}
			switch {
			case dup == id:
				refuse("a report cannot be a duplicate of itself")
				return
			case hasStatus && status != "duplicate":
				refuse("duplicateOf goes with status duplicate")
				return
			}
			if _, known := bugShowReports[dup]; !known && dup != "bug7" {
				refuse("No bug report " + dup + " to be a duplicate of")
				return
			}
			report.Set("status", "duplicate").Set("duplicateOfId", dup)
		} else if status == "duplicate" {
			refuse("status duplicate needs duplicateOf: the report it duplicates")
			return
		} else if hasStatus {
			report.Set("status", status).Set("duplicateOfId", nil)
		}
		w.Write([]byte(CompactJSON(newObject().Set("report", report))))
	default:
		fail(405, `{"error":"no"}`)
	}
}

var bugShowLines = [][]string{
	{"bug", "show", "bug9"},
	{"bug", "show", "bug9", "--json"},
	{"bug", "show", "bug1"},
	{"bug", "show", "bug2"},
	{"bug", "show", "bug2", "--json"},
	{"bug", "show", " bug1 "},
	{"bug", "show", "nope"},
	{"bug", "show", "nope", "--json"},
	{"bug", "show", "forbidden"},
	{"bug", "show"},
	{"bug", "show", "  "},
	{"bug", "show", "a b"},
	{"bug", "show", "bug/1", "--json"},
	{"bug", "show", strings.Repeat("x", 81)},
	{"bug", "show", "bug1", "extra"},
	{"bug", "show", "counts", "--json"},
	{"bug", "triage", "bug1", "--status", "fixed"},
	{"bug", "triage", "bug1", "--status", " triaged ", "--json"},
	{"bug", "triage", "bug1", "--status", "closed"},
	{"bug", "triage", "bug1", "--status", ""},
	{"bug", "triage", "bug1", "--status", "duplicate"},
	{"bug", "triage", "bug1", "--duplicate-of", " bug7 "},
	{"bug", "triage", "bug1", "--duplicate-of", "bug404"},
	{"bug", "triage", "bug1", "--duplicate-of", "bug/7"},
	{"bug", "triage", "bug1", "--duplicate-of", strings.Repeat("x", 81)},
	{"bug", "triage", "bug1", "--duplicate-of", "bug7", "--status", "triaged"},
	{"bug", "triage", "bug1", "--duplicate-of", "bug7", "--status", "duplicate"},
	{"bug", "triage", "bug1", "--duplicate-of", "bug1"},
	{"bug", "triage", "bug9", "--link", " https://github.com/example-org/termag/pull/3 ", "--note", "  fixed by #3 "},
	{"bug", "triage", "bug9", "--link", ""},
	{"bug", "triage", "bug9", "--link", "https://example.com/x"},
	{"bug", "triage", "bug2", "--note", "looked"},
	{"bug", "triage", "bug2", "--note", "looked", "--json"},
	{"bug", "triage", "bug2"},
	{"bug", "triage", "bug2", "--json"},
	{"bug", "triage", "--status", "fixed"},
	{"bug", "triage", "b!", "--status", "fixed"},
	{"bug", "triage", "nope", "--status", "fixed"},
	{"bug", "triage", "forbidden", "--note", "x", "--json"},
}

// Node and Go print the same, byte for byte, exit the same and send the same requests, for each line.
func TestBugShowAndTriageMatchNode(t *testing.T) {
	for _, argv := range bugShowLines {
		t.Run(strings.Join(argv, " "), func(t *testing.T) {
			t.Parallel()
			var fakes []*bugShowFake
			node, goOut := parityRun(t, func() http.Handler { f := &bugShowFake{}; fakes = append(fakes, f); return f }, argv...)
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if len(fakes) == 2 && strings.Join(fakes[0].requests, "\n") != strings.Join(fakes[1].requests, "\n") {
				t.Errorf("requests:\nNode %q\nGo   %q", fakes[0].requests, fakes[1].requests)
			}
		})
	}
}

// Pinned in-process, so they hold without Node: the output and the requests each line sends.
func TestBugShowAndTriageCommands(t *testing.T) {
	bug9 := "Report:       bug9\n" +
		"Title:        put 403 again\n" +
		"Status:       duplicate of bug7 (space put 403s through the broker, a title long enough to b…)\n" +
		"Severity:     medium\n" +
		"Area:         spaces\n" +
		"Filed:        2026-10-30 11:05 UTC by c@d.e with a box token\n" +
		"Box:          alpha\n" +
		"Project:      repo (fix-put)\n" +
		"Agent:        claude, claude-code 2.1.312, claude-opus-5-5\n" +
		"CLI:          0.4.1000+abcd1234\n" +
		"Box agent:    deadbeef\n" +
		"Capabilities: cli-go-fallback-v1 git-tunnel\n" +
		"Box image:    ami-123\n" +
		"Link:         https://github.com/example-org/termag/issues/12\n" +
		"Redacted:     github-token, aws-key\n" +
		"Duplicates:   bug11, bug12\n" +
		"\nCommand:\n  termag space put x s:y\n" +
		"\nError output:\ntermag: 403\n  at put\n" +
		"\nRan it.\n\nGot a 403.\n\n" +
		"History:\n" +
		"  2026-10-31 08:00 UTC  admin@x.y: status duplicate of bug7, \"same as bug7\"\n" +
		"  2026-10-31 09:00 UTC  admin@x.y: link https://github.com/example-org/termag/issues/12\n" +
		"  2026-10-31 10:00 UTC  admin@x.y: cleared the link, \"" + strings.TrimSpace(strings.Repeat("long note ", 12)) + "…\"\n" +
		"  2026-10-31 11:00 UTC  admin@x.y: status triaged\n" +
		"  2026-10-31 12:00 UTC  admin@x.y: changed\n"
	bug1 := "Report:       bug1\nTitle:        t\nStatus:       new\nSeverity:     low\nArea:         other\n" +
		"Filed:        - by a@b.c with a sign-in\nBox:          -\nProject:      -\nAgent:        codex 1.0\nCLI:          \n" +
		"Box agent:    -\nCapabilities: -\nBox image:    -\nLink:         -\n\nb\n\nNot triaged yet.\n"
	cases := []struct {
		argv     []string
		code     int
		out, err string
		requests []string
	}{
		{[]string{"show", "bug9"}, 0, bug9, "", []string{"GET /bug-reports/bug9"}},
		{[]string{"show", " bug1 "}, 0, bug1, "", []string{"GET /bug-reports/bug1"}},
		{[]string{"show", "nope"}, 3, "", "termag: No bug report nope\n", []string{"GET /bug-reports/nope"}},
		{[]string{"show"}, 2, "", "termag: Missing <id>. Usage: termag bug show <id>\n", nil},
		{[]string{"show", "a b"}, 2, "", "termag: Not a bug report id: a b\n", nil},
		{[]string{"triage", "bug1", "--status", " fixed "}, 0, "Triaged bug1: status fixed.\n", "", []string{`PATCH /bug-reports/bug1 {"status":"fixed"}`}},
		{[]string{"triage", "bug1", "--duplicate-of", " bug7 ", "--status", "triaged"}, 2, "", "termag: duplicateOf goes with status duplicate\n",
			[]string{`PATCH /bug-reports/bug1 {"status":"triaged","duplicateOf":"bug7"}`}},
		{[]string{"triage", "bug1", "--duplicate-of", " bug7 ", "--status", "duplicate"}, 0, "Triaged bug1: status duplicate of bug7.\n", "",
			[]string{`PATCH /bug-reports/bug1 {"status":"duplicate","duplicateOf":"bug7"}`}},
		{[]string{"show", "counts"}, 1, "", "termag: counts is not a bug report: the orchestrator answered with no report; `termag bug list` lists them\n",
			[]string{"GET /bug-reports/counts"}},
		{[]string{"triage", "bug9", "--link", " https://github.com/example-org/termag/pull/3 ", "--note", " n "}, 0,
			"Triaged bug9: status duplicate of bug7, link https://github.com/example-org/termag/pull/3.\n", "",
			[]string{`PATCH /bug-reports/bug9 {"link":"https://github.com/example-org/termag/pull/3","note":" n "}`}},
		{[]string{"triage", "bug9", "--link", ""}, 0, "Triaged bug9: status duplicate of bug7.\n", "", []string{`PATCH /bug-reports/bug9 {"link":""}`}},
		{[]string{"triage", "bug1", "--status", "closed"}, 2, "", "termag: --status takes one of new, triaged, duplicate, fixed, wontfix\n", nil},
		{[]string{"triage", "bug1"}, 2, "", "termag: Nothing to change. Usage: termag bug triage <id> [--status <status>] [--duplicate-of <id>] [--link <github issue or PR url>] [--note <text>]\n", nil},
		{[]string{"triage", "bug1", "--status", "duplicate"}, 2, "", "termag: status duplicate needs duplicateOf: the report it duplicates\n", []string{`PATCH /bug-reports/bug1 {"status":"duplicate"}`}},
		{[]string{"triage", "bug1", "--duplicate-of", "bug/7"}, 2, "", "termag: duplicateOf is a bug report id\n", []string{`PATCH /bug-reports/bug1 {"duplicateOf":"bug/7"}`}},
		{[]string{"triage", "bug1", "--duplicate-of", strings.Repeat("x", 81)}, 2, "", "termag: duplicateOf is a bug report id\n", []string{`PATCH /bug-reports/bug1 {"duplicateOf":"` + strings.Repeat("x", 81) + `"}`}},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := &bugShowFake{}
			srv := httptest.NewServer(f)
			defer srv.Close()
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			if code := Run(append([]string{"bug"}, tc.argv...), c); code != tc.code {
				t.Errorf("exit %d, want %d (%s)", code, tc.code, errb.String())
			}
			if out.String() != tc.out {
				t.Errorf("stdout:\n%s\nwant\n%s", out.String(), tc.out)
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

// --json prints the detail as the orchestrator sent it: its key order, its extra fields.
func TestBugShowJSONKeepsTheAnswer(t *testing.T) {
	f := &bugShowFake{}
	srv := httptest.NewServer(f)
	defer srv.Close()
	c, out, errb := testCtx(t)
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	if code := Run([]string{"bug", "show", "bug2", "--json"}, c); code != 0 {
		t.Fatal(errb.String())
	}
	s := out.String()
	if !strings.HasPrefix(s, "{\n  \"report\": {\n    \"id\": \"bug2\",\n    \"title\": \"t2\",") || !strings.Contains(s, `"extra": 1.5`) ||
		strings.Index(s, `"reporter"`) > strings.Index(s, `"events"`) {
		t.Errorf("--json:\n%s", s)
	}
}

// On a box, show and triage send the box's own token, even with a `termag login` for the same orchestrator.
func TestBugShowAndTriageTakeTheBoxCredential(t *testing.T) {
	for _, argv := range [][]string{{"bug", "show", "bug1"}, {"bug", "triage", "bug1", "--note", "x"}} {
		f := &bugShowFake{}
		srv := httptest.NewServer(f)
		c, _, errb := testCtx(t)
		cfg := filepath.Join(c.Home, "agent.json")
		if err := os.WriteFile(cfg, []byte(`{"termag_url":"`+strings.Replace(srv.URL, "http", "ws", 1)+`/termag/ws/agent","token":"tmag_boxtoken"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		c.Env["TERMAG_AGENT_CONFIG"] = cfg
		c.Env["TERMAG_URL"] = srv.URL + "/termag"
		writeLogin(t, c, srv.URL+"/termag", time.Hour)
		if code := Run(argv, c); code != 0 {
			t.Fatal(errb.String())
		}
		if len(f.auths) != 1 || f.auths[0] != "Bearer tmag_boxtoken" {
			t.Errorf("%v: auth %q", argv, f.auths)
		}
		srv.Close()
	}
}

// GET /bug-reports/counts answers the totals with no report. Node's printDetail throws a TypeError
// reading the missing report (exit 1, nothing on stdout); Go exits 1 with a line of its own. The
// exit code and the empty stdout are the contract compared here; the message is not.
func TestBugShowCountsExitsAsNode(t *testing.T) {
	node, goOut := parityRun(t, func() http.Handler { return &bugShowFake{} }, "bug", "show", "counts")
	head := func(s string) string { return s[:strings.Index(s, "--\n")+3] }
	if head(node) != "exit 1\n--\n" || head(goOut) != "exit 1\n--\n" {
		t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
	}
	if !strings.Contains(node, "Cannot read properties of undefined") {
		t.Errorf("Node no longer throws on a missing report; match what it does now:\n%s", node)
	}
	if !strings.Contains(goOut, "counts is not a bug report") {
		t.Errorf("Go:\n%s", goOut)
	}
}
