package cli

import (
	"strings"
	"testing"
)

// jsLowerCase is String#toLowerCase: the wants here are what Node prints for each
// (node -e 'console.log(s.toLowerCase())'), Final_Sigma and İ's combining dot included.
func TestJSLowerCaseMatchesToLowerCase(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"ΣΤΌΧΟΣ", "στόχος"},
		{"AΣ@example.com", "aς@example.com"},
		{"Σ", "σ"},
		{"ΑΣ.", "ας."},
		{"ΑΣΑ", "ασα"},
		{"ΑΣ'Α", "ασ'α"},
		{"HAİKU", "hai̇ku"},
		{"ΟΔΟΣ ΟΔΟΣ", "οδος οδος"},
		{"Σ.Σ", "σ.ς"},
		{"ΑΣ́", "ας́"},
		{"ẞ", "ß"},
		{"ǅ", "ǆ"},
		{"ΑΣ1", "ας1"},
		{"HAIKU", "haiku"},
	} {
		if got := jsLowerCase(tc.in); got != tc.want {
			t.Errorf("jsLowerCase(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// Final_Sigma needs the rune after the sigma: x/text's Caser.String chunks its input at ~128
// bytes, and a word-final Σ at a chunk edge used to come out σ. Every alignment must give ς.
func TestJSLowerCaseFinalSigmaAtChunkEdges(t *testing.T) {
	for pad := 118; pad <= 140; pad++ {
		p := strings.Repeat("x", pad)
		// A word-final Σ (end of input, or before a space) is ς; one followed by a letter is σ.
		for in, wantTail := range map[string]string{
			p + "Σ":    "ς",
			p + "ΑΣ":   "ς",
			p + "Σ ab": "ς ab",
			p + "Σab":  "σab",
		} {
			if out := jsLowerCase(in); !strings.HasSuffix(out, wantTail) {
				t.Errorf("pad %d: %q ends %q, want %q", pad, in, out[max(0, len(out)-8):], wantTail)
			}
		}
	}
}
