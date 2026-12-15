package cli

import (
	"reflect"
	"testing"
)

// Behind a box's launcher (TERMAG_CLI_GO_LAUNCHER=1), a line this binary's command table can't
// parse goes to the checkout's Node CLI, whose table may be newer: a command or an option added
// since the binary was built must not fail as unknown. A line Go parses still runs in Go.
func TestBehindTheLauncherAParseErrorRunsInNode(t *testing.T) {
	var got []string
	FallbackHook = func(argv []string) int { got = argv; return 42 }
	defer func() { FallbackHook = nil }()
	c, _, errb := testCtx(t)
	c.Env["TERMAG_CLI_GO_LAUNCHER"] = "1"
	for _, argv := range [][]string{
		{"a-command-added-after-this-build", "--x"},
		{"whoami", "--an-option-added-after-this-build"},
		{"box", "list", "--json", "--bogus"},
	} {
		got = nil
		if code := Run(argv, c); code != 42 || !reflect.DeepEqual(got, argv) {
			t.Errorf("%v: exit %d, handed Node %v", argv, code, got)
		}
	}
	if errb.Len() != 0 {
		t.Errorf("Go reported something itself: %q", errb.String())
	}
	got = nil
	if code := Run([]string{"--version"}, c); code != 0 || got != nil {
		t.Errorf("--version: exit %d, handed Node %v", code, got)
	}
}
