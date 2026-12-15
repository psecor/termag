package cli

import (
	"bytes"
	"fmt"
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

const bugListReports = `{"reports":[
 {"id":"bug7","title":"space put   403s\nthrough the broker","status":"triaged","severity":"high","area":"spaces","createdAt":"2026-10-29T09:30:00.000Z","reporter":"a@b.c","box":"alpha","linkUrl":null,"duplicateOfId":null},
 {"id":"bug9","title":"put 403 again","status":"duplicate","severity":"medium","area":"spaces","createdAt":"2026-10-30T11:05:00.000Z","reporter":"c@d.e","box":null,"linkUrl":null,"duplicateOfId":"bug7"},
 {"id":"bug10","title":"` + "a very long title that goes on and on, well past the eighty characters the table keeps for it — ünïcödé 🎉 tail" + `","status":"duplicate","severity":"low","area":"cli","createdAt":"2026-10-31T00:00:00.000Z","reporter":"e@f.g","box":"","linkUrl":null,"duplicateOfId":null}]}`

// bugListFake answers /bug-reports with body (or an error for the "nope" search), recording each query and bearer.
type bugListFake struct {
	mu      sync.Mutex
	body    string
	queries []string
	auths   []string
	hits    int // requests that reached the bug-reports path, whatever answered them
	// requireBox: only the box token is answered, as the orchestrator does for the admin reads;
	// any other bearer gets its 403.
	requireBox bool
}

// listHits counts the requests that reached the bug-reports path (a usage post never counts):
// a signed-out run must make none, and a run whose bearer is refused must make one.
func (f *bugListFake) listHits() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.hits
}

const bugListBoxToken = "tmag_boxtokenforparity"

var bugListPortRE = regexp.MustCompile(`127\.0\.0\.1:\d+`)

func (f *bugListFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if strings.HasSuffix(r.URL.Path, "/usage") {
		w.WriteHeader(204)
		return
	}
	f.mu.Lock()
	f.queries = append(f.queries, r.URL.RawQuery)
	f.auths = append(f.auths, r.Header.Get("Authorization"))
	f.mu.Unlock()
	if r.URL.Path != "/termag/api/cli/v1/bug-reports" {
		w.WriteHeader(404)
		w.Write([]byte(`{"error":"Not found"}`))
		return
	}
	f.mu.Lock()
	f.hits++
	f.mu.Unlock()
	if f.requireBox {
		// As the orchestrator answers (routes/cliApi.ts cliBearer, then routes/cliAdminBox.ts): no bearer
		// or an unknown one is a 401 before anything else; the device login's access token is a known
		// credential, refused by the admin gate; only the box's own token reads.
		switch r.Header.Get("Authorization") {
		case "Bearer " + bugListBoxToken:
		case "Bearer access": // the parity runs' device login
			w.WriteHeader(403)
			w.Write([]byte(`{"error":"Admin commands for bug reports work with an admin's box credential only; on a laptop, open /admin/bugs","code":"box_credential_required"}`))
			return
		case "", "Bearer ":
			w.Header().Set("WWW-Authenticate", "Bearer")
			w.WriteHeader(401)
			w.Write([]byte(`{"error":"Missing bearer token; run ` + "`termag login`" + `","code":"auth_required"}`))
			return
		default:
			w.Header().Set("WWW-Authenticate", "Bearer")
			w.WriteHeader(401)
			w.Write([]byte(`{"error":"Unknown token; run ` + "`termag login`" + `","code":"auth_required"}`))
			return
		}
	}
	if r.URL.Query().Get("q") == "forbidden" {
		w.WriteHeader(403)
		w.Write([]byte(`{"error":"Only termag admins can read or triage bug reports","code":"forbidden"}`))
		return
	}
	w.Write([]byte(f.body))
}

func TestBugListMatchesNode(t *testing.T) {
	cases := []struct {
		body string
		argv []string
	}{
		{bugListReports, []string{"bug", "list"}},
		{bugListReports, []string{"bug", "list", "--json"}},
		{bugListReports, []string{"bug", "list", "--status", "open", "--area", "spaces,broker", "--severity", "high", "--q", " space put "}},
		{`{"reports":[]}`, []string{"bug", "list"}},
		{`{"reports":[]}`, []string{"bug", "list", "--json"}},
		{bugListReports, []string{"bug", "list", "--q", "forbidden"}},
		{bugListReports, []string{"bug", "list", "--q", "forbidden", "--json"}},
		{bugListReports, []string{"bug", "list", "--status", "closed"}},
		{bugListReports, []string{"bug", "list", "--area", "nope"}},
		{bugListReports, []string{"bug", "list", "--severity", "high,urgent", "--json"}},
		{bugListReports, []string{"bug", "list", "--limit", "0"}},
		{bugListReports, []string{"bug", "list", "--limit", "501"}},
		{bugListReports, []string{"bug", "list", "--limit", "1.5"}},
		{bugListReports, []string{"bug", "list", "--limit", "007"}},
		{bugListReports, []string{"bug", "list", "extra"}},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			t.Parallel()
			node, goOut := parityRun(t, func() http.Handler { return &bugListFake{body: tc.body} }, tc.argv...)
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if !strings.HasPrefix(node, "exit 0\n") && !strings.Contains(node, "termag: ") && !strings.Contains(node, `"error"`) {
				t.Errorf("Node printed no answer:\n%s", node)
			}
			if strings.Contains(node, "unreachable") || strings.Contains(node, "Cannot reach") {
				t.Errorf("the fake was not reached:\n%s", node)
			}
		})
	}
}

