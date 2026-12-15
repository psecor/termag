package cli

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// An update fixture: a bare origin with two commits and a checkout of it one commit behind, so
// `git pull --ff-only` has something to bring in. Its cli/install.sh only
// records its arguments in install.log, prints a line, and exits with the code in its .exit file.
// Commits have fixed dates and authors, so two fixtures have the same SHAs (git's pull output).
type updateFixture struct {
	dir, checkout string
}

const updateStubInstaller = `#!/bin/sh
here=$(cd "$(dirname "$0")/.." && pwd)
echo "$(basename "$(dirname "$0")")/install.sh $*" >> "$here/install.log"
echo "stub installer ran"
code=0
[ -f "$0.exit" ] && code=$(cat "$0.exit")
exit $code
`

func updateGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@example.com", "GIT_COMMITTER_NAME=t",
		"GIT_COMMITTER_EMAIL=t@example.com", "GIT_AUTHOR_DATE=2026-11-01T00:00:00Z", "GIT_COMMITTER_DATE=2026-11-01T00:00:00Z",
		"GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func newUpdateFixture(t *testing.T) updateFixture {
	t.Helper()
	dir := t.TempDir()
	origin, seed, checkout := filepath.Join(dir, "origin.git"), filepath.Join(dir, "seed"), filepath.Join(dir, "termag")
	if err := os.MkdirAll(filepath.Join(seed, "cli"), 0o755); err != nil {
		t.Fatal(err)
	}
	updateGit(t, dir, "init", "-q", "--bare", "-b", "main", origin)
	updateGit(t, dir, "init", "-q", "-b", "main", seed)
	write := func(rel, body string, mode os.FileMode) {
		p := filepath.Join(seed, rel)
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(body), mode); err != nil {
			t.Fatal(err)
		}
	}
	write("cli/install.sh", updateStubInstaller, 0o755)
	write(".gitignore", "install.log\n*.exit\n", 0o644)
	updateGit(t, seed, "add", "-A")
	updateGit(t, seed, "commit", "-q", "-m", "one")
	write("NEWS", "two\n", 0o644)
	updateGit(t, seed, "add", "-A")
	updateGit(t, seed, "commit", "-q", "-m", "two")
	updateGit(t, seed, "push", "-q", origin, "main")
	updateGit(t, dir, "clone", "-q", origin, checkout)
	updateGit(t, checkout, "reset", "-q", "--hard", "HEAD~1")
	return updateFixture{dir, checkout}
}

func (f updateFixture) log(t *testing.T) string {
	b, _ := os.ReadFile(filepath.Join(f.checkout, "install.log"))
	return strings.ReplaceAll(string(b), f.dir, "DIR")
}

func (f updateFixture) head(t *testing.T) string {
	return updateGit(t, f.checkout, "log", "-1", "--format=%s")
}

// updateCase is one scenario: how to shape the fixture, the environment, and the command line.
type updateCase struct {
	name    string
	setup   func(t *testing.T, f updateFixture)
	nodeDir bool // node on PATH
	bin     bool // TERMAG_CLI_BIN set
	// binPath: TERMAG_CLI_BIN as this path under the fixture's directory, as given (not cleaned).
	binPath string
	// linkedNode: the launcher's pinned Node (TERMAG_CLI_NODE) is a symlink to the real one, in a
	// directory with no npm beside it; the installers must get the real executable, as Node's
	// process.execPath is.
	linkedNode bool
	argv       []string
}

