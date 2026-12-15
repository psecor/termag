package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// quotaFake answers /files/upload with 413 quota_exceeded for a put of at least refuseFrom bytes
// (0: none refused), and stores every other put; it counts the upload requests and the GET /spaces
// lookups that reached it.
type quotaFake struct {
	mu         sync.Mutex
	srv        *httptest.Server
	refuseFrom int64
	uploads    int
	lookups    int
}

func newQuotaFake(t *testing.T) *quotaFake {
	f := &quotaFake{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		reply := func(status int, v any) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(v)
		}
		b, _ := io.ReadAll(r.Body)
		body := map[string]any{}
		_ = json.Unmarshal(b, &body)
		switch p := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1"); p {
		case "/usage":
			w.WriteHeader(204)
		case "/spaces":
			f.lookups++
			reply(200, map[string]any{"spaces": []any{map[string]any{"id": "s1", "name": "team", "role": "editor", "readOnly": false, "usedBytes": 1, "quotaBytes": 10}}})
		case "/spaces/team/files/upload":
			f.uploads++
			if size, _ := body["size"].(float64); f.refuseFrom > 0 && int64(size) >= f.refuseFrom {
				reply(413, map[string]any{"error": "team is over its quota (11 of 10 bytes, history included)", "code": "quota_exceeded"})
				return
			}
			reply(200, map[string]any{"kind": "single", "path": body["path"], "url": f.srv.URL + "/s3/put", "method": "PUT", "headers": map[string]string{}})
		case "/s3/put":
			w.Header().Set("ETag", `"e1"`)
			w.WriteHeader(200)
		case "/spaces/team/files/uploaded":
			reply(200, map[string]any{"ok": true, "path": body["path"], "size": 5, "etag": `"e1"`})
		default:
			reply(404, map[string]any{"error": "no route " + p})
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *quotaFake) count() int { f.mu.Lock(); defer f.mu.Unlock(); return f.uploads }

func (f *quotaFake) spaceLookups() int { f.mu.Lock(); defer f.mu.Unlock(); return f.lookups }

// A loop on `space put` into a full space reaches the orchestrator once per hold, not once per
// run: the refusal is kept on disk, held 10 s, then 20 s, 40 s... up to 10 min, and a put that
// went through clears it.
func TestSpacePutHoldsAQuotaRefusal(t *testing.T) {
	f := newQuotaFake(t)
	home := t.TempDir()
	file := filepath.Join(home, "a.md")
	if err := os.WriteFile(file, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 11, 24, 12, 0, 0, 0, time.UTC)
	put := func() spaceRun {
		c, out, errb := spaceTestCtx(t, &spaceFake{srv: f.srv}, home)
		c.Now = func() time.Time { return now }
		code := Run([]string{"space", "put", file, "team:a.md", "--force"}, c)
		return spaceRun{code, out.String(), errb.String()}
	}
	f.refuseFrom = 1

	first := put()
	if first.code != ExitRefused || f.count() != 1 {
		t.Fatalf("first put: exit %d after %d uploads: %s", first.code, f.count(), first.err)
	}
	// A tight loop: 100 more runs in the same second never reach the orchestrator, and each says why.
	for i := 0; i < 100; i++ {
		r := put()
		if r.code != ExitRefused {
			t.Fatalf("held put %d: exit %d: %s", i, r.code, r.err)
		}
		if i == 0 && (!strings.Contains(r.err, "won't ask again until 2026-11-24T12:00:10Z") || !strings.Contains(r.err, "retry: never") ||
			!strings.Contains(r.err, filepath.Join(".termag", "spaces", ".refused", "team.json"))) {
			t.Fatalf("held put says: %s", r.err)
		}
	}
	if f.count() != 1 {
		t.Fatalf("held puts reached the orchestrator: %d uploads", f.count())
	}
	// The hold runs out and doubles: asked again at +10 s, then held until +30 s.
	now = now.Add(10 * time.Second)
	if r := put(); r.code != ExitRefused || f.count() != 2 {
		t.Fatalf("after the hold: exit %d, %d uploads", r.code, f.count())
	}
	now = now.Add(19 * time.Second)
	if put(); f.count() != 2 {
		t.Fatalf("second hold (20 s) not kept: %d uploads", f.count())
	}
	now = now.Add(time.Second)
	// The space was freed: the next ask goes through and clears the hold.
	f.refuseFrom = 0
	if r := put(); r.code != ExitOK || f.count() != 3 {
		t.Fatalf("freed space: exit %d, %d uploads: %s", r.code, f.count(), r.err)
	}
	if _, err := os.Stat(filepath.Join(home, ".termag", "spaces", ".refused", "team.json")); !os.IsNotExist(err) {
		t.Fatalf("a put that went through left its hold: %v", err)
	}
	if r := put(); r.code != ExitOK || f.count() != 4 {
		t.Fatalf("after clearing: exit %d, %d uploads", r.code, f.count())
	}
}

