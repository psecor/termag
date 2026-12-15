package cli

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const doctorKeyLine = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop"

// fakeDoctorOrch is an orchestrator answering what doctor asks: /whoami, /credentials, /boxes and
// PUT /github (which connects GitHub).
type fakeDoctorOrch struct {
	mu          sync.Mutex
	whoStatus   int
	kind        string // the credential's kind: device (default) or box
	noCreds     bool   // /credentials is a 404 (an orchestrator from before doctor)
	credsStatus int    // /credentials fails with this status
	github      string // the connected label, "" for none
	noStore     bool   // github.available false
	claude      string // "off" (no gateway), "disabled" or "on" (default)
	keys        []string
	boxes       string
	requests    []string
}

func (f *fakeDoctorOrch) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	body, _ := io.ReadAll(r.Body)
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+path+" "+string(body)))
	reply := func(status int, v any) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}
	switch {
	case path == "/whoami":
		if f.whoStatus != 0 {
			reply(f.whoStatus, map[string]any{"error": "Token revoked"})
			return
		}
		kind := f.kind
		if kind == "" {
			kind = "device"
		}
		reply(200, map[string]any{"user": map[string]any{"email": "a@b.c", "unixUsername": "ab"},
			"credential": map[string]any{"kind": kind, "deviceName": "laptop", "expiresAt": "2099-01-02T03:04:05.000Z", "maxExpiresAt": "2099-02-01T00:00:00.000Z"}})
	case path == "/credentials":
		if f.noCreds {
			reply(404, map[string]any{"error": "Not found"})
			return
		}
		if f.credsStatus != 0 {
			reply(f.credsStatus, map[string]any{"error": "The credential store is down"})
			return
		}
		var connected any
		if f.github != "" {
			connected = map[string]any{"label": f.github, "updatedAt": "2026-11-01T10:00:00.000Z"}
		}
		gw := map[string]any{"available": true, "enabled": true}
		switch f.claude {
		case "off":
			gw["available"] = false
		case "disabled":
			gw["enabled"] = false
		}
		keys := []any{}
		for _, k := range f.keys {
			keys = append(keys, map[string]any{"fingerprint": k, "comment": "laptop"})
		}
		reply(200, map[string]any{"github": map[string]any{"available": !f.noStore, "connected": connected}, "claudeGateway": gw, "sshKeys": keys})
	case path == "/github" && r.Method == "PUT":
		f.github = "@octo"
		reply(200, map[string]any{"label": "@octo"})
	case path == "/boxes":
		boxes := f.boxes
		if boxes == "" {
			boxes = "[]"
		}
		w.WriteHeader(200)
		w.Write([]byte(`{"boxes":` + boxes + `}`))
	default:
		reply(404, map[string]any{"error": "Not found"})
	}
}

func doctorBox(name, state, user string) string {
	b, _ := json.Marshal(map[string]any{"id": "id-" + name, "name": name, "addressable": true, "kind": "ec2", "state": state, "agentConnected": state == "running",
		"error": nil, "ec2InstanceId": "i-0" + name, "region": "us-west-2", "hostUnixUser": user, "projects": []any{}})
	return string(b)
}

