package cli

import (
	"math"
	"testing"
)

// jsNumberOf is Number(s): the values here are what Node prints for each (node -e 'Number(s)').
func TestJSNumberOfMatchesNumber(t *testing.T) {
	nan := math.NaN()
	for _, tc := range []struct {
		in   string
		want float64
	}{
		{"", 0}, {"  ", 0}, {"300", 300}, {" 1.5 ", 1.5}, {".5", 0.5}, {"5.", 5}, {"1e3", 1000}, {"+7", 7}, {"-7", -7},
		{"0x1F", 31}, {"0XfF", 255}, {"0x", nan}, {"0x_1", nan}, {"0xK", nan}, {"-0x1", nan},
		{"0o454", 300}, {"0O17", 15}, {"0o", nan}, {"0o8", nan}, {"0o1_0", nan}, {"-0o1", nan},
		{"0b101", 5}, {"0B11", 3}, {" 0b11 ", 3}, {"0b", nan}, {"0B2", nan}, {"+0b1", nan},
		{"Infinity", math.Inf(1)}, {"-Infinity", math.Inf(-1)}, {"1_000", nan}, {"12px", nan},
	} {
		got := jsNumberOf(tc.in)
		if math.IsNaN(tc.want) {
			if !math.IsNaN(got) {
				t.Errorf("Number(%q) = NaN, got %v", tc.in, got)
			}
		} else if got != tc.want {
			t.Errorf("Number(%q) = %v, got %v", tc.in, tc.want, got)
		}
	}
}
