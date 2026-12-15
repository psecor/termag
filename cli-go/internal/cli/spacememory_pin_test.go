package cli

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// memCopy writes a space's copy as a sync leaves it: state.json of one generation and its index.md.
func memCopy(t *testing.T, home, space, generation string) {
	t.Helper()
	dir := spaceDirOf(home, space)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	state := `{"version":1,"space":"` + space + `","enabled":true,"syncedAt":"2026-11-19T00:00:00.000Z","generation":"` + generation + `","files":{},"withheld":[],"skipped":[]}`
	if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(state), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.md"), []byte("index of "+generation), 0o644); err != nil {
		t.Fatal(err)
	}
}

// Review 4622790585: an open turn's pin freezes the copy (no fetch, no swap); a stale pin is removed and holds nothing.
func TestSpaceMemoryPinFreezesTheCopy(t *testing.T) {
	home := t.TempDir()
	memCopy(t, home, "team", "gen-a")
	now := time.Now()
	c := &Ctx{Home: home, Now: func() time.Time { return now }}
	if err := os.MkdirAll(memPinsDir(home, "team"), 0o700); err != nil {
		t.Fatal(err)
	}
	pin := filepath.Join(memPinsDir(home, "team"), "turn-1")
	if err := os.WriteFile(pin, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	// A nil Api: a sync that fetched would panic, so "fresh" here means nothing was asked of the orchestrator.
	r, err := syncSpace(c, nil, "team", syncOpts{})
	if err != nil || r.Kind != "fresh" || r.Generation == nil || *r.Generation != "gen-a" {
		t.Fatalf("pinned sync: %+v %v", r, err)
	}
	if b, _ := os.ReadFile(filepath.Join(spaceDirOf(home, "team"), "index.md")); string(b) != "index of gen-a" {
		t.Fatalf("the pinned copy changed: %q", b)
	}
	old := now.Add(-pinMaxAge - time.Minute)
	if err := os.Chtimes(pin, old, old); err != nil {
		t.Fatal(err)
	}
	if memPinned(c, home, "team") {
		t.Fatal("a stale pin still holds")
	}
	if _, err := os.Lstat(pin); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the stale pin was not removed: %v", err)
	}
	// A linked pins dir is no pin.
	if err := os.Remove(memPinsDir(home, "team")); err != nil {
		t.Fatal(err)
	}
	elsewhere := t.TempDir()
	_ = os.WriteFile(filepath.Join(elsewhere, "turn-2"), nil, 0o600)
	if err := os.Symlink(elsewhere, memPinsDir(home, "team")); err != nil {
		t.Fatal(err)
	}
	if memPinned(c, home, "team") {
		t.Fatal("a symlinked pins dir pins")
	}
}

// Review 4622782071: a swap between the state and index reads is read again, so the session's view and the index
// are of one generation; a copy that keeps changing is an error and writes no session file.
func TestSpaceMemoryContextReadsOneGeneration(t *testing.T) {
	home := t.TempDir()
	memCopy(t, home, "team", "gen-a")
	a := readMemState(home, "team")
	memCopy(t, home, "team", "gen-b")
	b := readMemState(home, "team")
	b.SyncedAt = "2026-11-19T00:00:01.000Z"
	saved := memContextReads
	defer func() { memContextReads = saved }()
	calls := 0
	memContextReads.state = func(string, string) *localState {
		calls++
		if calls == 1 {
			return a
		}
		return b
	}
	c := &Ctx{Home: home}
	session := filepath.Join(home, "s.json")
	r, err := contextFor(c, home, "team", session)
	if err != nil || r.kind != "start" || r.index != "index of gen-b" {
		t.Fatalf("context: %+v %v", r, err)
	}
	if v := readJSONObject(session); v == nil || func() string { g, _ := rawString(v, "generation"); return g }() != "gen-b" {
		t.Fatalf("the session view is not of the index's generation: %v", v)
	}
	n := 0
	memContextReads.state = func(string, string) *localState {
		n++
		s := *a
		s.SyncedAt = time.Unix(int64(n), 0).UTC().Format(time.RFC3339)
		return &s
	}
	other := filepath.Join(home, "s2.json")
	if _, err := contextFor(c, home, "team", other); err == nil {
		t.Fatal("a copy that keeps changing gave a context")
	}
	if _, err := os.Lstat(other); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a session file was written: %v", err)
	}
}

// A read in a sync's swap gap (the old copy moved aside, the new one not yet in, the swap lock held) reads again
// instead of calling the space off; a copy that is gone with no swap is off at once (review 4637506116).
func TestSpaceMemoryContextWaitsOutTheSwapGap(t *testing.T) {
	home := t.TempDir()
	memCopy(t, home, "team", "gen-b")
	b := readMemState(home, "team")
	saved := memContextReads
	defer func() { memContextReads = saved }()
	calls := 0
	memContextReads.state = func(string, string) *localState {
		calls++
		if calls == 2 { // the second read lands in the gap
			return nil
		}
		return b
	}
	memContextReads.swapping = func(string, string) bool { return true }
	c := &Ctx{Home: home}
	session := filepath.Join(home, "s.json")
	r, err := contextFor(c, home, "team", session)
	if err != nil || r.kind != "start" {
		t.Fatalf("a read in the swap gap was not read again: %+v %v", r, err)
	}
	if v := readJSONObject(session); v == nil || func() bool { _, ok := v.Get("off"); return ok }() {
		t.Fatalf("the session was marked off: %v", v)
	}
	memContextReads.state = func(string, string) *localState { return nil }
	memContextReads.swapping = func(string, string) bool { return false }
	if r, err := contextFor(c, home, "team", ""); err != nil || r.kind != "off" {
		t.Fatalf("no copy and no swap is off: %+v %v", r, err)
	}
}

