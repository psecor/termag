package cli

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// processServer is a fake orchestrator for `termag process`: status answers `enabled`, and each
// other route answers what the test set for "METHOD path".
func processServer(t *testing.T, enabled bool, answers map[string]struct {
	status int
	body   string
}, seen *[]string) (*Ctx, *bytes.Buffer, *bytes.Buffer, string) {
	c, stdout, stderr := testCtx(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
		if path == "/agent-processes/status" {
			_ = json.NewEncoder(w).Encode(map[string]bool{"enabled": enabled})
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		b, _ := json.Marshal(body)
		*seen = append(*seen, r.Method+" "+r.URL.RequestURI()+" "+string(b))
		a, ok := answers[r.Method+" "+path]
		if !ok {
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"error":"no such route","code":"not_found"}`))
			return
		}
		w.WriteHeader(a.status)
		_, _ = w.Write([]byte(a.body))
	}))
	t.Cleanup(server.Close)
	host := server.URL + "/termag"
	config := filepath.Join(c.Home, "agent.config.json")
	if err := os.WriteFile(config, []byte(`{"termag_url":"`+host+`/ws/agent","token":"tmag_fixture_box"}`), 0600); err != nil {
		t.Fatal(err)
	}
	c.Env["TERMAG_AGENT_CONFIG"] = config
	return c, stdout, stderr, host
}

func TestProcessAsksTheServerFirst(t *testing.T) {
	var seen []string
	c, _, stderr, host := processServer(t, false, nil, &seen)
	if code := Run([]string{"process", "list", "--host", host}, c); code == 0 {
		t.Fatal("expected a failure with agent processes off")
	}
	if !strings.Contains(stderr.String(), "Agent processes are not on for you") || len(seen) != 0 {
		t.Fatalf("stderr %q, requests %v", stderr.String(), seen)
	}
}

func TestProcessProposeAndApprove(t *testing.T) {
	var seen []string
	answers := map[string]struct {
		status int
		body   string
	}{
		"POST /agent-processes/shop:triage/versions": {201, `{"process":{"id":"p1","space":"shop","slug":"triage","dir":".termag/processes/triage/"},
			"version":{"version":1,"state":"awaiting-approval","proposalPath":".termag/processes/triage/proposals/1/process.bpmn"},
			"diff":{"added":["log","start"],"removed":[],"changed":[]},"against":null,"checkerText":"version 1: OK"}`},
		"POST /agent-processes/shop:triage/versions/1/approve": {200, `{"process":{"id":"p1","space":"shop","slug":"triage"},
			"version":{"version":1,"state":"deployed","path":".termag/processes/triage/versions/1/process.bpmn"},
			"diff":{"added":["log"],"removed":[],"changed":[]},"against":null,"confirmed":true,"deployed":true}`},
	}
	c, stdout, _, host := processServer(t, true, answers, &seen)
	if code := Run([]string{"process", "propose", "shop:triage", "drafts/t.bpmn", "--summary", "first", "--host", host}, c); code != 0 {
		t.Fatalf("propose exit %d", code)
	}
	out := stdout.String()
	for _, want := range []string{"Proposed version 1 of shop:triage", "version 1: OK", "added    log, start", "termag process approve shop:triage 1 --approve"} {
		if !strings.Contains(out, want) {
			t.Errorf("propose output lacks %q:\n%s", want, out)
		}
	}
	stdout.Reset()
	if code := Run([]string{"process", "approve", "shop:triage", "1", "--approve", "--host", host}, c); code != 0 {
		t.Fatalf("approve exit %d", code)
	}
	if !strings.Contains(stdout.String(), "Approved and deployed version 1 of shop:triage; laid out in .termag/processes/triage/versions/1/process.bpmn") {
		t.Errorf("approve output: %s", stdout.String())
	}
	want := []string{
		`POST /termag/api/cli/v1/agent-processes/shop:triage/versions {"path":"drafts/t.bpmn","summary":"first"}`,
		`POST /termag/api/cli/v1/agent-processes/shop:triage/versions/1/approve {"confirm":true}`,
	}
	if strings.Join(seen, "\n") != strings.Join(want, "\n") {
		t.Errorf("requests:\n%s", strings.Join(seen, "\n"))
	}
}

func TestProcessShowsTheCheckerOnARefusal(t *testing.T) {
	var seen []string
	answers := map[string]struct {
		status int
		body   string
	}{
		"POST /agent-processes/shop:triage/versions": {422, `{"error":"The definition fails the checker","code":"checker_failed","checkerText":"drafts/t.bpmn: 1 violation(s)\n  x  xml  bad"}`},
	}
	c, _, stderr, host := processServer(t, true, answers, &seen)
	if code := Run([]string{"process", "propose", "shop:triage", "drafts/t.bpmn", "--host", host}, c); code == 0 {
		t.Fatal("expected a failure")
	}
	if !strings.Contains(stderr.String(), "1 violation(s)") || !strings.Contains(stderr.String(), "fails the checker") {
		t.Errorf("stderr: %s", stderr.String())
	}
}

func TestProcessProposeJSONExitsNonZeroWhenTheVersionCannotBeApproved(t *testing.T) {
	for _, tc := range []struct {
		state string
		want  int
	}{{"checked", ExitFailed}, {"awaiting-approval", 0}} {
		var seen []string
		answers := map[string]struct {
			status int
			body   string
		}{
			"POST /agent-processes/shop:triage/versions": {201, `{"process":{"id":"p1","space":"shop","slug":"triage"},
				"version":{"version":1,"state":"` + tc.state + `","proposalPath":"p"},"diff":{"added":[],"removed":[],"changed":[]},"against":null,"checkerText":"x"}`},
		}
		c, stdout, _, host := processServer(t, true, answers, &seen)
		code := Run([]string{"process", "propose", "shop:triage", "drafts/t.bpmn", "--json", "--host", host}, c)
		if code != tc.want {
			t.Errorf("state %s: exit %d, want %d", tc.state, code, tc.want)
		}
		if !strings.Contains(stdout.String(), `"state":"`+tc.state+`"`) {
			t.Errorf("state %s: --json output is not the answer as sent: %s", tc.state, stdout.String())
		}
	}
}