var updateCases = []updateCase{
	{name: "pull and install", argv: []string{"update"}, nodeDir: true},
	{name: "json", argv: []string{"update", "--json"}, nodeDir: true},
	{name: "no pull", argv: []string{"update", "--no-pull", "--json"}, nodeDir: true},
	{name: "into the launcher's directory", argv: []string{"update"}, nodeDir: true, bin: true},
	{name: "pins the running node when PATH has none", argv: []string{"update", "--json"}},
	{name: "another branch", argv: []string{"update", "--json"}, nodeDir: true, setup: func(t *testing.T, f updateFixture) {
		updateGit(t, f.checkout, "checkout", "-q", "-b", "zane/cli-m1", "--track", "origin/main")
		updateGit(t, f.checkout, "reset", "-q", "--hard", "HEAD~1")
	}},
	{name: "detached", argv: []string{"update"}, nodeDir: true, setup: func(t *testing.T, f updateFixture) {
		updateGit(t, f.checkout, "checkout", "-q", "--detach")
	}},
	{name: "detached with no pull", argv: []string{"update", "--no-pull"}, nodeDir: true, setup: func(t *testing.T, f updateFixture) {
		updateGit(t, f.checkout, "checkout", "-q", "--detach")
	}},
	{name: "no installer", argv: []string{"update", "--json"}, nodeDir: true, setup: func(t *testing.T, f updateFixture) {
		_ = os.Remove(filepath.Join(f.checkout, "cli", "install.sh"))
	}},
	{name: "installer fails", argv: []string{"update"}, nodeDir: true, bin: true, setup: func(t *testing.T, f updateFixture) {
		_ = os.WriteFile(filepath.Join(f.checkout, "cli", "install.sh.exit"), []byte("3"), 0o644)
	}},
	{name: "pull fails", argv: []string{"update", "--json"}, nodeDir: true, setup: func(t *testing.T, f updateFixture) {
		// A local commit the remote doesn't have: not a fast-forward.
		_ = os.WriteFile(filepath.Join(f.checkout, "LOCAL"), []byte("x"), 0o644)
		updateGit(t, f.checkout, "add", "LOCAL")
		updateGit(t, f.checkout, "commit", "-q", "-m", "local")
	}},
	{name: "not writable", argv: []string{"update"}, nodeDir: true, setup: func(t *testing.T, f updateFixture) {
		_ = os.Chmod(filepath.Join(f.checkout, "cli"), 0o555)
		t.Cleanup(func() { _ = os.Chmod(filepath.Join(f.checkout, "cli"), 0o755) })
	}},
	{name: "pins the real node behind a symlinked launcher node", argv: []string{"update", "--json"}, linkedNode: true},
	{name: "the launcher's directory as given, .. after a symlink kept", argv: []string{"update"}, nodeDir: true,
		binPath: "tools/current/../bin/termag", setup: func(t *testing.T, f updateFixture) {
			// current -> opt/v2, so current/../bin is opt/bin on disk, not tools/bin.
			for _, d := range []string{"tools", "opt/v2", "opt/bin"} {
				_ = os.MkdirAll(filepath.Join(f.dir, d), 0o755)
			}
			if err := os.Symlink(filepath.Join(f.dir, "opt", "v2"), filepath.Join(f.dir, "tools", "current")); err != nil {
				t.Fatal(err)
			}
		}},
	{name: "too many arguments", argv: []string{"update", "now"}, nodeDir: true},
}

