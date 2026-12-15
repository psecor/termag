package cli

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// A `space put` into a full space is refused (413 quota_exceeded, exit 7, retry: never), but a
// script or an agent that ignores the exit code and loops on `termag space put` reaches the
// orchestrator and its database on every run: 1.75 M refusals a day from one box in November 2026.
// Each process is new, so the CLI keeps the refusal on disk, one file per space
// (~/.termag/spaces/.refused/<space>.json), and refuses a put of at least the refused size to that
// space locally, without a request, until a hold runs out. The hold doubles with each refusal in a
// row (spaceRefusalBaseHold up to spaceRefusalMaxHold); a successful put to the space clears it.

// maxSpaceFileBytes is the orchestrator's per-file limit (MAX_FILE_BYTES, services/spaces/spaceFileOps.ts).
const maxSpaceFileBytes int64 = 5 * 1024 * 1024 * 1024

const (
	spaceRefusalBaseHold = 10 * time.Second
	spaceRefusalMaxHold  = 10 * time.Minute
	// A refusal older than this starts the streak again.
	spaceRefusalStreakGap = time.Hour
)

type spaceRefusal struct {
	Version int    `json:"version"`
	Host    string `json:"host"`
	Code    string `json:"code"`
	Message string `json:"message"`
	// Size is the smallest put refused in this hold: a smaller one may still fit, so it is asked.
	Size   int64  `json:"size"`
	At     string `json:"at"`
	Until  string `json:"until"`
	Streak int    `json:"streak"`
}

func spaceRefusalPath(home, space string) (string, error) {
	if !spaceNameRE.MatchString(space) {
		return "", fmt.Errorf("not a space name: %q", space)
	}
	return filepath.Join(home, ".termag", "spaces", ".refused", space+".json"), nil
}

func readSpaceRefusal(home, space string) *spaceRefusal {
	p, err := spaceRefusalPath(home, space)
	if err != nil {
		return nil
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	var r spaceRefusal
	if json.Unmarshal(b, &r) != nil || r.Version != 1 {
		return nil
	}
	return &r
}

// spaceRefusalHold is how long the n-th refusal in a row is held: base·2^(n-1), at most the cap.
func spaceRefusalHold(streak int) time.Duration {
	d := spaceRefusalBaseHold
	for i := 1; i < streak && d < spaceRefusalMaxHold; i++ {
		d *= 2
	}
	if d > spaceRefusalMaxHold {
		d = spaceRefusalMaxHold
	}
	return d
}

// heldRefusal is the refusal still held for a put of size bytes to space on host, as the error to
// return without a request, or nil when the put should go to the orchestrator.
func heldRefusal(home, host, space string, size int64, now time.Time) *CliError {
	r := readSpaceRefusal(home, space)
	if r == nil || r.Host != host || size < r.Size {
		return nil
	}
	until, err := time.Parse(time.RFC3339, r.Until)
	if err != nil || !now.Before(until) {
		return nil
	}
	p, _ := spaceRefusalPath(home, space)
	msg := fmt.Sprintf("%s (refused %d time(s) in a row, last at %s; this machine won't ask again until %s, or delete %s to ask now)",
		r.Message, r.Streak, r.At, r.Until, p)
	return &CliError{Code: "refused", Status: 413, Message: msg, Body: map[string]any{"error": r.Message, "code": r.Code}}
}

// rememberRefusal records a quota refusal of a size-byte put; errors are ignored (the hold is an optimisation).
func rememberRefusal(home, host, space string, size int64, ce *CliError, now time.Time) {
	p, err := spaceRefusalPath(home, space)
	if err != nil {
		return
	}
	streak := 1
	if prev := readSpaceRefusal(home, space); prev != nil && prev.Host == host {
		if at, err := time.Parse(time.RFC3339, prev.At); err == nil && now.Sub(at) < spaceRefusalStreakGap {
			streak = prev.Streak + 1
			// Inside the same hold, a second refusal says the smaller size that was refused is over
			// quota too, so the smaller cutoff stays. Once the hold ran out, quota may have been
			// freed (a sweep recounts usage): the new refusal says only that this size doesn't fit,
			// so a smaller put is asked again instead of being refused at a stale size.
			if until, err := time.Parse(time.RFC3339, prev.Until); err == nil && now.Before(until) && prev.Size < size {
				size = prev.Size
			}
		}
	}
	msg := ce.BodyString("error")
	if msg == "" {
		msg = ce.Message
	}
	r := spaceRefusal{Version: 1, Host: host, Code: ce.BodyString("code"), Message: msg, Size: size,
		At: now.UTC().Format(time.RFC3339), Until: now.Add(spaceRefusalHold(streak)).UTC().Format(time.RFC3339), Streak: streak}
	b, _ := json.Marshal(r)
	if os.MkdirAll(filepath.Dir(p), 0o700) != nil {
		return
	}
	f, err := os.CreateTemp(filepath.Dir(p), space+".*.tmp")
	if err != nil {
		return
	}
	_, werr := f.Write(b)
	if cerr := f.Close(); werr != nil || cerr != nil || os.Rename(f.Name(), p) != nil {
		_ = os.Remove(f.Name())
	}
}

// forgetRefusal clears a space's held refusal after a put to it went through.
func forgetRefusal(home, space string) {
	if p, err := spaceRefusalPath(home, space); err == nil {
		_ = os.Remove(p)
	}
}