// writeTools puts executable sh scripts named after each key in a new directory and returns it.
func writeTools(t *testing.T, tools map[string]string) string {
	dir := t.TempDir()
	for name, body := range tools {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// The tools of a laptop where everything is in place: gh signed in as octo (SSO missing for
// example-team), the SSM plugin, an AWS CLI with a session.
var doctorGoodTools = map[string]string{
	"gh": `case "$*" in
"auth token") echo gho_abcdefghijklmnopqrstuvwxyz0123 ;;
"api user --jq .login") echo octo ;;
"api --include user/memberships/orgs/example-org") printf 'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n{}' ;;
"api --include user/memberships/orgs/example-team") printf 'HTTP/2.0 403 Forbidden\r\nX-GitHub-SSO: required; url=https://github.com/orgs/example-team/sso?authorization_request=abc;\r\n\r\n{}'; exit 1 ;;
*) exit 2 ;;
esac`,
	"session-manager-plugin": `echo 1.2.650.0`,
	"aws": `case "$*" in
"--version") echo "aws-cli/2.15.0 Python/3.11" ;;
"configure list-profiles") echo termag-boxes ;;
"sts get-caller-identity --profile termag-boxes --output json") echo '{"Arn":"arn:aws:sts::123456789012:assumed-role/TermagUser/a"}' ;;
*) echo "aws: unexpected $*" >&2; exit 2 ;;
esac`,
}

var doctorLocalhostRE = regexp.MustCompile(`http://127\.0\.0\.1:\d+`)

// Node and Go print and exit the same for doctor against the same orchestrator and tools. The
// home is empty (parityRun's), so the SSH key, AWS profile and SSH config checks take their
// "nothing there" lines; the in-process tests below cover the rest.
func TestDoctorMatchesNode(t *testing.T) {
	good := writeTools(t, doctorGoodTools)
	other := writeTools(t, map[string]string{
		"gh":  `case "$*" in "auth token") echo gho_abcdefghijklmnopqrstuvwxyz0123 ;; "api user --jq .login") echo someone ;; *) echo "gh: HTTP 502" >&2; exit 1 ;; esac`,
		"aws": `exit 0`,
	})
	none := t.TempDir()
	// Build the Go binary (and find the Node CLI) while go is still on PATH.
	fwdNodeCLI(t)
	fwdGoBinary(t)
	// Node itself stays reachable (fwdNodeCLI looks it up); its directory holds no gh or aws.
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("no node")
	}
	nodeDir := filepath.Dir(node)
	cases := []struct {
		name  string
		tools string
		orch  func() *fakeDoctorOrch
		argv  []string
	}{
		{"everything", good, func() *fakeDoctorOrch { return &fakeDoctorOrch{github: "@octo"} }, nil},
		{"everything json", good, func() *fakeDoctorOrch { return &fakeDoctorOrch{github: "@octo"} }, []string{"--json"}},
		{"gh signed in as someone else", other, func() *fakeDoctorOrch { return &fakeDoctorOrch{github: "@octo", claude: "disabled"} }, nil},
		{"not connected, gh token", good, func() *fakeDoctorOrch { return &fakeDoctorOrch{claude: "off"} }, []string{"--yes"}},
		{"no tools at all", none, func() *fakeDoctorOrch { return &fakeDoctorOrch{} }, nil},
		{"no tools json", none, func() *fakeDoctorOrch { return &fakeDoctorOrch{noStore: true} }, []string{"--json"}},
		{"old orchestrator", good, func() *fakeDoctorOrch { return &fakeDoctorOrch{noCreds: true} }, nil},
		{"credentials fail", good, func() *fakeDoctorOrch { return &fakeDoctorOrch{credsStatus: 500} }, nil},
		{"sign-in refused", good, func() *fakeDoctorOrch { return &fakeDoctorOrch{whoStatus: 401} }, nil},
		{"sign-in refused json", good, func() *fakeDoctorOrch { return &fakeDoctorOrch{whoStatus: 401} }, []string{"--json"}},
		{"orchestrator error", good, func() *fakeDoctorOrch { return &fakeDoctorOrch{whoStatus: 500} }, nil},
		{"box arg without --connect", good, func() *fakeDoctorOrch { return &fakeDoctorOrch{} }, []string{"mybox"}},
		{"connect, no box running", good, func() *fakeDoctorOrch { return &fakeDoctorOrch{github: "@octo"} }, []string{"--connect"}},
		{"connect, two running", good, func() *fakeDoctorOrch {
			return &fakeDoctorOrch{github: "@octo", boxes: "[" + doctorBox("a", "running", "") + "," + doctorBox("b", "unknown", "") + "]"}
		}, []string{"--connect"}},
		{"connect, no such box", good, func() *fakeDoctorOrch {
			return &fakeDoctorOrch{github: "@octo", boxes: "[" + doctorBox("a", "running", "") + "]"}
		}, []string{"--connect", "zed"}},
		{"connect, stopped box", good, func() *fakeDoctorOrch {
			return &fakeDoctorOrch{github: "@octo", boxes: "[" + doctorBox("a", "stopped", "") + "]"}
		}, []string{"--connect", "a", "--json"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("PATH", tc.tools+string(os.PathListSeparator)+nodeDir)
			node, goOut := parityRun(t, func() http.Handler { return tc.orch() }, append([]string{"doctor"}, tc.argv...)...)
			// Each CLI had its own orchestrator, so the host doctor names differs by its port.
			node, goOut = doctorLocalhostRE.ReplaceAllString(node, "HOST"), doctorLocalhostRE.ReplaceAllString(goOut, "HOST")
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
		})
	}
}

// fakeDoctorSys stands in for the programs doctor runs and the questions it asks.
type fakeDoctorSys struct {
	exec        map[string]doctorExecResult // "cmd args…" → result; absent is 127
	ran         []string
	interactive []string
	interCode   map[string]int
	answers     []string
	asked       []string
	onInter     func(cmd string, args []string)
}

func (f *fakeDoctorSys) install(t *testing.T) {
	prev := newDoctorSystem
	newDoctorSystem = func(*Ctx) doctorSystem {
		return doctorSystem{
			Exec: func(cmd string, args []string, _ time.Duration) doctorExecResult {
				key := strings.Join(append([]string{filepath.Base(cmd)}, args...), " ")
				f.ran = append(f.ran, key)
				if r, ok := f.exec[key]; ok {
					return r
				}
				return doctorExecResult{Code: 127}
			},
			ExecInteractive: func(cmd string, args []string) int {
				key := strings.Join(append([]string{cmd}, args...), " ")
				f.interactive = append(f.interactive, key)
				if f.onInter != nil {
					f.onInter(cmd, args)
				}
				return f.interCode[key]
			},
			Prompt: func(q string) (string, bool) {
				f.asked = append(f.asked, q)
				if len(f.answers) == 0 {
					return "", false
				}
				a := f.answers[0]
				f.answers = f.answers[1:]
				return a, true
			},
		}
	}
	t.Cleanup(func() { newDoctorSystem = prev })
}

func goodDoctorSys() *fakeDoctorSys {
	return &fakeDoctorSys{exec: map[string]doctorExecResult{
		"gh auth token":           {Stdout: "gho_abcdefghijklmnopqrstuvwxyz0123\n"},
		"gh api user --jq .login": {Stdout: "octo\n"},
		"gh api --include user/memberships/orgs/example-org":               {Stdout: "HTTP/2.0 200 OK\r\n\r\n{}"},
		"gh api --include user/memberships/orgs/example-team":              {Stdout: "HTTP/2.0 200 OK\r\n\r\n{}"},
		"session-manager-plugin --version":                                 {Stdout: "1.2.650.0\n"},
		"aws --version":                                                    {Stdout: "aws-cli/2.15.0 Python/3.11\n"},
		"aws sts get-caller-identity --profile termag-boxes --output json": {Stdout: `{"Arn":"arn:aws:sts::123456789012:assumed-role/TermagUser/a"}`},
	}}
}

const doctorAwsConfig = "[profile termag-boxes]\nsso_session = termag\nsso_account_id = 123456789012\nsso_role_name = TermagUser\n"

func doctorHome(t *testing.T, c *Ctx, files map[string]string) {
	for name, text := range files {
		p := filepath.Join(c.Home, name)
		_ = os.MkdirAll(filepath.Dir(p), 0o700)
		if err := os.WriteFile(p, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func doctorCtx(t *testing.T, f *fakeDoctorOrch) (*Ctx, *bytes.Buffer, *bytes.Buffer) {
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	c, out, errb := testCtx(t)
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	c.Env["TERMAG_AGENT_CONFIG"] = filepath.Join(c.Home, "none.json")
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	return c, out, errb
}

func doctorReportOf(t *testing.T, out string) doctorReport {
	var r doctorReport
	if err := json.Unmarshal([]byte(out), &r); err != nil {
		t.Fatalf("not a report: %v\n%s", err, out)
	}
	return r
}

// Everything in place: every check ok, in order, the human lines as Node prints them.
func TestDoctorAllGood(t *testing.T) {
	fp := sshKeyFingerprint(doctorKeyLine)
	f := &fakeDoctorOrch{github: "@octo", keys: []string{fp}}
	c, out, errb := doctorCtx(t, f)
	goodDoctorSys().install(t)
	doctorHome(t, c, map[string]string{".ssh/id_ed25519.pub": doctorKeyLine, ".aws/config": doctorAwsConfig,
		".ssh/config": "Include config.d/*\n", ".ssh/config.d/termag": "# >>> termag ssh-config >>>\nHost termag-*\n"})
	if code := Run([]string{"doctor"}, c); code != 0 {
		t.Fatalf("exit %d: %s\n%s", code, out.String(), errb.String())
	}
	host := c.Env["TERMAG_URL"]
	want := "Checking termag setup for " + host + "\n\n" +
		"ok    Login        a@b.c on " + host + ", device \"laptop\" (lapses " + FormatDate("2099-01-02T03:04:05.000Z") + " if unused)\n" +
		"ok    SSH key      ~/.ssh/id_ed25519.pub (" + fp + ") is registered\n" +
		"ok    GitHub       connected as @octo (stored " + FormatDate("2026-11-01T10:00:00.000Z") + ")\n" +
		"ok    GitHub SSO   the gh token is authorized for example-org and example-team\n" +
		"ok    AWS profile  [profile termag-boxes] in ~/.aws/config\n" +
		"ok    SSM plugin   session-manager-plugin 1.2.650.0\n" +
		"ok    AWS SSO      signed in as arn:aws:sts::123456789012:assumed-role/TermagUser/a\n" +
		"ok    SSH config   termag ssh-config entry in ~/.ssh/config.d/termag\n" +
		"ok    Claude       on: your boxes get Claude through termag, nothing to set up\n" +
		"ok    Connection   skipped: `termag doctor --connect` tests a real one\n" +
		"\nAll checks passed.\n"
	if out.String() != want {
		t.Errorf("got\n%s\nwant\n%s", out.String(), want)
	}
}

// One check at a time, through --json: status, detail, fix and skipped for each situation.
func TestDoctorChecks(t *testing.T) {
	fp := sshKeyFingerprint(doctorKeyLine)
	cases := []struct {
		name   string
		orch   *fakeDoctorOrch
		files  map[string]string
		sys    func(*fakeDoctorSys)
		id     string
		status string
		detail string
		fix    string
	}{
		{"key not registered", &fakeDoctorOrch{}, map[string]string{".ssh/id_rsa.pub": doctorKeyLine}, nil, "ssh-key", "fail",
			"~/.ssh/id_rsa.pub (" + fp + ") is not registered, so boxes won't accept it", "add ~/.ssh/id_rsa.pub in the web UI: HOST/settings (SSH keys) — copy its one line from the .pub file first"},
		{"a bad key line is no key", &fakeDoctorOrch{}, map[string]string{".ssh/id_ed25519.pub": "ssh-ed25519 not!base64"}, nil, "ssh-key", "fail",
			"no SSH key in ~/.ssh to register", "ssh-keygen -t ed25519, then add ~/.ssh/id_ed25519.pub in the web UI: HOST/settings (SSH keys) — copy its one line from the .pub file first"},
		{"github store off", &fakeDoctorOrch{noStore: true}, nil, nil, "github", "warn", "this orchestrator has no credential store, so boxes cannot use your GitHub login", ""},
		{"github other account", &fakeDoctorOrch{github: "@someone"}, nil, nil, "github", "warn",
			"termag holds @someone's token, but gh is signed in as @octo", "run `termag doctor` in a terminal to replace it with @octo's"},
		{"github gh not signed in", &fakeDoctorOrch{}, nil, func(s *fakeDoctorSys) { s.exec["gh auth token"] = doctorExecResult{Code: 1} }, "github", "fail",
			"not connected, and gh is not signed in", "gh auth login, then `termag doctor`"},
		{"github gh not installed", &fakeDoctorOrch{}, nil, func(s *fakeDoctorSys) { delete(s.exec, "gh auth token") }, "github", "fail",
			"not connected, and gh is not installed", "install gh (https://cli.github.com), run gh auth login, then `termag doctor`"},
		{"sso needed, with a url", &fakeDoctorOrch{}, nil, func(s *fakeDoctorSys) {
			s.exec["gh api --include user/memberships/orgs/example-org"] = doctorExecResult{Code: 1, Stdout: "HTTP/2.0 403 Forbidden\nx-github-sso: required; url=https://github.com/orgs/example-org/sso?x=1,\n\n{}"}
		}, "github-sso", "warn", "the gh token is not SSO-authorized for example-org: clones from example-org will fail", "authorize it at https://github.com/orgs/example-org/sso?x=1"},
		{"sso needed, no url", &fakeDoctorOrch{}, nil, func(s *fakeDoctorSys) {
			s.exec["gh api --include user/memberships/orgs/example-org"] = doctorExecResult{Code: 1, Stdout: "HTTP/2.0 403 Forbidden\nX-GitHub-SSO: partial-results; organizations=1\n\n{}"}
			s.exec["gh api --include user/memberships/orgs/example-team"] = doctorExecResult{Code: 1, Stdout: "HTTP/2.0 403 Forbidden\nX-GitHub-SSO: required\n\n{}"}
		}, "github-sso", "warn", "the gh token is not SSO-authorized for example-org and example-team: clones from example-org and example-team will fail",
			"gh auth refresh -h github.com, and authorize example-org and example-team when asked"},
		{"sso not a member, unreachable", &fakeDoctorOrch{}, nil, func(s *fakeDoctorSys) {
			s.exec["gh api --include user/memberships/orgs/example-org"] = doctorExecResult{Code: 1, Stdout: "HTTP/2.0 404 Not Found\n\n{}"}
			s.exec["gh api --include user/memberships/orgs/example-team"] = doctorExecResult{Code: 1, Stderr: "\nerror connecting to api.github.com\n"}
		}, "github-sso", "warn", "not a member of example-org; could not check example-team: error connecting to api.github.com", ""},
		{"sso skipped without gh", &fakeDoctorOrch{}, nil, func(s *fakeDoctorSys) { delete(s.exec, "gh auth token") }, "github-sso", "warn", "skipped: needs a gh login (see GitHub)", ""},
		{"aws profile other account", &fakeDoctorOrch{}, map[string]string{".aws/config": "[profile termag-boxes] ; mine\nsso_account_id = 1\n[default]\nregion=x\n"}, nil, "aws-profile", "warn",
			"[profile termag-boxes] signs in to account 1 as ?, not 123456789012 as TermagUser", "set sso_account_id = 123456789012 and sso_role_name = TermagUser in ~/.aws/config"},
		{"aws profile missing", &fakeDoctorOrch{}, nil, nil, "aws-profile", "fail", "no [profile termag-boxes] in ~/.aws/config", "run `termag doctor` in a terminal to add it"},
		{"plugin missing on linux", &fakeDoctorOrch{}, nil, func(s *fakeDoctorSys) { delete(s.exec, "session-manager-plugin --version") }, "session-manager-plugin", "fail",
			"session-manager-plugin is not installed", "install it: https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html"},
		{"aws missing", &fakeDoctorOrch{}, nil, func(s *fakeDoctorSys) { delete(s.exec, "aws --version") }, "aws-sso", "fail",
			"the AWS CLI is not installed", "install AWS CLI v2: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html"},
		{"aws sso expired", &fakeDoctorOrch{}, map[string]string{".aws/config": doctorAwsConfig}, func(s *fakeDoctorSys) {
			s.exec["aws sts get-caller-identity --profile termag-boxes --output json"] = doctorExecResult{Code: 255, Stderr: "\nError when retrieving token from sso: Token has expired\n"}
		}, "aws-sso", "fail", "no valid AWS SSO session for termag-boxes (Error when retrieving token from sso: Token has expired)", "aws sso login --profile termag-boxes"},
		{"aws sso no arn", &fakeDoctorOrch{}, map[string]string{".aws/config": doctorAwsConfig}, func(s *fakeDoctorSys) {
			s.exec["aws sts get-caller-identity --profile termag-boxes --output json"] = doctorExecResult{Stdout: "not json"}
		}, "aws-sso", "ok", "signed in with termag-boxes", ""},
		{"ssh config by hand", &fakeDoctorOrch{}, map[string]string{".ssh/config": "Host other\n\nHost !termag-x termag-box\n"}, nil, "ssh-config", "ok",
			"Host termag-* entry in ~/.ssh/config (written by hand, not by `termag ssh-config --install`)", ""},
		{"ssh config negated only", &fakeDoctorOrch{}, map[string]string{".ssh/config": "Host !termag-x # termag-*\n"}, nil, "ssh-config", "warn",
			"no Host termag-* entry in ~/.ssh/config: plain ssh, scp, rsync and Remote-SSH cannot reach boxes by name", "termag ssh-config --install"},
		{"claude disabled", &fakeDoctorOrch{claude: "disabled"}, nil, nil, "claude", "warn", "off: your boxes do not get Claude through termag", "turn it on in the web UI (Settings, Credentials)"},
		{"claude no gateway", &fakeDoctorOrch{claude: "off"}, nil, nil, "claude", "ok", "off: this orchestrator has no Claude gateway, so boxes use their own Claude login", ""},
		{"credentials down", &fakeDoctorOrch{credsStatus: 500}, nil, nil, "claude", "fail", "The credential store is down", ""},
		{"box credential", &fakeDoctorOrch{kind: "box"}, nil, nil, "aws-sso", "ok", "skipped: not needed on a box", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c, out, _ := doctorCtx(t, tc.orch)
			sys := goodDoctorSys()
			if tc.sys != nil {
				tc.sys(sys)
			}
			sys.install(t)
			doctorHome(t, c, tc.files)
			Run([]string{"doctor", "--json"}, c)
			r := doctorReportOf(t, out.String())
			for _, ch := range r.Checks {
				if ch.ID != tc.id {
					continue
				}
				fix := strings.ReplaceAll(tc.fix, "HOST", c.Env["TERMAG_URL"])
				if ch.Status != tc.status || ch.Detail != tc.detail || ch.Fix != fix {
					t.Errorf("%s: got %s %q fix %q\nwant %s %q fix %q", tc.id, ch.Status, ch.Detail, ch.Fix, tc.status, tc.detail, fix)
				}
				return
			}
			t.Errorf("no %s check", tc.id)
		})
	}
}

// At a terminal doctor offers each repair; a yes applies it and re-runs the check, --yes applies
// without asking, a no (or ended stdin) leaves it.
func TestDoctorRepairs(t *testing.T) {
	t.Run("decline the key, store the gh token, decline the aws profile", func(t *testing.T) {
		f := &fakeDoctorOrch{}
		c, out, _ := doctorCtx(t, f)
		c.Interactive = true
		sys := goodDoctorSys()
		sys.exec["aws sts get-caller-identity --profile termag-boxes --output json"] = doctorExecResult{Code: 255, Stderr: "Token has expired"}
		sys.interCode = map[string]int{"aws sso login --profile termag-boxes": 1}
		sys.answers = []string{"n", "", "n"} // the SSH key's generate, GitHub's store, the AWS profile
		sys.install(t)
		doctorHome(t, c, map[string]string{".ssh/config": "Host termag-*\n"})
		code := Run([]string{"doctor"}, c)
		if code != 1 {
			t.Errorf("exit %d", code)
		}
		wantAsked := []string{
			"  Store your `gh` login's token with termag? Boxes use it through termag; it never lands on a box. [Y/n] ",
			"  Add the termag-boxes profile (Termag account, TermagUser role) to ~/.aws/config? [Y/n] ",
		}
		if strings.Join(sys.asked[1:], "\n") != strings.Join(wantAsked, "\n") {
			t.Errorf("asked %q", sys.asked)
		}
		if !strings.Contains(strings.Join(f.requests, "\n"), `PUT /github {"token":"gho_abcdefghijklmnopqrstuvwxyz0123"}`) {
			t.Errorf("requests %q", f.requests)
		}
		s := out.String()
		for _, want := range []string{
			"fail  GitHub       not connected: boxes cannot clone private repositories\n",
			"ok    GitHub       connected as @octo (stored " + FormatDate("2026-11-01T10:00:00.000Z") + ") (fixed)\n",
			"fail  AWS profile  no [profile termag-boxes] in ~/.aws/config\n                   fix: run `termag doctor` in a terminal to add it\n",
			"fail  AWS SSO      needs the termag-boxes profile (see AWS profile)\n",
		} {
			if !strings.Contains(s, want) {
				t.Errorf("missing %q in\n%s", want, s)
			}
		}
	})
	t.Run("--yes applies without asking; a failed fix says so", func(t *testing.T) {
		f := &fakeDoctorOrch{github: "@octo"}
		c, out, _ := doctorCtx(t, f)
		c.Interactive = true
		sys := goodDoctorSys()
		sys.exec["aws sts get-caller-identity --profile termag-boxes --output json"] = doctorExecResult{Code: 255, Stderr: "Token has expired"}
		sys.interCode = map[string]int{"aws sso login --profile termag-boxes": 2, "ssh-keygen -t ed25519 -f " + filepath.Join(c.Home, ".ssh", "id_ed25519"): 127}
		sys.install(t)
		Run([]string{"doctor", "--yes"}, c)
		if len(sys.asked) != 0 {
			t.Errorf("asked %q", sys.asked)
		}
		s := out.String()
		for _, want := range []string{
			"fail  SSH key      no SSH key in ~/.ssh to register; fix failed: ssh-keygen is not installed\n",
			"ok    AWS profile  [profile termag-boxes] in ~/.aws/config (fixed)\n",
			"fail  AWS SSO      no valid AWS SSO session for termag-boxes (Token has expired); fix failed: aws sso login exited 2\n",
		} {
			if !strings.Contains(s, want) {
				t.Errorf("missing %q in\n%s", want, s)
			}
		}
		if b, _ := os.ReadFile(filepath.Join(c.Home, ".aws", "config")); !strings.Contains(string(b), "[profile termag-boxes]") {
			t.Errorf("aws config:\n%s", b)
		}
	})
	t.Run("not at a terminal nothing is offered", func(t *testing.T) {
		c, _, _ := doctorCtx(t, &fakeDoctorOrch{})
		sys := goodDoctorSys()
		sys.install(t)
		Run([]string{"doctor", "--yes"}, c)
		if len(sys.asked) != 0 || len(sys.interactive) != 0 {
			t.Errorf("asked %q ran %q", sys.asked, sys.interactive)
		}
		if _, err := os.Stat(filepath.Join(c.Home, ".aws", "config")); err == nil {
			t.Error("wrote ~/.aws/config")
		}
	})
}

// --connect runs one no-op ssh over the SSM path: the argv `termag ssh` would, and each way it fails.
func TestDoctorConnect(t *testing.T) {
	tools := writeTools(t, map[string]string{
		"aws":                    "case \"$*\" in \"configure list-profiles\") echo termag-boxes ;; *) exit 0 ;; esac",
		"session-manager-plugin": "exit 0",
		"ssh":                    "exit 0",
	})
	cases := []struct {
		name      string
		boxes     string
		argv      []string
		ssh       doctorExecResult
		status    string
		detail    string
		fix       string
		wantWhoAm bool
	}{
		{"the only running box", "[" + doctorBox("a", "running", "ubuntu") + "," + doctorBox("b", "stopped", "") + "]", nil, doctorExecResult{}, "ok",
			"a accepted the connection over SSM: ssh, scp and port forwards reach it", "", false},
		{"named, user from whoami", "[" + doctorBox("a", "running", "") + "," + doctorBox("b", "running", "") + "]", []string{"id-b"}, doctorExecResult{Code: 255, Stderr: "ab@i-0b: Permission denied (publickey).\n"}, "fail",
			"b refused the key ssh offered (Permission denied)", "the registered key and the key ssh offers differ: the SSH key line above says which one it found; add that one in Settings (SSH keys)", true},
		{"no answer", "[" + doctorBox("a", "running", "u") + "]", nil, doctorExecResult{Code: 1}, "fail",
			"a did not answer within 30 s", "the SSM session or the network is slow or blocked; try `termag ssh a -- true`", false},
		{"other exit", "[" + doctorBox("a", "running", "u") + "]", nil, doctorExecResult{Code: 255, Stderr: "\nkex_exchange_identification: closed\nmore"}, "fail",
			"ssh to a exited 255: kex_exchange_identification: closed", "run `termag ssh a -- true` to see it in full", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeDoctorOrch{github: "@octo", boxes: tc.boxes}
			c, out, _ := doctorCtx(t, f)
			c.Env["PATH"] = tools
			c.Env["TERMAG_TOOL_FALLBACK_DIRS"] = ""
			sys := goodDoctorSys()
			sys.exec["ssh"] = tc.ssh
			sys.install(t)
			var sshArgv string
			prevExec := newDoctorSystem
			newDoctorSystem = func(c *Ctx) doctorSystem {
				d := prevExec(c)
				inner := d.Exec
				d.Exec = func(cmd string, args []string, timeout time.Duration) doctorExecResult {
					if filepath.Base(cmd) == "ssh" {
						sshArgv = strings.Join(args, " ")
						if timeout != 30*time.Second {
							t.Errorf("ssh timeout %v", timeout)
						}
						return tc.ssh
					}
					return inner(cmd, args, timeout)
				}
				return d
			}
			Run(append([]string{"doctor", "--json", "--connect"}, tc.argv...), c)
			r := doctorReportOf(t, out.String())
			ch := r.Checks[len(r.Checks)-1]
			if ch.ID != "connection" || ch.Status != tc.status || ch.Detail != tc.detail || ch.Fix != tc.fix {
				t.Errorf("got %+v", ch)
			}
			box := "a"
			user := "ubuntu"
			if len(tc.argv) > 0 {
				box, user = "b", "ab"
			} else if tc.name != "the only running box" {
				user = "u"
			}
			want := "-o ProxyCommand=" + filepath.Join(tools, "aws") + " ssm start-session --target i-0" + box + " --document-name TermagSSH --parameters portNumber=%p --region us-west-2 --profile termag-boxes" +
				" -o HostKeyAlias=i-0" + box + " -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -o User=" + user + " -o BatchMode=yes termag-" + box + " true"
			if sshArgv != want {
				t.Errorf("ssh argv\n%s\nwant\n%s", sshArgv, want)
			}
			whoami := strings.Count(strings.Join(f.requests, "\n"), "GET /whoami")
			if (whoami == 2) != tc.wantWhoAm {
				t.Errorf("whoami asked %d times", whoami)
			}
		})
	}
	// preflight never writes a missing profile here: the AWS profile check's repair does that.
	t.Run("no profile, nothing written", func(t *testing.T) {
		f := &fakeDoctorOrch{boxes: "[" + doctorBox("a", "running", "u") + "]"}
		c, out, _ := doctorCtx(t, f)
		c.Env["PATH"] = writeTools(t, map[string]string{"aws": "case \"$*\" in \"configure list-profiles\") echo default ;; *) exit 0 ;; esac", "session-manager-plugin": "exit 0"})
		c.Env["TERMAG_TOOL_FALLBACK_DIRS"] = ""
		goodDoctorSys().install(t)
		Run([]string{"doctor", "--json", "--connect"}, c)
		r := doctorReportOf(t, out.String())
		ch := r.Checks[len(r.Checks)-1]
		if ch.Detail != "cannot reach a box over SSM yet" || !strings.HasPrefix(ch.Fix, "No `termag-boxes` profile in ~/.aws/config") {
			t.Errorf("got %+v", ch)
		}
		if _, err := os.Stat(filepath.Join(c.Home, ".aws", "config")); err == nil {
			t.Error("wrote ~/.aws/config")
		}
	})
}

// --connect with an ssh that never answers, run for real through doctorExecFile: at the timeout
// (cut to 300 ms here; the line says it in whole seconds) both pipes are closed and the ssh gets
// SIGTERM, as execFile's kill() does, and doctor reports it as not answering, as Node's exit-1
// branch does. A descendant that keeps the pipes open doesn't hold the result up either. The
// signal goes to the ssh alone, as Node's does, so the fixture's own sleep is killed by the test.
func TestDoctorConnectStalledSSHIsKilled(t *testing.T) {
	for _, tc := range []struct{ name, ssh string }{
		{"sleeps", `echo $$ >"$TERMAG_TEST_PIDS"; exec sleep 30`},
		{"sleeps in a child that keeps the pipes", `sleep 30 & echo $! >"$TERMAG_TEST_PIDS"; wait; echo late`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pids := filepath.Join(t.TempDir(), "pids")
			t.Setenv("TERMAG_TEST_PIDS", pids)
			t.Cleanup(func() {
				if b, err := os.ReadFile(pids); err == nil {
					if pid, err := strconv.Atoi(strings.TrimSpace(string(b))); err == nil {
						_ = syscall.Kill(pid, syscall.SIGKILL)
					}
				}
			})
			tools := writeTools(t, map[string]string{
				"aws":                    "case \"$*\" in \"configure list-profiles\") echo termag-boxes ;; *) exit 0 ;; esac",
				"session-manager-plugin": "exit 0",
				"ssh":                    tc.ssh,
			})
			f := &fakeDoctorOrch{github: "@octo", boxes: "[" + doctorBox("a", "running", "u") + "]"}
			c, out, _ := doctorCtx(t, f)
			c.Env["PATH"] = tools
			c.Env["TERMAG_TOOL_FALLBACK_DIRS"] = ""
			goodDoctorSys().install(t)
			prevExec, prevTimeout := newDoctorSystem, doctorConnectTimeout
			doctorConnectTimeout = 300 * time.Millisecond
			t.Cleanup(func() { newDoctorSystem, doctorConnectTimeout = prevExec, prevTimeout })
			var got doctorExecResult
			newDoctorSystem = func(c *Ctx) doctorSystem {
				d := prevExec(c)
				inner := d.Exec
				d.Exec = func(cmd string, args []string, timeout time.Duration) doctorExecResult {
					if filepath.Base(cmd) == "ssh" {
						got = doctorExecFile(cmd, args, timeout)
						return got
					}
					return inner(cmd, args, timeout)
				}
				return d
			}
			started := time.Now()
			Run([]string{"doctor", "--json", "--connect"}, c)
			if took := time.Since(started); took > 1500*time.Millisecond {
				t.Errorf("the stalled ssh held doctor up for %v", took)
			}
			if got.Code != 1 || got.Stdout != "" || got.Stderr != "" {
				t.Errorf("doctorExecFile gave %+v, want exit 1 and no output, as Node's killed execFile", got)
			}
			r := doctorReportOf(t, out.String())
			ch := r.Checks[len(r.Checks)-1]
			if ch.ID != "connection" || ch.Status != "fail" || ch.Detail != "a did not answer within 0 s" ||
				ch.Fix != "the SSM session or the network is slow or blocked; try `termag ssh a -- true`" {
				t.Errorf("got %+v", ch)
			}
		})
	}
}

// doctorExecFile caps each stream at system.ts's maxBuffer (4 MiB), as Node's execFile does: past
// it the child is killed at once (it doesn't run out its sleep), the first 4 MiB are kept, and the
// result is exit 1 (ERR_CHILD_PROCESS_STDIO_MAXBUFFER), whatever the child would have exited with.
// The expectations are what Node 24's execFile gives for the same scripts.
func TestDoctorExecFileCapsEachStream(t *testing.T) {
	const max = 4 * 1024 * 1024
	cases := []struct {
		name, script    string
		code, out, errb int
		killed          bool
	}{
		{"stdout past the cap", `head -c 5000000 /dev/zero | tr '\0' a; exec sleep 30`, 1, max, 0, true},
		{"stderr past the cap", `head -c 5000000 /dev/zero | tr '\0' a >&2; exec sleep 30`, 1, 0, max, true},
		{"exactly the cap", `head -c 4194304 /dev/zero | tr '\0' a; exit 3`, 3, max, 0, false},
		{"one byte past, then exit 0", `head -c 4194305 /dev/zero | tr '\0' a`, 1, max, 0, true},
		{"both under", `echo out; echo err >&2`, 0, 4, 4, false},
		// The pipes are closed at the cap: what the child writes after it (to either) is not kept.
		{"written after the cap", `head -c 5000000 /dev/zero | tr '\0' a; echo after >&2; exec sleep 30`, 1, max, 0, true},
		{"a descendant keeps the pipes", `head -c 5000000 /dev/zero | tr '\0' a; (sleep 3 &) ; exec sleep 30`, 1, max, 0, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			started := time.Now()
			r := doctorExecFile("sh", []string{"-c", tc.script}, 20*time.Second)
			if r.Code != tc.code || len(r.Stdout) != tc.out || len(r.Stderr) != tc.errb {
				t.Errorf("exit %d, %d bytes out, %d err; want %d, %d, %d", r.Code, len(r.Stdout), len(r.Stderr), tc.code, tc.out, tc.errb)
			}
			if tc.killed && time.Since(started) > 5*time.Second {
				t.Errorf("the child was not killed at the cap: it ran %v", time.Since(started))
			}
		})
	}
}