// A destination the flags name outright (space:path, --mine) is held before the space is resolved:
// a loop that is refused locally sends no upload and no GET /spaces either. A bare destination
// whose $TERMAG_SPACE is only a preference is resolved first — it may fall back past that space —
// but the hold still keeps every refused run from uploading.
func TestSpacePutHeldRefusalBeforeResolution(t *testing.T) {
	f := newQuotaFake(t)
	home := t.TempDir()
	file := filepath.Join(home, "a.md")
	if err := os.WriteFile(file, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 11, 24, 12, 0, 0, 0, time.UTC)
	put := func(env map[string]string, argv ...string) spaceRun {
		c, out, errb := spaceTestCtx(t, &spaceFake{srv: f.srv}, home)
		for k, v := range env {
			c.Env[k] = v
		}
		c.Now = func() time.Time { return now }
		code := Run(append([]string{"space", "put", file}, argv...), c)
		return spaceRun{code, out.String(), errb.String()}
	}
	f.refuseFrom = 1
	if r := put(nil, "team:a.md", "--force"); r.code != ExitRefused || f.count() != 1 {
		t.Fatalf("first put: exit %d, %d uploads: %s", r.code, f.count(), r.err)
	}

	// Explicit and --mine are held before resolution: no upload, no lookup.
	uploads, lookups := f.count(), f.spaceLookups()
	for i := 0; i < 5; i++ {
		if r := put(nil, "team:a.md", "--force"); r.code != ExitRefused {
			t.Fatalf("held explicit put %d: exit %d: %s", i, r.code, r.err)
		}
		if r := put(map[string]string{"TERMAG_MY_FILES": "team"}, "a.md", "--force", "--mine"); r.code != ExitRefused {
			t.Fatalf("held --mine put %d: exit %d: %s", i, r.code, r.err)
		}
	}
	if f.count() != uploads || f.spaceLookups() != lookups {
		t.Fatalf("held puts sent %d uploads and %d space lookups", f.count()-uploads, f.spaceLookups()-lookups)
	}

	// $TERMAG_SPACE is resolved first (the hold is only checked for the space chosen), so each
	// run costs one lookup, but none uploads.
	for i := 0; i < 5; i++ {
		if r := put(map[string]string{"TERMAG_SPACE": "team"}, "a.md", "--force"); r.code != ExitRefused {
			t.Fatalf("held project put %d: exit %d: %s", i, r.code, r.err)
		}
	}
	if f.count() != uploads || f.spaceLookups() != lookups+5 {
		t.Fatalf("held project puts sent %d uploads and %d space lookups", f.count()-uploads, f.spaceLookups()-lookups)
	}
}

