package cli

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

// `termag update`, from cli/src/update.ts: a fast-forward pull of the checkout the launcher came
// from, on whatever branch it is on (never switching), then that checkout's cli/install.sh writing
// the same launcher, then a rebuild of a TUI someone has built. The children's output goes to
// stderr, so --json stdout stays one document.
//
// Replacing the binary that runs this is safe: install.sh rewrites the launcher, and on a machine
// that runs the Go build deploy/termag-cli-go-install puts the new binary in place with `mv -f`, a
// rename, so this process keeps running its own (now unlinked) file to the end. What it does after
// install.sh (the JSON line) is this binary's code, as Node's is the code it loaded.

func init() { register("update", cmdUpdate) }

const updateMainBranch = "main"

// updateDeps is UpdateDeps: what the command touches outside its logic, swapped by tests.
type updateDeps struct {
	// defaultCheckout is the checkout this CLI runs from when the launcher did not say; "" for none.
	defaultCheckout func() string
	// execPath is the runtime the launcher pinned (Node's process.execPath); "" when there is none.
	execPath func(env map[string]string) string
	// run runs a child with stdin closed and its stdout and stderr on stderr; its exit code.
	run           func(cmd string, args []string) (int, error)
	currentBranch func(checkout string) string // "" for a detached HEAD (or not a repository)
	exists        func(path string) bool
	writable      func(path string) bool
}

// updateStderr is where the children write (the process's stderr; a buffer in tests).
var updateStderr io.Writer = os.Stderr

var defaultUpdateDeps = updateDeps{
	defaultCheckout: func() string { return cliCheckout(map[string]string{}) },
	execPath: func(env map[string]string) string {
		// The launcher exports the Node it pinned (TERMAG_CLI_NODE). That may be a symlink, where
		// Node's process.execPath is the executable itself, beside which install.sh looks for npm:
		// ask the runtime for its own, else resolve the link.
		n, err := nodeBinary(env)
		if err != nil {
			return ""
		}
		return updateRealRuntime(n)
	},
	run: func(cmd string, args []string) (int, error) {
		c := exec.Command(cmd, args...)
		c.Stdout, c.Stderr = updateStderr, updateStderr
		err := c.Run()
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			if code := ee.ExitCode(); code >= 0 {
				return code, nil
			}
			return 1, nil // ended by a signal, as `code ?? (signal ? 1 : 0)`
		}
		return 0, err
	},
	currentBranch: func(checkout string) string {
		out, err := exec.Command("git", "-C", checkout, "symbolic-ref", "--quiet", "--short", "HEAD").Output()
		if err != nil {
			return ""
		}
		return strings.TrimSpace(string(out))
	},
	exists: func(path string) bool { _, err := os.Stat(path); return err == nil },
	writable: func(path string) bool {
		const wOK = 2
		return syscall.Access(path, wOK) == nil
	},
}

// updateRealRuntime is the runtime's process.execPath (Node's and Bun's are the real executable),
// else the path with its symlinks resolved, else the path as given.
func updateRealRuntime(n string) string {
	if out, err := exec.Command(n, "-p", "process.execPath").Output(); err == nil {
		if p := strings.TrimSpace(string(out)); filepath.IsAbs(p) {
			return p
		}
	}
	if r, err := filepath.EvalSymlinks(n); err == nil {
		if abs, err := filepath.Abs(r); err == nil {
			return abs
		}
	}
	return n
}

// updateHooks is the deps cmdUpdate runs with (tests swap it).
var updateHooks = defaultUpdateDeps

// updateRuntimeOnPath is runtimeOnPath: the runtime install.sh finds by itself, `node`, else `bun`, else "".
func updateRuntimeOnPath(env map[string]string, exists func(string) bool) string {
	var dirs []string
	for _, d := range strings.Split(env["PATH"], ":") {
		if d != "" {
			dirs = append(dirs, d)
		}
	}
	for _, name := range []string{"node", "bun"} {
		for _, d := range dirs {
			if exists(filepath.Join(d, name)) {
				return name
			}
		}
	}
	return ""
}