// login runs doctor in Go after signing in: on a box (its own credentials) the report goes in
// login's --json, and without --json doctor prints after login's lines.
func TestLoginRunsDoctor(t *testing.T) {
	f := &fakeDoctorOrch{kind: "box"}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	for _, asJSON := range []bool{true, false} {
		c, out, errb := testCtx(t)
		cfg := filepath.Join(c.Home, "agent.config.json")
		_ = os.WriteFile(cfg, []byte(`{"termag_url":"`+strings.Replace(srv.URL, "http://", "ws://", 1)+`/termag/ws/agent","token":"tmag_boxtokenboxtoken"}`), 0o600)
		c.Env["TERMAG_AGENT_CONFIG"] = cfg
		goodDoctorSys().install(t)
		argv := []string{"login"}
		if asJSON {
			argv = append(argv, "--json")
		}
		if code := Run(argv, c); code != 0 {
			t.Fatalf("exit %d: %s", code, errb.String())
		}
		host := srv.URL + "/termag"
		if asJSON {
			var got struct {
				Host   string        `json:"host"`
				Doctor *doctorReport `json:"doctor"`
			}
			if err := json.Unmarshal(out.Bytes(), &got); err != nil || got.Doctor == nil {
				t.Fatalf("login --json: %v\n%s", err, out.String())
			}
			if got.Host != host || !got.Doctor.OK || len(got.Doctor.Checks) != 10 || got.Doctor.Checks[1].Detail != "skipped: not needed on a box" {
				t.Errorf("doctor in login: %+v", got.Doctor)
			}
		} else {
			want := "On this box termag uses the box's own credentials: signed in to " + host + " as a@b.c.\n\nChecking termag setup for " + host + "\n\nok    Login        a@b.c on " + host + ", through this box's own credentials\n"
			if !strings.HasPrefix(out.String(), want) || !strings.HasSuffix(out.String(), "\nAll checks passed.\n") {
				t.Errorf("login:\n%s", out.String())
			}
		}
	}
}

