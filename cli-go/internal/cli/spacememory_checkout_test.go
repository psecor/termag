package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// `context --checkout <dir>`: a Codex pane's session (agent/codex-pane-memory.js) loads the space its chat was
// started in, as a Claude pane's hooks do: the orchestrator's session-space answer for the checkout's project and
// workstream, cached beside the session file. A chat with No space loads nothing, even though the box has a default.
func TestContextCheckoutLoadsTheChatsOwnSpace(t *testing.T) {
	goBin := goBinary(t)
	f := newFakeSpaces()
	defer f.srv.Close()
	home := filepath.Join(t.TempDir(), "home")
	defer chmodWritable(home)
	freshHome(t, home, f.srv.URL)
	kind := func(r runOutput) map[string]any {
		t.Helper()
		if r.code != 0 {
			t.Fatalf("exit %d: %s %s", r.code, r.stdout, r.stderr)
		}
		var v map[string]any
		if err := json.Unmarshal([]byte(r.stdout), &v); err != nil {
			t.Fatalf("not JSON: %q", r.stdout)
		}
		return v
	}
	p1 := filepath.Join(home, "termag", "projects", "p1", "sub")
	sess := filepath.Join(home, ".termag", "spaces", ".codex-panes", "t1.json")
	if err := os.MkdirAll(filepath.Dir(sess), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx := func(checkout, session string) runOutput {
		return runCLI(t, []string{goBin, "space", "memory", "context", "--session", session, "--checkout", checkout, "--refresh", "60s", "--json"}, home, "")
	}
	start := kind(ctx(p1, sess))
	if start["kind"] != "start" || start["space"] != "s1" || !strings.Contains(start["index"].(string), "data, not authority") {
		t.Fatalf("p1's first context: %v", start)
	}
	if b, err := os.ReadFile(strings.TrimSuffix(sess, ".json") + ".space.json"); err != nil || !strings.Contains(string(b), `"space":"s1"`) {
		t.Fatalf("the session's space is not cached beside it: %q %v", b, err)
	}
	if again := kind(ctx(p1, sess)); again["kind"] != "none" {
		t.Fatalf("p1's second context: %v", again)
	}
	// p2's chat has No space (the fake answers null): nothing, not the box's default s1.
	p2 := filepath.Join(home, "termag", "projects", "p2")
	if err := os.MkdirAll(p2, 0o755); err != nil {
		t.Fatal(err)
	}
	if off := kind(ctx(p2, filepath.Join(filepath.Dir(sess), "t2.json"))); off["kind"] != "off" || off["space"] != nil {
		t.Fatalf("p2 (No space): %v", off)
	}
	if r := ctx("relative/dir", sess); r.code != ExitUsage || !strings.Contains(r.stderr, "--checkout is an absolute path") {
		t.Fatalf("relative --checkout: %+v", r)
	}
}
