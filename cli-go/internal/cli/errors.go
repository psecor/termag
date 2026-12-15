package cli

import "fmt"

// Exit codes are part of the CLI's contract with scripts and agents (cli/src/errors.ts).
const (
	ExitOK        = 0
	ExitFailed    = 1
	ExitUsage     = 2
	ExitNotFound  = 3
	ExitAuth      = 4
	ExitTimeout   = 5
	ExitChanged   = 6 // a conditional write lost
	ExitRefused   = 7 // refused until a person acts: retrying won't help (413 quota_exceeded)
	ExitThrottled = 8 // rate-limited (429 rate_limited): retry only with backoff
)

var exitFor = map[string]int{
	"failed":          ExitFailed,
	"usage":           ExitUsage,
	"not_found":       ExitNotFound,
	"auth_required":   ExitAuth,
	"timeout":         ExitTimeout,
	"unreachable":     ExitFailed,
	"not_cli_enabled": ExitFailed,
	"edge_auth":       ExitFailed,
	"conflict":        ExitFailed,
	"forbidden":       ExitFailed,
	"precondition":    ExitFailed,
	"changed":         ExitChanged,
	"refused":         ExitRefused,
	"throttled":       ExitThrottled,
}

// CliError is a failure with a one-line, user-facing reason. Never put a token in Message.
type CliError struct {
	Code    string
	Message string
	// Status is the HTTP status when the orchestrator (or its edge) answered; Body its decoded JSON error.
	Status int
	Body   map[string]any
	// RawBody is the error body as sent, for callers that decode more of it.
	RawBody []byte
	// RetryAfter is the answer's Retry-After header as sent, or "".
	RetryAfter string
	// Landed: a space put's bytes reached storage before this (throttled) confirm failed.
	Landed bool
}

func (e *CliError) Error() string { return e.Message }

// ExitCode is the process exit code the error maps to.
func (e *CliError) ExitCode() int {
	if c, ok := exitFor[e.Code]; ok {
		return c
	}
	return ExitFailed
}

func newErr(code, message string) *CliError { return &CliError{Code: code, Message: message} }

func usageError(message string) *CliError { return newErr("usage", message) }

// BodyString is a string field of the error body, or "".
func (e *CliError) BodyString(key string) string {
	if e.Body == nil {
		return ""
	}
	s, _ := e.Body[key].(string)
	return s
}

// refusedHints is what a person has to do about each API code that maps to refused (exit 7).
var refusedHints = map[string]string{
	"file_too_large": "a space file is at most 5 GiB: putting the same file again is refused again; split or compress it first",
	"quota_exceeded": "the space stays full until a space owner frees its history or its quota is raised (`termag space rm` frees nothing: old versions count); a put hours later can succeed only if expired upload reservations free room",
}

// RetryGuidance is the line that follows the message of a refused (exit 7) or throttled (exit 8)
// error on stderr, for the agents and scripts that read it: it names the API's error code and
// `retry: never` or `retry: backoff`, and is the last line the CLI prints (cli/src/errors.ts
// retryGuidance, word for word). "" for every other error.
func (e *CliError) RetryGuidance() string {
	api := e.BodyString("code")
	switch e.Code {
	case "refused":
		hint, ok := refusedHints[api]
		if !ok {
			hint = "not until a person acts on it"
		}
		return fmt.Sprintf("retrying will not help (error: %s, retry: never) — %s", api, hint)
	case "throttled":
		wait := "wait"
		if e.RetryAfter != "" {
			wait = "wait at least " + e.RetryAfter + " s (the server's Retry-After)"
			if !allDigits(e.RetryAfter) {
				wait = "wait until " + e.RetryAfter + " (the server's Retry-After)"
			}
		}
		if e.Landed {
			// The bytes are in storage; only recording them was throttled. A second put adds another version.
			return fmt.Sprintf("rate-limited after the file reached storage (error: %s, retry: backoff) — it is probably stored already: check with `termag space ls` before putting it again (another put adds a version, which counts toward the quota); only if it's missing, %s, then retry with backoff", api, wait)
		}
		return fmt.Sprintf("rate-limited; retry only with backoff (error: %s, retry: backoff) — %s, then retry with exponential backoff and jitter, never in a tight loop", api, wait)
	}
	return ""
}

// RetryPolicy is "never" for refused, "backoff" for throttled, else "".
func (e *CliError) RetryPolicy() string {
	switch e.Code {
	case "refused":
		return "never"
	case "throttled":
		return "backoff"
	}
	return ""
}

func allDigits(s string) bool {
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return s != ""
}
