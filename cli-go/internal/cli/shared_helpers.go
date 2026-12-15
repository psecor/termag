package cli

// Helpers the commands share. On canonical they live beside the company-app
// commands (webapp*.go, releases.go), which this tree leaves out.

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var escapeSeqRE = regexp.MustCompile("\x1b\\[[0-?]*[ -/]*[@-~]")

// formEscape is application/x-www-form-urlencoded as URLSearchParams writes it.
func formEscape(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '*', c == '-', c == '.', c == '_':
			b.WriteByte(c)
		case c == ' ':
			b.WriteByte('+')
		default:
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// query is URLSearchParams of these pairs, in order.
func query(pairs ...string) string {
	parts := make([]string, 0, len(pairs)/2)
	for i := 0; i+1 < len(pairs); i += 2 {
		parts = append(parts, formEscape(pairs[i])+"="+formEscape(pairs[i+1]))
	}
	return strings.Join(parts, "&")
}

// relAgo is ago(): "40s ago", "5m ago", "3h ago", "2d ago"; "-" for none.
func relAgo(iso *string, now time.Time) string {
	if iso == nil || *iso == "" {
		return "-"
	}
	t, ok := parseJSDate(*iso)
	if !ok {
		return "-"
	}
	s := int64(math.Max(0, jsRound(float64(now.Sub(t))/float64(time.Second))))
	switch {
	case s < 90:
		return fmt.Sprintf("%ds ago", s)
	case s < 3600:
		return fmt.Sprintf("%dm ago", s/60)
	case s < 36*3600:
		return fmt.Sprintf("%dh ago", int64(jsRound(float64(s)/3600)))
	}
	return fmt.Sprintf("%dd ago", int64(jsRound(float64(s)/86400)))
}

// confirmOrRefuse is lifecycle.ts's: --yes, else a yes on the terminal, else a usage error.
func confirmOrRefuse(c *Ctx, a *ParsedArgs, question string) error {
	if a.Yes {
		return nil
	}
	if !c.Interactive || c.Confirm == nil {
		return usageError(strings.TrimSuffix(question, "?") + ": pass --yes to confirm when no terminal is attached")
	}
	if !c.Confirm(question + " [y/N] ") {
		return newErr("failed", "Cancelled")
	}
	return nil
}

// printable is box text made safe for this terminal: escape sequences dropped, other control
// characters shown as `?`, and cut to max UTF-16 units (Node's length), with an ellipsis.
func printable(text string, max int) string {
	clean := escapeSeqRE.ReplaceAllString(text, "")
	clean = strings.Map(func(r rune) rune {
		switch {
		case r == '\t':
			return ' '
		case r <= 0x1f, r >= 0x7f && r <= 0x9f:
			return '?'
		}
		return r
	}, clean)
	if jsLen(clean) > max {
		return jsSliceUnits(clean, max) + "…"
	}
	return clean
}

// jsNumberString is Number#toString for a finite number: the shortest digits that round-trip, in
// fixed notation from 1e-7 up to 1e21 and in exponent notation (`1e+21`, `1.5e-7`) outside it.
func jsNumberString(f float64) string {
	if f == 0 {
		return "0"
	}
	a := math.Abs(f)
	if a >= 1e21 || a < 1e-6 {
		s := strconv.FormatFloat(f, 'e', -1, 64)
		mant, exp, _ := strings.Cut(s, "e")
		sign := exp[0]
		exp = strings.TrimLeft(exp[1:], "0")
		return mant + "e" + string(sign) + exp
	}
	return strconv.FormatFloat(f, 'f', -1, 64)
}

// encodeURIComponent is JS's.
func encodeURIComponent(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', strings.IndexByte("-_.!~*'()", c) >= 0:
			b.WriteByte(c)
		default:
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}