// updateNode is the Node that runs the Node CLI, resolved, as its process.execPath is.
func updateNode(t *testing.T) string {
	n, err := exec.LookPath("node")
	if err != nil {
		t.Skip("no node")
	}
	r, err := filepath.EvalSymlinks(n)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// updatePathTools is the only directory on a case's PATH (with node's, below, when the case has
// node on PATH): links to the programs the CLIs and the stub installers run, so a node, bun or npm
// in /usr/bin or /bin can never stand in for the runtime a case pins.
var updatePathTools = []string{"sh", "git", "dirname", "basename", "cat"}

func updateEnv(t *testing.T, f updateFixture, tc updateCase, node string) map[string]string {
	link := func(dir, name, target string) {
		_ = os.MkdirAll(dir, 0o755)
		if err := os.Symlink(target, filepath.Join(dir, name)); err != nil && !os.IsExist(err) {
			t.Fatal(err)
		}
	}
	tools := filepath.Join(f.dir, "path-tools")
	for _, name := range updatePathTools {
		target, err := exec.LookPath(name)
		if err != nil {
			t.Fatalf("%s is not on PATH: %v", name, err)
		}
		link(tools, name, target)
	}
	path := tools
	if tc.nodeDir {
		nodeDir := filepath.Join(f.dir, "path-node")
		link(nodeDir, "node", node)
		path = nodeDir + ":" + path
	}
	pinned := node
	if tc.linkedNode {
		pinned = filepath.Join(f.dir, "launcher-node", "node")
		link(filepath.Dir(pinned), "node", node)
	}
	env := map[string]string{"HOME": f.dir, "PATH": path, "TERMAG_CLI_CHECKOUT": f.checkout, "TERMAG_TELEMETRY": "0",
		"TERMAG_CLI_NODE": pinned, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_SYSTEM": "/dev/null"}
	if tc.bin {
		env["TERMAG_CLI_BIN"] = filepath.Join(f.dir, "bin", "termag")
	}
	if tc.binPath != "" {
		env["TERMAG_CLI_BIN"] = f.dir + "/" + tc.binPath
	}
	return env
}

// Node and Go run each scenario on fixtures of their own and must print the same (fixture paths
// aside), exit the same, run the same installers with the same arguments, and leave the checkout
// at the same commit.
func TestUpdateMatchesNode(t *testing.T) {
	nodeCLI := fwdNodeCLI(t)
	node := updateNode(t)
	goBin := fwdGoBinary(t)
	for _, tc := range updateCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var got [2]string
			for i, argv := range [][]string{{node, nodeCLI[1]}, {goBin}} {
				f := newUpdateFixture(t)
				if tc.setup != nil {
					tc.setup(t, f)
				}
				cmd := exec.Command(argv[0], append(argv[1:], tc.argv...)...)
				for k, v := range updateEnv(t, f, tc, node) {
					cmd.Env = append(cmd.Env, k+"="+v)
				}
				var o, e bytes.Buffer
				cmd.Stdout, cmd.Stderr = &o, &e
				err := cmd.Run()
				code := 0
				if ee, ok := err.(*exec.ExitError); ok {
					code = ee.ExitCode()
				} else if err != nil {
					t.Fatal(err)
				}
				norm := func(s string) string { return strings.ReplaceAll(s, f.dir, "DIR") }
				got[i] = fmt.Sprintf("exit %d\n%s--\n%s--\n%s--\nhead %s", code, norm(o.String()), norm(e.String()), f.log(t), f.head(t))
			}
			if got[0] != got[1] {
				t.Errorf("Node:\n%s\nGo:\n%s", got[0], got[1])
			}
		})
	}
}

