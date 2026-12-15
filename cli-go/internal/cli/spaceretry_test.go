package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRetryAfterWait(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	for raw, want := range map[string]time.Duration{
		"3":                             3 * time.Second,
		" 0 ":                           0,
		"Mon, 07 Dec 2026 12:00:20 GMT": 20 * time.Second,
		"Mon, 07 Dec 2026 11:00:00 GMT": 0,
	} {
		if got, ok := retryAfterWait(raw, now); !ok || got != want {
			t.Errorf("%q: %v %v, want %v", raw, got, ok, want)
		}
	}
	for _, raw := range []string{"", "soon", "-1"} {
		if _, ok := retryAfterWait(raw, now); ok {
			t.Errorf("%q should not parse", raw)
		}
	}
}

// A throttled transfer waits at least the server's Retry-After before trying again, and one asking
// for longer than maxRetryAfterWait ends the retries at once, still throttled (exit 8).
func TestWithRetryHonorsRetryAfter(t *testing.T) {
	var slept []time.Duration
	c := &Ctx{Sleep: func(d time.Duration) { slept = append(slept, d) }, Now: time.Now}
	throttled := func(after string) func() (int, error) {
		return func() (int, error) {
			return 0, &CliError{Code: "throttled", Message: "slow down", Status: 429, Body: map[string]any{"code": "rate_limited"}, RetryAfter: after}
		}
	}
	calls := 0
	count := func(fn func() (int, error)) func() (int, error) {
		return func() (int, error) { calls++; return fn() }
	}

	_, err := withRetry(c, "download team:a", count(throttled("3")))
	if ce, _ := err.(*CliError); calls != transferRetries || ce == nil || ce.ExitCode() != 8 {
		t.Fatalf("Retry-After 3: %d calls, %v", calls, err)
	}
	if len(slept) != 2 || slept[0] != 3*time.Second || slept[1] != 3*time.Second {
		t.Fatalf("Retry-After 3 slept %v", slept)
	}

	calls, slept = 0, nil
	_, err = withRetry(c, "download team:a", count(throttled("30")))
	if ce, _ := err.(*CliError); calls != 1 || len(slept) != 0 || ce == nil || ce.ExitCode() != 8 || ce.RetryAfter != "30" {
		t.Fatalf("Retry-After 30: %d calls, slept %v, %v", calls, slept, err)
	}

	// Without one, the backoff as before; and a Retry-After shorter than the backoff doesn't shorten it.
	calls, slept = 0, nil
	_, _ = withRetry(c, "download team:a", count(throttled("")))
	if calls != transferRetries || len(slept) != 2 || slept[0] != 500*time.Millisecond || slept[1] != time.Second {
		t.Fatalf("no Retry-After: %d calls, slept %v", calls, slept)
	}
	calls, slept = 0, nil
	_, _ = withRetry(c, "download team:a", count(throttled("0")))
	if len(slept) != 2 || slept[0] != 500*time.Millisecond {
		t.Fatalf("Retry-After 0: slept %v", slept)
	}

	// A file the space doesn't have is final at once.
	calls, slept = 0, nil
	_, err = withRetry(c, "download team:a", count(func() (int, error) {
		return 0, &CliError{Code: "not_found", Status: 404, Message: "No file a in team", Body: map[string]any{"code": "file_not_found"}}
	}))
	if calls != 1 || len(slept) != 0 || !isFileGone(err) {
		t.Fatalf("404: %d calls, %v", calls, err)
	}
	if isFileGone(&CliError{Code: "not_found", Status: 404, Body: map[string]any{"code": "not_found"}}) {
		t.Fatal("a space out of reach is not a file gone")
	}
}

