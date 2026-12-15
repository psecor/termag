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

// Shared by the ports' differential tests; keep this file identical across branches.

// parityRun runs one command line in the Node CLI and in the Go binary, each against its own fresh
// orchestrator from newSrv and its own signed-in home, and returns what each printed and its exit
// code, as "exit N\n<stdout>--\n<stderr>". Skips without a built Node CLI (fwdNodeCLI).
func parityRun(t *testing.T, newSrv func() http.Handler, argv ...string) (node, goOut string) {
	t.Helper()
	nodeArgv := fwdNodeCLI(t)
	goArgv := []string{fwdGoBinary(t)}
	var outs [2]string
	for i, base := range [][]string{nodeArgv, goArgv} {
		srv := httptest.NewServer(newSrv())
		host := srv.URL + "/termag"
		home := t.TempDir()
		xdg := filepath.Join(home, "xdg")
		l := newStoredLogin("tmcli_devicetokendevicetoken", "access", isoString(time.Now().Add(time.Hour)), "laptop", "a@b.c", "ab", "2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z")
		if err := SaveLogin(CredentialsPath(map[string]string{"XDG_CONFIG_HOME": xdg}, home), host, l); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(base[0], append(append([]string{}, base[1:]...), argv...)...)
		cmd.Env = []string{"HOME=" + home, "XDG_CONFIG_HOME=" + xdg, "PATH=" + os.Getenv("PATH"), "TERMAG_URL=" + host,
			"TERMAG_TELEMETRY=0", "TERMAG_AGENT_CONFIG=" + filepath.Join(home, "none.json")}
		var o, e bytes.Buffer
		cmd.Stdout, cmd.Stderr = &o, &e
		err := cmd.Run()
		srv.Close()
		code := 0
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else if err != nil {
			t.Fatal(err)
		}
		outs[i] = fmt.Sprintf("exit %d\n%s--\n%s", code, o.String(), e.String())
	}
	return outs[0], outs[1]
}
