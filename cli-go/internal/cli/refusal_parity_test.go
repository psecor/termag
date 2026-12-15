package cli

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// TestJSONErrorRefusalMatchesNode: a --json error carries the body's refusal as Node's main.ts
// writes it, `{"error":{"code","message","refusal"}}`, refusal last, only when the orchestrator's
// error body has a string refusal ("" included), and never in the human line. Node, then Go, run
// `box list` against an orchestrator answering /boxes with each body; stderr and the exit code
// must be byte for byte the same.
func TestJSONErrorRefusalMatchesNode(t *testing.T) {
	node := fwdNodeCLI(t)
	goBin := []string{fwdGoBinary(t)}
	cases := []struct {
		name   string
		status int
		body   string
		want   string // Go's stderr under --json, pinned as well as compared
	}{
		{"named refusal", 409, `{"error":"The box said no","code":"conflict","refusal":"launcher_missing"}`,
			`{"error":{"code":"conflict","message":"The box said no","refusal":"launcher_missing"}}`},
		{"refusal first in the body, last in the output", 403, `{"refusal":"policy","code":"forbidden","error":"Not yours"}`,
			`{"error":{"code":"forbidden","message":"Not yours","refusal":"policy"}}`},
		{"not found keeps its code", 404, `{"error":"No such box","code":"not_found","refusal":"gone"}`,
			`{"error":{"code":"not_found","message":"No such box","refusal":"gone"}}`},
		{"an empty string is still a string", 409, `{"error":"x","refusal":""}`,
			`{"error":{"code":"conflict","message":"x","refusal":""}}`},
		{"escaped as JSON.stringify does", 409, `{"error":"x","refusal":"a \"b\" <c> é    \\ /"}`,
			"{\"error\":{\"code\":\"conflict\",\"message\":\"x\",\"refusal\":\"a \\\"b\\\" <c> é    \\\\ /\"}}"},
		{"a number is not a refusal", 409, `{"error":"x","refusal":7}`, `{"error":{"code":"conflict","message":"x"}}`},
		{"null is not a refusal", 409, `{"error":"x","refusal":null}`, `{"error":{"code":"conflict","message":"x"}}`},
		{"an object is not a refusal", 409, `{"error":"x","refusal":{"name":"r"}}`, `{"error":{"code":"conflict","message":"x"}}`},
		{"no refusal", 500, `{"error":"Boom"}`, `{"error":{"code":"failed","message":"Boom"}}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Path == "/termag/api/cli/v1/usage" {
					w.WriteHeader(204)
					return
				}
				w.WriteHeader(tc.status)
				w.Write([]byte(tc.body))
			}))
			t.Cleanup(srv.Close)
			host := srv.URL + "/termag"
			for _, json := range []bool{true, false} {
				var outs [2]string
				for i, argv := range [][]string{node, goBin} {
					home := t.TempDir()
					xdg := filepath.Join(home, "xdg")
					l := newStoredLogin("tmcli_devicetokendevicetoken", "access", isoString(time.Now().Add(time.Hour)), "laptop", "a@b.c", "ab", "2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z")
					if err := SaveLogin(CredentialsPath(map[string]string{"XDG_CONFIG_HOME": xdg}, home), host, l); err != nil {
						t.Fatal(err)
					}
					args := append(append([]string{}, argv[1:]...), "box", "list")
					if json {
						args = append(args, "--json")
					}
					cmd := exec.Command(argv[0], args...)
					cmd.Env = []string{"HOME=" + home, "XDG_CONFIG_HOME=" + xdg, "PATH=" + os.Getenv("PATH"), "TERMAG_URL=" + host,
						"TERMAG_TELEMETRY=0", "TERMAG_AGENT_CONFIG=" + filepath.Join(home, "none.json")}
					var o, e bytes.Buffer
					cmd.Stdout, cmd.Stderr = &o, &e
					err := cmd.Run()
					code := 0
					if ee, ok := err.(*exec.ExitError); ok {
						code = ee.ExitCode()
					}
					outs[i] = fmt.Sprintf("exit %d\n%s--\n%s", code, o.String(), e.String())
					if i == 1 && json && e.String() != tc.want+"\n" {
						t.Errorf("go --json stderr %q, want %q", e.String(), tc.want+"\n")
					}
				}
				if outs[0] != outs[1] {
					t.Errorf("json=%v: Node and Go differ:\n--- node\n%s\n--- go\n%s", json, outs[0], outs[1])
				}
			}
		})
	}
}