// As doctorProbes.ts computes them (and `ssh-keygen -l` prints the first).
func TestSSHKeyFingerprint(t *testing.T) {
	cases := []struct{ line, want string }{
		{doctorKeyLine, "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU"},
		{"ssh-ed25519\tAAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl", "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU"},
		// One character short: Buffer.from drops the partial byte rather than refusing.
		{"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJ", "SHA256:0zwXjafFjU+nE/Gc8gr8WD8PfeTs1VZwDIcxyD5GC7M"},
		{"ssh-ed25519", ""},
		{"ssh-ed25519 AAA!", ""},
		{"ssh-ed25519 AAA", ""},   // two bytes: too short to be a key blob
		{"ssh-ed25519 AAAAB", ""}, // three
	}
	for _, tc := range cases {
		if got := sshKeyFingerprint(tc.line); got != tc.want {
			t.Errorf("%q: %q, want %q", tc.line, got, tc.want)
		}
	}
}

// ttyLikeReader ends once, then has more to read, as a terminal does after a Ctrl-D.
type ttyLikeReader struct{ reads []string }

func (r *ttyLikeReader) Read(p []byte) (int, error) {
	if len(r.reads) == 0 {
		return 0, io.EOF
	}
	next := r.reads[0]
	r.reads = r.reads[1:]
	if next == "" {
		return 0, io.EOF
	}
	return copy(p, next), nil
}