// bugListBoxParityRun is parityRun on a box: each CLI gets an agent config holding the box's own
// token for its fake orchestrator (TERMAG_AGENT_CONFIG, as termag-reconcile points it on a box), and
// the orchestrator comes from that config, with no TERMAG_URL. box: write that agent config (without
// it the orchestrator is TERMAG_URL); login: a device login for the same orchestrator too.
func bugListBoxParityRun(t *testing.T, newSrv func() *bugListFake, box, login bool, argv ...string) (node, goOut string, hits [2]int) {
	t.Helper()
	nodeArgv := fwdNodeCLI(t)
	goArgv := []string{fwdGoBinary(t)}
	var outs [2]string
	for i, base := range [][]string{nodeArgv, goArgv} {
		fake := newSrv()
		srv := httptest.NewServer(fake)
		host := srv.URL + "/termag"
		home := t.TempDir()
		xdg := filepath.Join(home, "xdg")
		agentCfg := filepath.Join(home, "agent.config.json")
		env := []string{"HOME=" + home, "XDG_CONFIG_HOME=" + xdg, "PATH=" + os.Getenv("PATH"), "TERMAG_TELEMETRY=0", "TERMAG_AGENT_CONFIG=" + agentCfg}
		if !box {
			env = append(env, "TERMAG_URL="+host)
		} else {
			cfg := `{"termag_url":"` + strings.Replace(srv.URL, "http://", "ws://", 1) + `/termag/ws/agent","token":"` + bugListBoxToken + `"}`
			if err := os.WriteFile(agentCfg, []byte(cfg), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if login {
			l := newStoredLogin("tmcli_devicetokendevicetoken", "access", isoString(time.Now().Add(time.Hour)), "laptop", "a@b.c", "ab", "2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z")
			if err := SaveLogin(CredentialsPath(map[string]string{"XDG_CONFIG_HOME": xdg}, home), host, l); err != nil {
				t.Fatal(err)
			}
		}
		cmd := exec.Command(base[0], append(append([]string{}, base[1:]...), argv...)...)
		cmd.Env = env
		var o, e bytes.Buffer
		cmd.Stdout, cmd.Stderr = &o, &e
		err := cmd.Run()
		srv.Close()
		hits[i] = fake.listHits()
		code := 0
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else if err != nil {
			t.Fatal(err)
		}
		outs[i] = fmt.Sprintf("exit %d\n%s--\n%s", code, o.String(), e.String())
	}
	return outs[0], outs[1], hits
}

// The same comparison on a box, where an orchestrator answers the admin reads only to the box's own
// credential: with the box token alone (the orchestrator from the agent config), with a device login
// beside it (the box token still goes), and with the device login alone (both CLIs get the refusal).
func TestBugListOnABoxMatchesNode(t *testing.T) {
	type creds struct {
		name       string
		box, login bool
	}
	for _, cr := range []creds{{"box", true, false}, {"box and login", true, true}, {"login only", false, true}, {"neither", false, false}} {
		for _, argv := range [][]string{
			{"bug", "list"},
			{"bug", "list", "--json"},
			{"bug", "list", "--status", "duplicate", "--area", "spaces", "--limit", "2"},
			{"bug", "list", "--q", "forbidden"},
			{"bug", "list", "--limit", "0"},
		} {
			t.Run(cr.name+" "+strings.Join(argv, " "), func(t *testing.T) {
				t.Parallel()
				node, goOut, hits := bugListBoxParityRun(t, func() *bugListFake { return &bugListFake{body: bugListReports, requireBox: true} },
					cr.box, cr.login, argv...)
				// Each CLI has its own fake, so its own port (the not-signed-in line names the orchestrator).
				node, goOut = bugListPortRE.ReplaceAllString(node, "127.0.0.1:PORT"), bugListPortRE.ReplaceAllString(goOut, "127.0.0.1:PORT")
				if node != goOut {
					t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
				}
				// The lines that reach the list: the box token lists (exit 0); the device login's bearer is
				// refused by the admin gate (exit 1), so it was sent; with neither, nothing is sent and both
				// say to sign in (exit 4).
				if last := argv[len(argv)-1]; last != "0" && last != "forbidden" {
					var want bool
					switch {
					case cr.box:
						want = strings.HasPrefix(node, "exit 0\n") && (strings.Contains(node, "bug7") || strings.Contains(node, "bug9"))
					case cr.login:
						want = strings.HasPrefix(node, "exit 1\n") && strings.Contains(node, "work with an admin's box credential only")
					default:
						want = strings.HasPrefix(node, "exit 4\n") && strings.Contains(node, "run `termag login`") && !strings.Contains(node, "Missing bearer")
					}
					if !want {
						t.Errorf("%s: unexpected answer:\n%s", cr.name, node)
					}
					// The requests behind those answers, and how many: the box token lists (one
					// read), the device login's bearer is sent and refused, and with neither
					// credential no request is made at all — and each CLI must make the same number,
					// or one is reading twice where the other reads once. The answer check alone
					// would pass if a CLI surfaced the fake's own auth_required instead of noticing
					// it isn't signed in, or fetched the list twice.
					if hits[0] != hits[1] {
						t.Errorf("%s: the CLIs made different numbers of requests: Node %d, Go %d", cr.name, hits[0], hits[1])
					}
					if cr.box || cr.login {
						if hits[0] == 0 {
							t.Errorf("%s: no request was made where one is due: hits %d, %d", cr.name, hits[0], hits[1])
						}
					} else if hits != [2]int{} {
						t.Errorf("%s: signed-out run made requests: hits %d, %d", cr.name, hits[0], hits[1])
					}
				}
			})
		}
	}
}

func TestBugListCommand(t *testing.T) {
	cases := []struct {
		argv     []string
		code     int
		out, err string
		query    string
	}{
		{[]string{"bug", "list"}, 0,
			"ID     STATUS       SEV     AREA    FILED                 REPORTER       TITLE\n" +
				"bug7   triaged      high    spaces  2026-10-29 09:30 UTC  a@b.c (alpha)  space put 403s through the broker\n" +
				"bug9   dup of bug7  medium  spaces  2026-10-30 11:05 UTC  c@d.e          put 403 again\n" +
				"bug10  duplicate    low     cli     2026-10-31 00:00 UTC  e@f.g          a very long title that goes on and on, well past the eighty characters the tabl…\n",
			"", "limit=50"},
		{[]string{"bug", "list", "--status", "open,new", "--area", "spaces, broker,", "--severity", "high", "--q", " space put "}, 0, "", "",
			"status=new%2Ctriaged&area=spaces%2Cbroker&severity=high&q=space+put&limit=50"},
		{[]string{"bug", "list", "--status", "", "--q", "  ", "--limit", "500"}, 0, "", "", "limit=500"},
		{[]string{"bug", "list", "--status", "closed"}, 2, "", "termag: --status takes new, triaged, duplicate, fixed, wontfix, open (comma-separated)\n", ""},
		{[]string{"bug", "list", "--limit", "0"}, 2, "", "termag: --limit is a whole number from 1 to 500\n", ""},
		{[]string{"bug", "list", "--q", "forbidden"}, 1, "", "termag: Only termag admins can read or triage bug reports\n", "q=forbidden&limit=50"},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := &bugListFake{body: bugListReports}
			srv := httptest.NewServer(f)
			defer srv.Close()
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			if code := Run(tc.argv, c); code != tc.code {
				t.Errorf("exit %d, want %d (%s)", code, tc.code, errb.String())
			}
			if tc.out != "" && out.String() != tc.out {
				t.Errorf("stdout:\n%s\nwant\n%s", out.String(), tc.out)
			}
			if errb.String() != tc.err {
				t.Errorf("stderr %q, want %q", errb.String(), tc.err)
			}
			if got := strings.Join(f.queries, "\n"); got != tc.query {
				t.Errorf("query %q, want %q", got, tc.query)
			}
		})
	}
}

// On a box, the box's own token goes, even with a `termag login` for the same orchestrator.
func TestBugListTakesTheBoxCredential(t *testing.T) {
	f := &bugListFake{body: `{"reports":[]}`}
	srv := httptest.NewServer(f)
	defer srv.Close()
	c, out, errb := testCtx(t)
	cfg := filepath.Join(c.Home, "agent.json")
	if err := os.WriteFile(cfg, []byte(`{"termag_url":"`+strings.Replace(srv.URL, "http", "ws", 1)+`/termag/ws/agent","token":"tmag_boxtoken"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	c.Env["TERMAG_AGENT_CONFIG"] = cfg
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	if code := Run([]string{"bug", "list"}, c); code != 0 {
		t.Fatal(errb.String())
	}
	if out.String() != "No bug reports match.\n" || len(f.auths) != 1 || f.auths[0] != "Bearer tmag_boxtoken" {
		t.Errorf("stdout %q, auth %q", out.String(), f.auths)
	}
}
