package cli

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// portedList is the commands the Go binary runs itself, one per line: the handlers table (run.go
// and each command file's register). A contributor changing a command in cli/ reads it to know
// whether the change also needs a hand-port into Go (AGENTS.md, gotcha cli-go-generated-and-ported).
const portedList = "../../ported.txt"

const portedHeader = "# Commands the Go CLI (cli-go/) runs itself; every other command runs in the Node CLI (cli/).\n" +
	"# A cli/ change to one of these needs the same change in cli-go/internal/cli. Checked by\n" +
	"# TestPortedListIsCurrent; `make -C cli-go generate` rewrites it.\n"

func portedText() string {
	names := make([]string, 0, len(handlers))
	for name := range handlers {
		names = append(names, name)
	}
	sort.Strings(names)
	return portedHeader + strings.Join(names, "\n") + "\n"
}

// TestPortedListIsCurrent fails when ported.txt doesn't list exactly the handlers.
// TERMAG_UPDATE_PORTED=1 (make generate) writes it instead.
func TestPortedListIsCurrent(t *testing.T) {
	want := portedText()
	if os.Getenv("TERMAG_UPDATE_PORTED") == "1" {
		if err := os.WriteFile(portedList, []byte(want), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	got, err := os.ReadFile(portedList)
	if err != nil || string(got) != want {
		t.Errorf("%s does not list the Go handlers. %s", filepath.ToSlash(filepath.Join("cli-go", "ported.txt")),
			"Fix, from the repo root: make -C cli-go generate && git add cli-go/ported.txt")
	}
}