// Review 4623082837: a pin written after the sync's first check (while it downloads) still stops the swap, under the
// swap lock; a held swap lock leaves the copy as it is (busy); a stale one is taken over.
func TestSpaceMemorySwapChecksPinsUnderTheSwapLock(t *testing.T) {
	home := t.TempDir()
	memCopy(t, home, "team", "gen-a")
	c := &Ctx{Home: home, Now: time.Now}
	prev := readMemState(home, "team")
	dir := spaceDirOf(home, "team")
	stage := func() string {
		s := filepath.Join(spacesDir(home), ".staging-team-x")
		_ = os.MkdirAll(s, 0o700)
		_ = os.WriteFile(filepath.Join(s, "index.md"), []byte("index of gen-b"), 0o644)
		return s
	}
	index := func() string { b, _ := os.ReadFile(filepath.Join(dir, "index.md")); return string(b) }
	// Pinned since the first check: fresh, the copy kept, the staged one gone.
	_ = os.MkdirAll(memPinsDir(home, "team"), 0o700)
	pin := filepath.Join(memPinsDir(home, "team"), "turn-1")
	_ = os.WriteFile(pin, nil, 0o600)
	staging := stage()
	if _, held, err := swapCopy(c, home, "team", staging, dir, prev); err != nil || held == nil || held.Kind != "fresh" {
		t.Fatalf("pinned swap: %+v %v", held, err)
	}
	if index() != "index of gen-a" || occupiedFollow(staging) {
		t.Fatalf("pinned: index %q, staging left %v", index(), occupiedFollow(staging))
	}
	_ = os.Remove(pin)
	// A turn pinning right now holds the swap lock: busy.
	swap := filepath.Join(spacesDir(home), ".team.swap")
	_ = os.WriteFile(swap, []byte(fmt.Sprintf("%d:pinning", os.Getpid())), 0o600)
	staging = stage()
	if _, held, err := swapCopy(c, home, "team", staging, dir, prev); err != nil || held == nil || held.Kind != "busy" {
		t.Fatalf("locked swap: %+v %v", held, err)
	}
	if index() != "index of gen-a" {
		t.Fatalf("locked: index %q", index())
	}
	// A stale lock is taken over, and the swap goes ahead and releases it.
	old := time.Now().Add(-time.Minute)
	_ = os.Chtimes(swap, old, old)
	staging = stage()
	if oldCopy, held, err := swapCopy(c, home, "team", staging, dir, prev); err != nil || held != nil || oldCopy == "" {
		t.Fatalf("swap: %q %+v %v", oldCopy, held, err)
	}
	if index() != "index of gen-b" || occupiedFollow(swap) {
		t.Fatalf("swapped: index %q, lock left %v", index(), occupiedFollow(swap))
	}
}

// Review 4623256505: a holder that is gone is stale at once, and a release removes only its own lock.
func TestSpaceMemorySwapLockBreaksOnlyStaleLocks(t *testing.T) {
	home := t.TempDir()
	_ = os.MkdirAll(spacesDir(home), 0o700)
	c := &Ctx{Home: home, Now: time.Now}
	swap := filepath.Join(spacesDir(home), ".team.swap")
	_ = os.WriteFile(swap, []byte("999999999:gone"), 0o600)
	release, err := memSwapLock(c, home, "team")
	if err != nil || release == nil {
		t.Fatalf("a gone holder's lock was not broken: %v", err)
	}
	theirs := fmt.Sprintf("%d:another", os.Getpid())
	_ = os.WriteFile(swap, []byte(theirs), 0o600)
	release()
	if b, _ := os.ReadFile(swap); string(b) != theirs {
		t.Fatalf("a release removed another's lock: %q", b)
	}
	if entries, _ := os.ReadDir(spacesDir(home)); len(entries) != 1 {
		t.Fatalf("left aside: %v", entries)
	}
}

// A release while a breaker has the lock aside to link back (review 4623393472): the copy aside goes, and a link
// back that landed first is removed too, so no lock is left under this pid.
func TestSpaceMemorySwapLockReleaseTakesItsLockAside(t *testing.T) {
	home := t.TempDir()
	_ = os.MkdirAll(spacesDir(home), 0o700)
	c := &Ctx{Home: home, Now: time.Now}
	swap := filepath.Join(spacesDir(home), ".team.swap")
	for _, linkedBack := range []bool{false, true} {
		release, err := memSwapLock(c, home, "team")
		if err != nil || release == nil {
			t.Fatalf("no lock: %v", err)
		}
		aside := swap + ".break-0000"
		if err := os.Rename(swap, aside); err != nil {
			t.Fatal(err)
		}
		if linkedBack {
			if err := os.Link(aside, swap); err != nil {
				t.Fatal(err)
			}
		}
		release()
		if _, err := os.Stat(aside); err == nil {
			t.Fatalf("linkedBack=%v: the copy aside is left", linkedBack)
		}
		if _, err := os.Stat(swap); err == nil {
			t.Fatalf("linkedBack=%v: the lock is left under a live pid", linkedBack)
		}
	}
}