func TestDoctorPromptStaysEndedAfterStdinEnds(t *testing.T) {
	in := &ttyLikeReader{reads: []string{"", "y\n"}}
	var out bytes.Buffer
	prompt := doctorPrompter(in, &out)
	if a, ok := prompt("first? "); ok || a != "" {
		t.Fatalf("first prompt after the end: %q, %v; want \"\", false", a, ok)
	}
	if a, ok := prompt("second? "); ok || a != "" {
		t.Fatalf("second prompt read past the end: %q, %v; want \"\", false", a, ok)
	}
	if got := out.String(); got != "first? second? " {
		t.Fatalf("asked %q, want both questions written", got)
	}
}

// A last line without a newline is still an answer, and the input stays ended after it even when
// the terminal has more to give.
func TestDoctorPromptAnswersALastLineWithoutANewline(t *testing.T) {
	prompt := doctorPrompter(&ttyLikeReader{reads: []string{"yes\nno", "", "y\n"}}, io.Discard)
	for _, want := range []string{"yes", "no"} {
		if a, ok := prompt("q? "); !ok || a != want {
			t.Fatalf("got %q, %v; want %q, true", a, ok, want)
		}
	}
	if a, ok := prompt("q? "); ok || a != "" {
		t.Fatalf("after the last line the prompt read past the end: %q, %v; want \"\", false", a, ok)
	}
}