// updateDirname is node:path's posix dirname, a string slice: the last component and the slashes
// before it go, and nothing else is cleaned. A `..` after a symlink stays (the file system follows
// the link before it resolves the `..`, so a cleaned path can name another directory).
func updateDirname(p string) string {
	if p == "" {
		return "."
	}
	hasRoot := p[0] == '/'
	end := -1
	matchedSlash := true
	for i := len(p) - 1; i >= 1; i-- {
		if p[i] == '/' {
			if !matchedSlash {
				end = i
				break
			}
		} else {
			matchedSlash = false
		}
	}
	if end == -1 {
		if hasRoot {
			return "/"
		}
		return "."
	}
	if hasRoot && end == 1 {
		return "//"
	}
	return p[:end]
}

type updateStep struct {
	cmd  string
	args []string
}

type updatePlanned struct {
	checkout, installer string
	steps               []updateStep
}

// updatePlan is updatePlan: the pull (unless --no-pull), then install.sh into the launcher's
// directory, pinning the running runtime when PATH has none.
func updatePlan(env map[string]string, d updateDeps, pull bool) updatePlanned {
	checkout := env["TERMAG_CLI_CHECKOUT"]
	if checkout == "" {
		checkout = d.defaultCheckout()
	}
	installer := filepath.Join(checkout, "cli", "install.sh")
	var steps []updateStep
	if pull {
		steps = append(steps, updateStep{"git", []string{"-C", checkout, "pull", "--ff-only"}})
	}
	installArgs := []string{installer}
	if bin := env["TERMAG_CLI_BIN"]; bin != "" {
		installArgs = append(installArgs, "--bin-dir", updateDirname(bin))
	}
	if updateRuntimeOnPath(env, d.exists) == "" {
		// Node always has its own execPath; Go has the launcher's pinned Node, or none, when
		// install.sh says it needs one.
		if node := d.execPath(env); node != "" {
			installArgs = append(installArgs, "--node", node)
		}
	}
	steps = append(steps, updateStep{"sh", installArgs})
	return updatePlanned{checkout, installer, steps}
}

func updateRunStep(d updateDeps, s updateStep) error {
	code, err := d.run(s.cmd, s.args)
	if err != nil {
		return newErr("failed", err.Error())
	}
	if code != 0 {
		return newErr("failed", fmt.Sprintf("`%s %s` exited %d", s.cmd, strings.Join(s.args, " "), code))
	}
	return nil
}

func cmdUpdate(c *Ctx, a *ParsedArgs) (int, error) {
	d := updateHooks
	pull := !a.Bool("no-pull")
	plan := updatePlan(c.Env, d, pull)
	if plan.checkout == "" {
		return 0, newErr("failed", "no termag checkout was found to update; set TERMAG_CLI_CHECKOUT, or run `make install-cli` in your termag checkout")
	}
	if !d.exists(plan.installer) {
		return 0, newErr("failed", fmt.Sprintf("%s has no cli/install.sh; update it with `git pull` and run `make install-cli` there", plan.checkout))
	}
	if !d.writable(filepath.Join(plan.checkout, "cli")) {
		return 0, newErr("failed", fmt.Sprintf("%s is not writable by you; on a box that means the image owns it and updates it", plan.checkout))
	}
	var branch any // null in the JSON without a pull
	if pull {
		b := d.currentBranch(plan.checkout)
		if b == "" {
			return 0, newErr("failed", fmt.Sprintf("%s is not on a branch (detached HEAD); check one out, or run `termag update --no-pull`", plan.checkout))
		}
		if b != updateMainBranch {
			c.Err(fmt.Sprintf("termag update: warning: %s is on branch `%s`, not `%s`; pulling `%s`", plan.checkout, b, updateMainBranch, b))
		}
		branch = b
	}
	for _, s := range plan.steps {
		if err := updateRunStep(d, s); err != nil {
			return 0, err
		}
	}
	if a.JSON {
		c.Out(CompactJSON(newObject().Set("updated", true).Set("checkout", plan.checkout).Set("pulled", pull).Set("branch", branch)))
	}
	return ExitOK, nil
}