// Pinned in-process, with the real git and the stub installers (no Node CLI needed).
func TestUpdateCommand(t *testing.T) {
	node := updateNode(t)
	want := map[string]struct {
		code          int
		out, err, log string
		head          string
	}{
		"pull and install":              {0, "", "", "cli/install.sh \n", "two"},
		"json":                          {0, `{"updated":true,"checkout":"DIR/termag","pulled":true,"branch":"main"}` + "\n", "", "cli/install.sh \n", "two"},
		"no pull":                       {0, `{"updated":true,"checkout":"DIR/termag","pulled":false,"branch":null}` + "\n", "", "cli/install.sh \n", "one"},
		"into the launcher's directory": {0, "", "", "cli/install.sh --bin-dir DIR/bin\n", "two"},
		"pins the running node when PATH has none": {0, `{"updated":true,"checkout":"DIR/termag","pulled":true,"branch":"main"}` + "\n", "", "cli/install.sh --node NODE\n", "two"},
		"another branch": {0, `{"updated":true,"checkout":"DIR/termag","pulled":true,"branch":"zane/cli-m1"}` + "\n",
			"termag update: warning: DIR/termag is on branch `zane/cli-m1`, not `main`; pulling `zane/cli-m1`\n", "cli/install.sh \n", "two"},
		"detached":              {1, "", "termag: DIR/termag is not on a branch (detached HEAD); check one out, or run `termag update --no-pull`\n", "", "one"},
		"detached with no pull": {0, "", "", "cli/install.sh \n", "one"},
		"no installer":          {1, "", `{"error":{"code":"failed","message":"DIR/termag has no cli/install.sh; update it with ` + "`git pull`" + ` and run ` + "`make install-cli`" + ` there"}}` + "\n", "", "one"},
		"installer fails":       {1, "", "termag: `sh DIR/termag/cli/install.sh --bin-dir DIR/bin` exited 3\n", "cli/install.sh --bin-dir DIR/bin\n", "two"},
		"pull fails":            {1, "", `{"error":{"code":"failed","message":"` + "`git -C DIR/termag pull --ff-only`" + ` exited 128"}}` + "\n", "", "local"},
		"not writable":          {1, "", "termag: DIR/termag is not writable by you; on a box that means the image owns it and updates it\n", "", "one"},
		"pins the real node behind a symlinked launcher node":        {0, `{"updated":true,"checkout":"DIR/termag","pulled":true,"branch":"main"}` + "\n", "", "cli/install.sh --node NODE\n", "two"},
		"the launcher's directory as given, .. after a symlink kept": {0, "", "", "cli/install.sh --bin-dir DIR/tools/current/../bin\n", "two"},
		"too many arguments": {2, "", "termag: Too many arguments. Usage: termag update [--no-pull]\n", "", "one"},
	}
	if os.Geteuid() == 0 {
		delete(want, "not writable") // root writes anywhere
	}
	defer func() { updateStderr = os.Stderr }()
	for _, tc := range updateCases {
		w, ok := want[tc.name]
		if !ok {
			continue
		}
		t.Run(tc.name, func(t *testing.T) {
			f := newUpdateFixture(t)
			if tc.setup != nil {
				tc.setup(t, f)
			}
			c, out, errb := testCtx(t)
			c.Env = updateEnv(t, f, tc, node)
			var children bytes.Buffer
			updateStderr = &children
			// git runs with the fixture's environment, as a child of the real CLI would.
			for _, k := range []string{"PATH", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "HOME"} {
				t.Setenv(k, c.Env[k])
			}
			code := Run(tc.argv, c)
			norm := func(s string) string { return strings.ReplaceAll(strings.ReplaceAll(s, f.dir, "DIR"), node, "NODE") }
			if code != w.code || norm(out.String()) != w.out || norm(errb.String()) != w.err {
				t.Errorf("exit %d, stdout %q, stderr %q", code, norm(out.String()), norm(errb.String()))
			}
			if got := norm(f.log(t)); got != w.log {
				t.Errorf("installers ran %q, want %q", got, w.log)
			}
			if got := f.head(t); got != w.head {
				t.Errorf("checkout at %q, want %q", got, w.head)
			}
			if w.log != "" && !strings.Contains(children.String(), "stub installer ran") {
				t.Errorf("the installer's output did not reach stderr: %q", children.String())
			}
		})
	}
}

func TestUpdatePlanHelpers(t *testing.T) {
	// What node:path's posix.dirname gives for each (node -p).
	for in, want := range map[string]string{"/a/b/": "/a", "/a/b": "/a", "termag": ".", "/termag": "/", "/": "/", "a//b//": "a/", "": ".",
		"//": "/", "//a": "//", "///a": "//", "/home/me/tools/current/../bin/termag": "/home/me/tools/current/../bin", "./x": ".", "../x/": "..",
		"a/./b": "a/.", "x//": "."} {
		if got := updateDirname(in); got != want {
			t.Errorf("dirname(%q) = %q, want %q", in, got, want)
		}
	}
	exists := func(p string) bool { return p == "/opt/homebrew/bin/bun" }
	if got := updateRuntimeOnPath(map[string]string{"PATH": "/usr/bin::/opt/homebrew/bin"}, exists); got != "bun" {
		t.Errorf("runtimeOnPath = %q", got)
	}
	// No pinned runtime and none on PATH: no --node, and install.sh says it needs one.
	d := defaultUpdateDeps
	d.exists = func(string) bool { return false }
	d.execPath = func(map[string]string) string { return "" }
	p := updatePlan(map[string]string{"TERMAG_CLI_CHECKOUT": "/c", "PATH": "/nowhere"}, d, false)
	if fmt.Sprint(p.steps) != "[{sh [/c/cli/install.sh]}]" {
		t.Errorf("steps %v", p.steps)
	}
}