// A memory file the space lists but no longer has is withheld, not a failed sync, and the next
// refresh is unchanged instead of asking for it again: a hook refreshes on every turn, and one
// box sent thousands of these 404s a week before this.
func TestSpaceMemorySyncWithholdsAFileGoneSinceListed(t *testing.T) {
	f := newFakeSpaces()
	defer f.srv.Close()
	home := filepath.Join(t.TempDir(), "home")
	defer chmodWritable(home)
	freshHome(t, home, f.srv.URL)
	f.mu.Lock()
	f.ghosts["s1:.termag/memory/a.md"] = true
	f.mu.Unlock()
	run := func(argv ...string) (int, string, string) {
		var out, errb strings.Builder
		c := &Ctx{
			Env:      map[string]string{"TERMAG_TELEMETRY": "0", "TERMAG_AGENT_CONFIG": filepath.Join(home, "agent.config.json")},
			Home:     home,
			Out:      LineWriter(&out),
			Err:      LineWriter(&errb),
			HTTP:     newHTTPClient(nil),
			ReadFile: func(p string) ([]byte, bool) { b, err := os.ReadFile(p); return b, err == nil },
			Stdin:    strings.NewReader(""),
			Now:      time.Now,
			Sleep:    func(time.Duration) {},
		}
		return Run(argv, c), out.String(), errb.String()
	}
	code, out, errText := run("space", "memory", "sync", "s1", "--json")
	if code != 0 || !strings.Contains(out, `"kind": "synced"`) {
		t.Fatalf("first sync: exit %d, %s %s", code, out, errText)
	}
	state, err := os.ReadFile(memStatePath(home, "s1"))
	if err != nil {
		t.Fatal(err)
	}
	var st struct {
		Withheld []pathReason   `json:"withheld"`
		Files    map[string]any `json:"files"`
	}
	if err := json.Unmarshal(state, &st); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, w := range st.Withheld {
		if w.Path == "memory/a.md" && strings.Contains(w.Reason, "did not have it") {
			found = true
		}
	}
	if !found || st.Files["memory/a.md"] != nil {
		t.Fatalf("a.md should be withheld and not loaded: %s", state)
	}
	if _, err := os.Stat(filepath.Join(spaceDirOf(home, "s1"), "files", "memory", "a.md")); !os.IsNotExist(err) {
		t.Fatalf("a.md should not be in the copy: %v", err)
	}
	code, out, _ = run("space", "memory", "sync", "s1", "--json")
	if code != 0 || !strings.Contains(out, `"kind": "unchanged"`) {
		t.Fatalf("second sync: exit %d, %s", code, out)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if n := f.downloads["s1:.termag/memory/a.md"]; n != 1 {
		t.Fatalf("asked for the missing file %d times, want 1", n)
	}
}

// space sync: a file listed but gone when downloaded is skipped, the sync succeeds, and an old local
// copy of it is pruned.
func TestSpaceSyncSkipsAFileGoneSinceListed(t *testing.T) {
	goBin := goBinary(t)
	f := newFakeSpaces()
	defer f.srv.Close()
	home := filepath.Join(t.TempDir(), "home")
	defer chmodWritable(home)
	freshHome(t, home, f.srv.URL)
	if r := runCLI(t, []string{goBin, "space", "sync", "s1", "--json"}, home, ""); r.code != 0 {
		t.Fatalf("first sync: %+v", r)
	}
	local := filepath.Join(home, "termag", "spaces", "s1", "top.txt")
	if _, err := os.Stat(local); err != nil {
		t.Fatalf("top.txt should be copied: %v", err)
	}
	f.mu.Lock()
	// Changed, so the sync downloads it again, and gone when it does.
	f.files["s1"]["top.txt"] = fakeFile{"top v2", "2026-11-07T12:00:00.000Z"}
	f.ghosts["s1:top.txt"] = true
	f.mu.Unlock()
	r := runCLI(t, []string{goBin, "space", "sync", "s1", "--json"}, home, "")
	if r.code != 0 || !strings.Contains(r.stdout, `"kind": "synced"`) || !strings.Contains(r.stdout, "not in the space when downloaded") {
		t.Fatalf("second sync: %+v", r)
	}
	if _, err := os.Lstat(local); !os.IsNotExist(err) {
		t.Fatalf("the old copy of top.txt should be pruned: %v", err)
	}
}
