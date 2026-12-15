package cli

import (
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

const commentThreads = `{"threads":[
 {"id":"t1","path":"plan.html","anchor":{"v":1,"id":"goals","quote":{"exact":"Survives restarts"}},"author":{"userId":"u1","name":"Sam Chen"},"body":"Is this v1?","createdAt":"2026-11-24T12:00:00.000Z","resolved":null,
  "replies":[{"id":"r1","author":{"userId":"u2","name":"Jo","box":"termag-18"},"body":"Yes.\nIn M1.","createdAt":"2026-11-24T12:01:00.000Z"}]},
 {"id":"t2","path":"plan.html","anchor":{"v":1,"id":"risks"},"author":{"userId":"u2","name":"Jo"},"body":"Cost cap?","createdAt":"2026-11-24T12:02:00.000Z","resolved":{"at":"2026-11-24T13:00:00.000Z","by":{"userId":"u1","name":"Sam Chen"}},"replies":[]}],
 "canComment":true,"canModerate":false}`

const commentPlan = `<!doctype html><html><head><title>x</title><script>var s = "<h2 id=fake>no</h2>";</script></head>
<body><main><h1 id="title">Long-lived agents</h1><section id="goals"><h2>Goals</h2><p>Survives restarts</p></section>
<div id="rollout"><table><tr id="m3"><td>M3</td><td>Agents page, budgets</td></tr></table></div>
<h2>Call the <code>API</code>: next steps</h2><p id="bad[31m">red</p><p id="x$(touch /tmp/p)'y">evil</p>
<form id="plan"><fieldset>Scope</fieldset><fieldset>Budget</fieldset></form><h3>- Phase 2</h3>
<h4>A heading that runs on well past the eighty characters the outline shows of it, to the very end</h4>
<p id="nl'
touch MARKER">newline id</p><h5>$(touch MARKER)</h5><h6>; touch MARKER</h6><b[31m id="esc">tagged</b></main></body></html>`

const commentThreadOne = `{"thread":{"id":"t9","path":"plan.html","anchor":{"v":1,"id":"m3"},"author":{"userId":"u1","name":"Sam"},"body":"x","createdAt":"","resolved":null,"replies":[]}}`

// commentFake: space "plans" with plan.html; the page itself at /s3/plan.html. Records each API request.
type commentFake struct {
	mu       sync.Mutex
	srv      *httptest.Server
	requests []string
}

func (f *commentFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	reply := func(status int, body string) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		w.Write([]byte(body))
	}
	if r.URL.Path == "/s3/plan.html" {
		w.Header().Set("Content-Type", "text/plain")
		w.Write([]byte(commentPlan))
		return
	}
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+r.URL.RequestURI()[len("/termag/api/cli/v1"):]+" "+string(body)))
	f.mu.Unlock()
	switch {
	case path == "/spaces/plans/comments" && r.Method == "GET":
		reply(200, commentThreads)
	case path == "/spaces/done/comments":
		reply(200, `{"threads":[{"id":"t2","path":"plan.html","anchor":{"v":1,"id":"risks"},"author":{"userId":"u2","name":"Jo"},"body":"Cost cap?","createdAt":"","resolved":{"at":"","by":{"userId":"u1","name":"Sam"}},"replies":[]}],"canComment":true,"canModerate":false}`)
	case path == "/spaces/off/comments":
		reply(404, `{"error":"Page comments are not on for you","code":"comments_disabled"}`)
	case path == "/spaces/plans/comments" && r.Method == "POST":
		reply(201, commentThreadOne)
	case path == "/spaces/plans/files/download":
		reply(200, `{"url":"`+f.srv.URL+`/s3/plan.html","size":10}`)
	case strings.HasPrefix(path, "/spaces/plans/comments/t1/"):
		reply(200, strings.Replace(commentThreadOne, `"t9"`, `"t1"`, 1))
	default:
		reply(404, `{"error":"No such comment","code":"comment_not_found"}`)
	}
}

