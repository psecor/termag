package cli

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// sshcReqFake answers ssh-config's requests, logging each, and holds /boxes and /projects until
// both are in flight (at most 2 s): a client that sends them one after the other is caught by the
// log, not by a clock.
type sshcReqFake struct {
	mu          sync.Mutex
	log         []string
	inFlight    int
	maxInFlight int
	both        chan struct{}
	projectsErr bool
}

func (f *sshcReqFake) serve(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	f.mu.Lock()
	f.log = append(f.log, r.Method+" "+path)
	list := path == "/boxes" || path == "/projects"
	if list {
		f.inFlight++
		if f.inFlight > f.maxInFlight {
			f.maxInFlight = f.inFlight
		}
		if f.inFlight == 2 {
			close(f.both)
		}
	}
	f.mu.Unlock()
	if list {
		select {
		case <-f.both:
		case <-time.After(2 * time.Second):
		}
		defer func() { f.mu.Lock(); f.inFlight--; f.mu.Unlock() }()
	}
	w.Header().Set("Content-Type", "application/json")
	switch path {
	case "/boxes":
		fmt.Fprint(w, `{"boxes":[{"id":"b1","name":"dev","addressable":true,"kind":"ec2","state":"running","agentConnected":true,"error":null,"ec2InstanceId":"i-0dev","region":null,"hostUnixUser":"termag","projects":[]}]}`)
	case "/projects":
		if f.projectsErr {
			w.WriteHeader(500)
			fmt.Fprint(w, `{"error":"projects are down"}`)
			return
		}
		fmt.Fprint(w, `{"projects":[{"id":"p1","name":"web","ref":"dev/web","box":{"id":"b1","name":"dev"},"sessions":{"agent":"ab-web-agent","ctrl":"ab-web-ctrl"}}]}`)
	case "/whoami":
		fmt.Fprint(w, `{"user":{"email":"a@b.c","unixUsername":"ab","displayName":"A"},"credential":{"kind":"device"}}`)
	default:
		w.WriteHeader(404)
		fmt.Fprint(w, `{"error":"no route"}`)
	}
}

// sshcRunWithLogin runs `termag ssh-config` signed in with a stored login, its unixUsername as
// given (`null`: the field present but null, so the CLI asks /whoami).
func sshcRunWithLogin(t *testing.T, f *sshcReqFake, unixUsername string) (int, string, string) {
	t.Helper()
	f.both = make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(srv.Close)
	home := t.TempDir()
	host := srv.URL + "/termag"
	creds := filepath.Join(home, ".config", "termag", "credentials.json")
	os.MkdirAll(filepath.Dir(creds), 0o700)
	login := fmt.Sprintf(`{"hosts":{%q:{"token":"tmcli_devicetokendevicetoken","accessToken":"access","accessTokenExpiresAt":"2099-01-01T00:00:00.000Z","deviceName":"mac","email":"a@b.c","unixUsername":%s,"expiresAt":"2099-01-01T00:00:00.000Z","maxExpiresAt":"2099-01-01T00:00:00.000Z"}}}`, host, unixUsername)
	if err := os.WriteFile(creds, []byte(login), 0o600); err != nil {
		t.Fatal(err)
	}
	var out, errb bytes.Buffer
	c := &Ctx{
		Env:  map[string]string{"HOME": home, "TERMAG_URL": host, "TERMAG_TELEMETRY": "0", "TERMAG_AGENT_CONFIG": filepath.Join(home, "none.json"), "PATH": ""},
		Home: home, Hostname: "mac.local", Out: LineWriter(&out), Err: LineWriter(&errb), HTTP: newHTTPClient(nil),
		ReadFile: func(p string) ([]byte, bool) { b, err := os.ReadFile(p); return b, err == nil },
		Stdin:    strings.NewReader(""), Now: time.Now, Sleep: func(time.Duration) {},
	}
	code := Run([]string{"ssh-config"}, c)
	return code, out.String(), errb.String()
}

// TestSshConfigAsksBoxesAndProjectsAtOnce: ssh-config makes Node's requests, no more, and sends
// /boxes and /projects together, as commands.ts's Promise.all does. One after the other cost a
// laptop one more round trip, ~10 % of the command (the Mac test of 2026-11-16, finding F2).
func TestSshConfigAsksBoxesAndProjectsAtOnce(t *testing.T) {
	t.Run("a stored unixUsername: two requests, together", func(t *testing.T) {
		f := &sshcReqFake{}
		code, out, errs := sshcRunWithLogin(t, f, `"ab"`)
		if code != 0 || !strings.Contains(out, "Host termag-dev\n  User termag\n") {
			t.Fatalf("exit %d, stdout %q, stderr %q", code, out, errs)
		}
		got := strings.Join(f.log, ", ")
		if len(f.log) != 2 || !strings.Contains(got, "GET /boxes") || !strings.Contains(got, "GET /projects") {
			t.Errorf("requests: %s, want GET /boxes and GET /projects only", got)
		}
		if f.maxInFlight != 2 {
			t.Errorf("at most %d of /boxes and /projects in flight at once, want 2 (sent together)", f.maxInFlight)
		}
	})
	t.Run("no stored unixUsername: /whoami first, then the two together", func(t *testing.T) {
		f := &sshcReqFake{}
		code, out, errs := sshcRunWithLogin(t, f, `null`)
		if code != 0 || !strings.Contains(out, "  User ab\n") {
			t.Fatalf("exit %d, stdout %q, stderr %q", code, out, errs)
		}
		if len(f.log) != 3 || f.log[0] != "GET /whoami" {
			t.Errorf("requests: %s, want GET /whoami, then GET /boxes and GET /projects", strings.Join(f.log, ", "))
		}
		if f.maxInFlight != 2 {
			t.Errorf("at most %d of /boxes and /projects in flight at once, want 2", f.maxInFlight)
		}
	})
	t.Run("/projects fails: its error, as before", func(t *testing.T) {
		f := &sshcReqFake{projectsErr: true}
		code, out, errs := sshcRunWithLogin(t, f, `"ab"`)
		if code == 0 || out != "" || !strings.Contains(errs, "projects are down") {
			t.Errorf("exit %d, stdout %q, stderr %q; want a failure naming the /projects error", code, out, errs)
		}
	})
}
