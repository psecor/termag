package cli

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

// The exit-code contract (cli/src/errors.ts EXIT_FOR): every error code and its exit, the new
// refused (7) and throttled (8) included, and everything else exactly as before.
func TestExitCodeTable(t *testing.T) {
	want := map[string]int{
		"failed": 1, "unreachable": 1, "not_cli_enabled": 1, "edge_auth": 1, "conflict": 1, "forbidden": 1, "precondition": 1,
		"usage": 2, "not_found": 3, "auth_required": 4, "timeout": 5, "changed": 6,
		"refused": 7, "throttled": 8,
		"something_new": 1,
	}
	for code, exit := range want {
		if got := newErr(code, "x").ExitCode(); got != exit {
			t.Errorf("%s: exit %d, want %d", code, got, exit)
		}
	}
	if len(exitFor) != len(want)-1 {
		t.Errorf("exitFor has %d codes, the table %d: pin the new one here", len(exitFor), len(want)-1)
	}
}

func TestRetryGuidance(t *testing.T) {
	cases := []struct {
		err  *CliError
		want string
	}{
		{&CliError{Code: "refused", Body: map[string]any{"code": "quota_exceeded"}},
			"retrying will not help (error: quota_exceeded, retry: never) — the space stays full until a space owner frees its history or its quota is raised (`termag space rm` frees nothing: old versions count); a put hours later can succeed only if expired upload reservations free room"},
		{&CliError{Code: "refused", Body: map[string]any{"code": "other"}},
			"retrying will not help (error: other, retry: never) — not until a person acts on it"},
		{&CliError{Code: "throttled", Body: map[string]any{"code": "rate_limited"}},
			"rate-limited; retry only with backoff (error: rate_limited, retry: backoff) — wait, then retry with exponential backoff and jitter, never in a tight loop"},
		{&CliError{Code: "throttled", Body: map[string]any{"code": "rate_limited"}, RetryAfter: "600"},
			"rate-limited; retry only with backoff (error: rate_limited, retry: backoff) — wait at least 600 s (the server's Retry-After), then retry with exponential backoff and jitter, never in a tight loop"},
		{&CliError{Code: "throttled", Body: map[string]any{"code": "rate_limited"}, RetryAfter: "Wed, 25 Nov 2026 10:00:00 GMT"},
			"rate-limited; retry only with backoff (error: rate_limited, retry: backoff) — wait until Wed, 25 Nov 2026 10:00:00 GMT (the server's Retry-After), then retry with exponential backoff and jitter, never in a tight loop"},
		{&CliError{Code: "throttled", Body: map[string]any{"code": "rate_limited"}, RetryAfter: "5", Landed: true}, "rate-limited after the file reached storage (error: rate_limited, retry: backoff) — it is probably stored already: check with `termag space ls` before putting it again (another put adds a version, which counts toward the quota); only if it's missing, wait at least 5 s (the server's Retry-After), then retry with backoff"},
		{&CliError{Code: "refused", Body: map[string]any{"code": "file_too_large"}},
			"retrying will not help (error: file_too_large, retry: never) — a space file is at most 5 GiB: putting the same file again is refused again; split or compress it first"},
		{&CliError{Code: "failed", Body: map[string]any{"code": "move_too_large"}}, ""},
		{&CliError{Code: "not_found"}, ""},
	}
	for _, tc := range cases {
		if got := tc.err.RetryGuidance(); got != tc.want {
			t.Errorf("%s/%v:\n got %q\nwant %q", tc.err.Code, tc.err.Body, got, tc.want)
		}
	}
}

// A 429 rate_limited carries its Retry-After; the text ends with the guidance line, --json has its fields.
func TestThrottledCarriesRetryAfter(t *testing.T) {
	srv, _ := fakeOrchestrator(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Retry-After", " 600 ")
		w.WriteHeader(429)
		w.Write([]byte(`{"error":"At most 10 bug reports an hour","code":"rate_limited"}`))
	})
	api := &Api{Host: srv.URL, Token: "t", Client: newHTTPClient(nil)}
	ce, _ := api.Request(nil, "GET", "/x", nil, nil).(*CliError)
	if ce == nil || ce.Code != "throttled" || ce.RetryAfter != "600" || ce.ExitCode() != 8 {
		t.Fatalf("got %+v", ce)
	}
	var b strings.Builder
	c := &Ctx{Err: func(s string) { b.WriteString(s + "\n") }}
	reportError(c, ce, false)
	lines := strings.Split(strings.TrimSuffix(b.String(), "\n"), "\n")
	if len(lines) != 2 || lines[0] != "termag: At most 10 bug reports an hour" || !strings.Contains(lines[1], "error: rate_limited") || !strings.Contains(lines[1], "retry: backoff") {
		t.Fatalf("text: %q", b.String())
	}
	b.Reset()
	reportError(c, ce, true)
	if b.String() != `{"error":{"code":"throttled","message":"At most 10 bug reports an hour","apiCode":"rate_limited","retry":"backoff","retryAfter":"600"}}`+"\n" {
		t.Fatalf("json: %q", b.String())
	}
	b.Reset()
	reportError(c, newErr("not_found", "No file x in team"), false)
	if b.String() != "termag: No file x in team\n" {
		t.Fatalf("others are unchanged: %q", b.String())
	}
}

// withRetry retries a throttled answer like a plain failure, and a last one stays throttled (exit 8);
// a refusal is never retried.
func TestWithRetryThrottledAndRefused(t *testing.T) {
	c := &Ctx{Sleep: func(time.Duration) {}}
	calls := 0
	_, err := withRetry(c, "download team:a", func() (int, error) {
		calls++
		return 0, &CliError{Code: "throttled", Message: "slow down", Status: 429, Body: map[string]any{"code": "rate_limited"}, RetryAfter: "5"}
	})
	ce, _ := err.(*CliError)
	if calls != transferRetries || ce == nil || ce.Code != "throttled" || ce.Message != "download team:a: slow down" || ce.RetryAfter != "5" || ce.ExitCode() != 8 {
		t.Fatalf("throttled: %d calls, %+v", calls, ce)
	}
	calls = 0
	_, err = withRetry(c, "upload", func() (int, error) {
		calls++
		return 0, &CliError{Code: "refused", Message: "full", Body: map[string]any{"code": "quota_exceeded"}}
	})
	if ce, _ := err.(*CliError); calls != 1 || ce == nil || ce.ExitCode() != 7 || ce.Message != "full" {
		t.Fatalf("refused: %d calls, %+v", calls, err)
	}
}