func TestCommentCommands(t *testing.T) {
	cases := []struct {
		argv     []string
		stdin    string
		code     int
		out, err string
		requests []string
	}{
		{[]string{"comment", "list", "plans:plan.html"}, "", 0,
			"t1  open  on \"Survives restarts\"\n  Sam Chen: Is this v1?\n  ↳ r1 Jo (agent on termag-18): Yes.\n    In M1.\n\nt2  resolved by Sam Chen  on #risks\n  Jo: Cost cap?\n", "",
			[]string{"GET /spaces/plans/comments?path=plan.html"}},
		{[]string{"comment", "ls", "plans:plan.html", "--open"}, "", 0,
			"t1  open  on \"Survives restarts\"\n  Sam Chen: Is this v1?\n  ↳ r1 Jo (agent on termag-18): Yes.\n    In M1.\n", "",
			[]string{"GET /spaces/plans/comments?path=plan.html"}},
		{[]string{"comment", "list", "off:plan.html"}, "", 3, "", "termag: Page comments are not on for you\n", []string{"GET /spaces/off/comments?path=plan.html"}},
		{[]string{"comment", "list", "plan.html"}, "", 2, "", "termag: Name the page as space:path, e.g. plans:plan.html. Usage: termag comment list <space:path> [--open | --resolved] [--json]\n", nil},
		{[]string{"comment", "outline", "plans:plan.html"}, "", 0,
			": 'h1  Long-lived agents'\n--on='title'\n: 'section  Goals Survives restarts'\n--on='goals'\n: 'h2  Goals'\n--quote='Goals'\n: 'div  M3 Agents page, budgets'\n--on='rollout'\n: 'tr  M3 Agents page, budgets'\n--on='m3'\n: 'h2  Call the API: next steps'\n--quote='Call the API: next steps'\n: 'form  Scope Budget'\n--on='plan'\n: 'h3  - Phase 2'\n--quote='- Phase 2'\n: 'h4  A heading that runs on well past the eighty characters the outline shows of it,…'\n--quote='A heading that runs on well past the eighty characters the outline shows of it, to the very end'\n: 'h5  $(touch MARKER)'\n--quote='$(touch MARKER)'\n: 'h6  ; touch MARKER'\n--quote='; touch MARKER'\n: 'b[31m  tagged'\n--on='esc'\n: 'Pass an anchor line exactly as shown (it is quoted for the shell), and the text on stdin. --json gives the same as data.'\n", "",
			[]string{"GET /spaces/plans/comments?path=plan.html", `POST /spaces/plans/files/download {"path":"plan.html"}`}},
		{[]string{"comment", "outline", "off:plan.html"}, "", 3, "", "termag: Page comments are not on for you\n", []string{"GET /spaces/off/comments?path=plan.html"}},
		{[]string{"comment", "list", "space:plans:plan.html"}, "", 3, "", "termag: No such comment\n", []string{"GET /spaces/space/comments?path=plans%3Aplan.html"}},
		{[]string{"comment", "list", "done:plan.html", "--open"}, "", 0, "No open threads on done:plan.html (1 other thread; `termag comment list done:plan.html` shows them).\n", "", []string{"GET /spaces/done/comments?path=plan.html"}},
		{[]string{"comment", "add", "plans:plan.html", "x", "--quote", strings.Repeat("a", 501)}, "", 2, "", "termag: --quote is at most 500 characters: quote fewer words, enough to find the passage\n", nil},
		{[]string{"comment", "add", "plans:plan.html", "x", "--quote", strings.Repeat("\U0001F600", 251)}, "", 2, "", "termag: --quote is at most 500 characters: quote fewer words, enough to find the passage\n", nil},
		{[]string{"comment", "add", "plans:plan.html", "x", "--quote=- Phase 2"}, "", 0, "Commented: thread t9 on #m3 (1 comment) in plan.html.\n", "",
			[]string{`POST /spaces/plans/comments {"path":"plan.html","anchor":{"v":1,"quote":{"exact":"- Phase 2"}},"body":"x"}`}},
		{[]string{"comment", "add", "plans:plan.html", "x", "--quote", "  two   spaces kept  "}, "", 0, "Commented: thread t9 on #m3 (1 comment) in plan.html.\n", "",
			[]string{`POST /spaces/plans/comments {"path":"plan.html","anchor":{"v":1,"quote":{"exact":"two   spaces kept"}},"body":"x"}`}},
		{[]string{"comment", "add", "plans:plan.html", "M3 has no budget owner.", "--on", "m3"}, "", 0,
			"Commented: thread t9 on #m3 (1 comment) in plan.html.\n", "",
			[]string{`POST /spaces/plans/comments {"path":"plan.html","anchor":{"v":1,"id":"m3"},"body":"M3 has no budget owner."}`}},
		{[]string{"comment", "add", "plans:plan.html", "-", "--quote", "go deaf"}, "  From stdin.\n", 0,
			"Commented: thread t9 on #m3 (1 comment) in plan.html.\n", "",
			[]string{`POST /spaces/plans/comments {"path":"plan.html","anchor":{"v":1,"quote":{"exact":"go deaf"}},"body":"From stdin."}`}},
		{[]string{"comment", "add", "plans:plan.html", "where?"}, "", 2, "", "termag: Say where on the page: --on <id> (`termag comment outline` lists them) or --quote \"<its words>\"\n", nil},
		{[]string{"comment", "add", "plans:plan.html", " ", "--on", "m3"}, "", 2, "", "termag: The comment is empty\n", nil},
		{[]string{"comment", "reply", "plans", "t1", "Done."}, "", 0, "Replied: thread t1 on #m3 (1 comment) in plan.html.\n", "",
			[]string{`POST /spaces/plans/comments/t1/replies {"body":"Done."}`}},
		{[]string{"comment", "resolve", "plans", "t1"}, "", 0, "Resolved: thread t1 on #m3 (1 comment) in plan.html.\n", "", []string{"POST /spaces/plans/comments/t1/resolve {}"}},
		{[]string{"comment", "reopen", "plans", "t1"}, "", 0, "Reopened: thread t1 on #m3 (1 comment) in plan.html.\n", "", []string{"POST /spaces/plans/comments/t1/reopen {}"}},
		{[]string{"comment", "resolve", "plans", "nope"}, "", 3, "", "termag: No such comment\n", []string{"POST /spaces/plans/comments/nope/resolve {}"}},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := &commentFake{}
			srv := httptest.NewServer(f)
			f.srv = srv
			defer srv.Close()
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			if tc.stdin != "" {
				c.Stdin = strings.NewReader(tc.stdin)
			}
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

func TestCommentListJSONKeepsThePagePermissions(t *testing.T) {
	f := &commentFake{}
	srv := httptest.NewServer(f)
	f.srv = srv
	defer srv.Close()
	c, out, errb := testCtx(t)
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	if code := Run([]string{"comment", "list", "plans:plan.html", "--json"}, c); code != 0 {
		t.Fatalf("exit %d (%s)", code, errb.String())
	}
	for _, want := range []string{`"canComment": true`, `"canModerate": false`, `"threads": [`} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("--json lacks %s:\n%s", want, out.String())
		}
	}
}

