package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestProcessInputSendsTheRecordAndSaysWhereItWent(t *testing.T) {
	var seen []string
	answers := map[string]struct {
		status int
		body   string
	}{
		"POST /agent-processes/shop:ci/records": {201, `{"record":{"id":"r1","kind":"ci-result","keys":["sha:ab12","pr:7"]},"created":true,
			"deliveries":[{"messageName":"ci-result/sha:ab12","result":"correlated","processInstanceId":"pi1"}]}`},
	}
	c, stdout, _, host := processServer(t, true, answers, &seen)
	file := filepath.Join(c.Home, "body.json")
	if err := os.WriteFile(file, []byte(`{"conclusion":"success"}`), 0600); err != nil {
		t.Fatal(err)
	}
	args := []string{"process", "input", "shop:ci", "--kind", "ci-result", "--keys", "sha:ab12,pr:7", "--entities", "repo:a/b", "--file", file, "--host", host}
	if code := Run(args, c); code != 0 {
		t.Fatalf("exit %d", code)
	}
	if len(seen) != 1 || !strings.Contains(seen[0], `"keys":["sha:ab12","pr:7"]`) || !strings.Contains(seen[0], `"body":{"conclusion":"success"}`) || !strings.Contains(seen[0], `"entities":["repo:a/b"]`) {
		t.Fatalf("requests %v", seen)
	}
	out := stdout.String()
	for _, want := range []string{"Added record r1 (ci-result sha:ab12 pr:7)", "ended the wait ci-result/sha:ab12 of instance pi1"} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in %q", want, out)
		}
	}
}

func TestProcessInputNeedsAKindAndJSON(t *testing.T) {
	var seen []string
	c, _, stderr, host := processServer(t, true, nil, &seen)
	if code := Run([]string{"process", "input", "shop:ci", "--keys", "sha:ab12", "--host", host}, c); code == 0 || !strings.Contains(stderr.String(), "--kind") {
		t.Fatalf("exit %d, stderr %q", code, stderr.String())
	}
	file := filepath.Join(c.Home, "bad.json")
	_ = os.WriteFile(file, []byte(`not json`), 0600)
	if code := Run([]string{"process", "input", "shop:ci", "--kind", "x", "--file", file, "--host", host}, c); code == 0 || !strings.Contains(stderr.String(), "must hold JSON") {
		t.Fatalf("exit %d, stderr %q", code, stderr.String())
	}
	if len(seen) != 0 {
		t.Fatalf("requests %v", seen)
	}
}