// A hold on $TERMAG_SPACE must not refuse a put that resolution falls back past it: access to the
// space was removed, so the put goes to the only space the caller still reaches.
func TestSpacePutHeldRefusalDoesNotBlockFallback(t *testing.T) {
	f := newQuotaFake(t) // the caller reaches only "team"
	home := t.TempDir()
	file := filepath.Join(home, "a.md")
	if err := os.WriteFile(file, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 11, 24, 12, 0, 0, 0, time.UTC)
	host, err := NormalizeHost(f.srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	ce := &CliError{Code: "refused", Message: "gone is over its quota", Body: map[string]any{"error": "gone is over its quota", "code": "quota_exceeded"}}
	rememberRefusal(home, host, "gone", 1, ce, now)

	c, _, errb := spaceTestCtx(t, &spaceFake{srv: f.srv}, home)
	c.Env["TERMAG_SPACE"] = "gone"
	c.Now = func() time.Time { return now }
	code := Run([]string{"space", "put", file, "a.md", "--force"}, c)
	if code != ExitOK || f.count() != 1 {
		t.Fatalf("fallback put: exit %d, %d uploads: %s", code, f.count(), errb.String())
	}
	if _, err := os.Stat(filepath.Join(home, ".termag", "spaces", ".refused", "gone.json")); err != nil {
		t.Fatalf("the inaccessible space's hold was not left alone: %v", err)
	}
}

// A smaller put may still fit, so only a put of at least the refused size is held; another
// orchestrator's refusal holds nothing here.
func TestHeldRefusalScope(t *testing.T) {
	home := t.TempDir()
	now := time.Date(2026, 11, 24, 12, 0, 0, 0, time.UTC)
	ce := &CliError{Code: "refused", Message: "full", Body: map[string]any{"error": "full", "code": "quota_exceeded"}}
	rememberRefusal(home, "https://a.example/termag", "team", 100, ce, now)
	if heldRefusal(home, "https://a.example/termag", "team", 99, now) != nil {
		t.Fatal("a smaller put was held")
	}
	held := heldRefusal(home, "https://a.example/termag", "team", 100, now)
	if held == nil || held.Code != "refused" || held.BodyString("code") != "quota_exceeded" {
		t.Fatalf("the refused size was not held: %+v", held)
	}
	if heldRefusal(home, "https://b.example/termag", "team", 100, now) != nil {
		t.Fatal("another orchestrator's put was held")
	}
	if heldRefusal(home, "https://a.example/termag", "other", 100, now) != nil {
		t.Fatal("another space's put was held")
	}
	if heldRefusal(home, "https://a.example/termag", "team", 100, now.Add(spaceRefusalBaseHold)) != nil {
		t.Fatal("held past the hold")
	}
}

// A refusal after the previous hold ran out keeps the streak but not the old size cutoff: the space
// may have freed room, so a smaller put is asked again rather than refused at a stale size.
func TestRefusalSizeCutoffEndsWithItsHold(t *testing.T) {
	home := t.TempDir()
	now := time.Date(2026, 11, 24, 12, 0, 0, 0, time.UTC)
	ce := &CliError{Code: "refused", Message: "full", Body: map[string]any{"error": "full", "code": "quota_exceeded"}}

	// Inside one hold the smaller refused size stays the cutoff, and the streak grows.
	rememberRefusal(home, "h", "team", 20, ce, now)
	rememberRefusal(home, "h", "team", 50, ce, now.Add(5*time.Second))
	r := readSpaceRefusal(home, "team")
	if r.Size != 20 || r.Streak != 2 {
		t.Fatalf("inside the hold: size %d, streak %d", r.Size, r.Streak)
	}

	// The hold runs out, then a larger put is refused: only the larger size is held now, so a
	// 20 MiB put reaches the server again.
	now = now.Add(5*time.Second + spaceRefusalHold(2))
	if heldRefusal(home, "h", "team", 20, now) != nil {
		t.Fatal("held past its hold")
	}
	rememberRefusal(home, "h", "team", 50, ce, now)
	r = readSpaceRefusal(home, "team")
	if r.Size != 50 || r.Streak != 3 {
		t.Fatalf("after the hold: size %d, streak %d", r.Size, r.Streak)
	}
	if held := heldRefusal(home, "h", "team", 20, now); held != nil {
		t.Fatalf("an expired hold's cutoff was applied to the new refusal: %s", held.Message)
	}
	if heldRefusal(home, "h", "team", 50, now) == nil {
		t.Fatal("the new refusal is not held")
	}
}

func TestSpaceRefusalHoldIsCapped(t *testing.T) {
	want := []time.Duration{10 * time.Second, 20 * time.Second, 40 * time.Second, 80 * time.Second, 160 * time.Second, 320 * time.Second, 10 * time.Minute, 10 * time.Minute}
	for i, w := range want {
		if got := spaceRefusalHold(i + 1); got != w {
			t.Errorf("streak %d: %v, want %v", i+1, got, w)
		}
	}
	if got := spaceRefusalHold(1000); got != spaceRefusalMaxHold {
		t.Errorf("streak 1000: %v", got)
	}
	// A refusal an hour after the last starts the streak again.
	home := t.TempDir()
	now := time.Date(2026, 11, 24, 12, 0, 0, 0, time.UTC)
	ce := &CliError{Code: "refused", Body: map[string]any{"error": "full", "code": "quota_exceeded"}}
	for i := 0; i < 3; i++ {
		rememberRefusal(home, "h", "team", 1, ce, now)
	}
	if r := readSpaceRefusal(home, "team"); r.Streak != 3 {
		t.Fatalf("streak %d", r.Streak)
	}
	rememberRefusal(home, "h", "team", 1, ce, now.Add(2*time.Hour))
	if r := readSpaceRefusal(home, "team"); r.Streak != 1 {
		t.Fatalf("streak after a gap: %d", r.Streak)
	}
}

// A file over the 5 GiB limit is refused before any request (a sparse file, so no disk is used).
func TestSpacePutRefusesOver5GiBLocally(t *testing.T) {
	f := newQuotaFake(t)
	home := t.TempDir()
	big := filepath.Join(home, "big.bin")
	fh, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	if err := fh.Truncate(maxSpaceFileBytes + 1); err != nil {
		t.Skip("no sparse files here:", err)
	}
	fh.Close()
	c, _, errb := spaceTestCtx(t, &spaceFake{srv: f.srv}, home)
	if code := Run([]string{"space", "put", big, "team:big.bin", "--force"}, c); code != ExitRefused {
		t.Fatalf("exit %d: %s", code, errb.String())
	}
	if f.count() != 0 || !strings.Contains(errb.String(), "error: file_too_large, retry: never") {
		t.Fatalf("%d uploads; %s", f.count(), errb.String())
	}
}

// A file over the limit is file_too_large even while a quota hold names the space: the advice is
// to shrink it, not to free space. Covered for an explicit space and for $TERMAG_SPACE, whose hold
// is checked after resolution.
func TestSpacePutOverLimitBeatsHeldQuotaRefusal(t *testing.T) {
	f := newQuotaFake(t)
	home := t.TempDir()
	big := filepath.Join(home, "big.bin")
	fh, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	if err := fh.Truncate(maxSpaceFileBytes + 1); err != nil {
		t.Skip("no sparse files here:", err)
	}
	fh.Close()
	now := time.Date(2026, 11, 24, 12, 0, 0, 0, time.UTC)
	host, err := NormalizeHost(f.srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	ce := &CliError{Code: "refused", Message: "team is over its quota", Body: map[string]any{"error": "team is over its quota", "code": "quota_exceeded"}}
	rememberRefusal(home, host, "team", 1, ce, now)

	for _, tc := range []struct {
		name string
		env  map[string]string
		dest string
	}{
		{"explicit space", nil, "team:big.bin"},
		{"bare $TERMAG_SPACE", map[string]string{"TERMAG_SPACE": "team"}, "big.bin"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, _, errb := spaceTestCtx(t, &spaceFake{srv: f.srv}, home)
			for k, v := range tc.env {
				c.Env[k] = v
			}
			c.Now = func() time.Time { return now }
			if code := Run([]string{"space", "put", big, tc.dest, "--force"}, c); code != ExitRefused {
				t.Fatalf("exit %d: %s", code, errb.String())
			}
			if f.count() != 0 || !strings.Contains(errb.String(), "error: file_too_large, retry: never") ||
				strings.Contains(errb.String(), "over its quota") {
				t.Fatalf("%d uploads; %s", f.count(), errb.String())
			}
		})
	}
}