// An anchor outline prints is one shell argument whatever the page's editor put in it (the security review on #2345).
func TestShellWordIsOneLiteralArgument(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("no bash")
	}
	marker := filepath.Join(t.TempDir(), "ran")
	for _, hostile := range []string{
		"x$(touch " + marker + ")y", "a`touch " + marker + "`b", "it's; touch " + marker, "q'\\'' ; touch " + marker + " #", "$HOME|&<>*",
	} {
		out, err := exec.Command(bash, "-c", "printf '%s\\0' --on "+shellWord(hostile)).Output()
		if err != nil {
			t.Fatalf("%q: %v", hostile, err)
		}
		if got := strings.Split(strings.TrimSuffix(string(out), "\x00"), "\x00"); len(got) != 2 || got[1] != hostile {
			t.Errorf("%q came through the shell as %q", hostile, got)
		}
	}
	if _, err := os.Stat(marker); err == nil {
		t.Error("a hostile anchor ran a command")
	}
}

// An outline quote is the page's own text, cut with no marker at 500 UTF-16 units (an emoji is two).
func TestCommentQuoteOfIsALiteralPrefix(t *testing.T) {
	if got := commentQuoteOf("short heading"); got != "short heading" {
		t.Errorf("got %q", got)
	}
	long := strings.Repeat("word ", 150)
	if got := commentQuoteOf(long); jsLen(got) > 500 || !strings.HasPrefix(long, got) || strings.HasSuffix(got, "…") {
		t.Errorf("not a literal prefix within 500 units: %d %q", jsLen(got), got[len(got)-10:])
	}
	emoji := strings.Repeat("\U0001F600", 300)
	if got := commentQuoteOf(emoji); jsLen(got) != 500 || !strings.HasPrefix(emoji, got) {
		t.Errorf("emoji cut at %d units", jsLen(got))
	}
}

// The whole outline, pasted into bash as it is, runs nothing a page put in it (the security reviews on #2345):
// page text is only ever on # lines, and each anchor line is one literal argument.
func TestOutlinePastedIntoBashRunsNothing(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("no bash")
	}
	f := &commentFake{}
	srv := httptest.NewServer(f)
	f.srv = srv
	defer srv.Close()
	c, out, errb := testCtx(t)
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	if code := Run([]string{"comment", "outline", "plans:plan.html"}, c); code != 0 {
		t.Fatalf("exit %d (%s)", code, errb.String())
	}
	// Every line, as a person or an agent might paste the lot, then a last line of ours: the shell must reach it, so
	// a shell that failed to start or refused the paste can't pass for one that ran it and ran nothing (Devin).
	paste := out.String() + "\ntouch DONE\n"
	pasted := func(name string, args ...string) {
		t.Helper()
		dir := t.TempDir()
		cmd := exec.Command(args[0], append(args[1:], paste)...)
		cmd.Dir = dir
		// A clean shell, as a person's or an agent's is: nothing inherited (SHELLOPTS=errexit, say) stops it at the
		// first anchor line, which is not a command (Devin).
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + dir}
		res, err := cmd.CombinedOutput()
		if _, serr := os.Stat(filepath.Join(dir, "DONE")); serr != nil {
			t.Fatalf("%s never reached the end of the outline (%v): %s", name, err, res)
		}
		if _, serr := os.Stat(filepath.Join(dir, "MARKER")); serr == nil {
			t.Fatalf("pasting the outline into %s ran a command from the page", name)
		}
	}
	pasted("bash", bash, "-c")
	// Interactive zsh with no INTERACTIVE_COMMENTS (the default) too, where # starts no comment (security review).
	if zsh, err := exec.LookPath("zsh"); err == nil {
		pasted("interactive zsh", zsh, "-f", "-i", "-c")
	}
	for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		if strings.HasPrefix(line, ": ") {
			continue
		}
		got, err := exec.Command(bash, "-c", "printf '%s\\0' "+line).Output()
		if err != nil {
			t.Fatalf("%q: %v", line, err)
		}
		if parts := strings.Split(strings.TrimSuffix(string(got), "\x00"), "\x00"); len(parts) != 1 {
			t.Errorf("anchor line %q is %d arguments", line, len(parts))
		}
	}
}
