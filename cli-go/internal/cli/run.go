package cli

import (
	"errors"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// Handler runs one command and returns its exit code. An error is reported as main.ts does.
type Handler func(c *Ctx, a *ParsedArgs) (int, error)

// handlers is the Go dispatch table: a command in COMMANDS that is not here runs in the Node CLI.
// A command file adds its own in an init(), so ports don't touch one shared list.
var handlers = map[string]Handler{
	"login":        cmdLogin,
	"logout":       cmdLogout,
	"whoami":       cmdWhoami,
	"box list":     cmdBoxList,
	"project list": cmdProjectList,
	// box start/stop/keep/set/rm register themselves (lifecycle.go), doctor too (doctor.go),
	// bug list too (buglist.go), bug show and triage too (bugshow.go), pr attach too (attach.go),
	// update too (update.go: still git pull + install.sh), preview list too (preview_list.go),
	// preview publish/revoke/request too (preview_publish.go), preview run too (preview_run.go),
	// project create too (projectcreate.go), box create too (boxcreate.go), box update/rename/resize,
	// project rename and project archive too (boxchange.go), send, feedback, models and handoff too (send.go, feedback.go,
	// models.go, handoff.go), automation list/show/create/edit/pause/resume/run/stop/rm too (automation.go),
	// space unshare/create/members too (spacemanage.go), space slack too (spaceslack.go),
	// environment list/create too (environment.go), show/edit/share/unshare/history/delete too (environment_manage.go).
	// events, forward, ssh, ssh-proxy, ssh-config and attach register themselves (events.go, forward.go, connect.go).
}

// register adds a handler. Command files' init() can run before spec.go's (files init in name
// order), so the check that name is in spec.go is a test (TestHandlersAreCommands), not here.
func register(name string, h Handler) { handlers[name] = h }

// Ported says whether the Go binary runs this command itself.
func Ported(command string) bool { _, ok := handlers[command]; return ok }

func reportError(c *Ctx, err *CliError, asJSON bool) {
	if asJSON {
		e := newObject().Set("code", err.Code).Set("message", err.Message)
		// A named refusal (termag preview run's launcher_missing, say) is a field of its own, for
		// scripts, after message (main.ts's reportError, #1520): only a string refusal in the
		// error's body, "" included; any other value, or none, adds nothing.
		if refusal, ok := err.Body["refusal"].(string); ok {
			e.Set("refusal", refusal)
		}
		// Exit 7 and 8 say which API error it was and whether to retry, as fields (the text's guidance line).
		if retry := err.RetryPolicy(); retry != "" {
			e.Set("apiCode", err.BodyString("code")).Set("retry", retry)
			if err.RetryAfter != "" {
				e.Set("retryAfter", err.RetryAfter)
			}
		}
		c.Err(CompactJSON(newObject().Set("error", e)))
	} else {
		c.Err("termag: " + err.Message)
		if g := err.RetryGuidance(); g != "" {
			c.Err("termag: " + g)
		}
	}
}

func asCliError(err error) *CliError {
	var ce *CliError
	if errors.As(err, &ce) {
		return ce
	}
	return newErr("failed", err.Error())
}

// Run is main.ts's run: parse, then help/version, then the command, then its usage report.
func Run(argv []string, c *Ctx) (code int) {
	asJSON := false
	for _, a := range argv {
		if a == "--json" {
			asJSON = true
		}
	}
	args, err := ParseCommandLine(argv)
	if err != nil {
		e := asCliError(err)
		// Behind a box's launcher (cli/install.sh's cli-go block sets TERMAG_CLI_GO_LAUNCHER), this
		// binary's command table can be older than the checkout's Node CLI it stands in front of:
		// the checkout moved on (a pull, a branch, local edits) before a binary for it was
		// installed. A line Go can't parse may be one Node can, so Node parses it, and reports the
		// same error when it is one. Anywhere else Go reports it (TestUnportedCommandsFallBackWithTheirArgv).
		// On a checkout behind main the binary can be newer than its Node too (main's newest build,
		// deploy/termag-cli-go-install --ancestor-ok): Node then runs the line as it would with no
		// Go build at all, which is the person's own checkout's behaviour.
		if e.Code == "usage" && c.Env["TERMAG_CLI_GO_LAUNCHER"] == "1" {
			return fallback(c, argv, asJSON)
		}
		reportError(c, e, asJSON)
		return e.ExitCode()
	}
	if args.Version {
		if args.JSON {
			c.Out(CompactJSON(newObject().Set("version", Version)))
		} else {
			c.Out("termag " + Version)
		}
		return ExitOK
	}
	if args.Help || args.Command == "" {
		c.Out(HelpText(args.Command))
		if args.Help {
			return ExitOK
		}
		return ExitUsage
	}
	h, ok := handlers[args.Command]
	if !ok {
		return fallback(c, argv, args.JSON)
	}
	started := c.now()
	atStart := reportedAtStart[args.Command]
	if atStart {
		r := newUsageReport(c, args.Command, nil, 0)
		if awaitedAtStart[args.Command] {
			reportUsage(c, args, r)
		} else {
			go reportUsage(c, args, r)
		}
	}
	code, err = runHandler(h, c, args)
	if errors.Is(err, errFallback) {
		return fallback(c, argv, args.JSON)
	}
	var failed *CliError
	if err != nil {
		failed = asCliError(err)
		reportError(c, failed, args.JSON)
		code = failed.ExitCode()
	}
	failed = reportedError(code, failed)
	if !atStart {
		reportUsage(c, args, newUsageReport(c, args.Command, &code, time.Since(started)).withError(failed))
	}
	return code
}

// reportedError is the error a finished run's usage report names: the one it failed with, or for
// exit 6 with none (a folder's space put that collected refused writes and returned the code) a
// "changed" with no HTTP status, since it is a local outcome, not one answer.
func reportedError(code int, failed *CliError) *CliError {
	if failed == nil && code == ExitChanged {
		return newErr("changed", "")
	}
	return failed
}

// runHandler turns a panic into exit 1, as an uncaught error is in Node.
func runHandler(h Handler, c *Ctx, a *ParsedArgs) (code int, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = newErr("failed", fmt.Sprint(r))
		}
	}()
	return h(c, a)
}

// fallback execs the Node CLI; when that cannot start, the error is reported like any other, as
// {"error":{…}} on stderr under --json.
func fallback(c *Ctx, argv []string, asJSON bool) int {
	if FallbackHook != nil {
		return FallbackHook(argv)
	}
	e := asCliError(execNode(c, argv))
	reportError(c, e, asJSON)
	return e.ExitCode()
}

// FallbackHook replaces the exec into Node (tests).
var FallbackHook func(argv []string) int

// Main is the binary's entry point.
func Main() int {
	if len(os.Args) > 1 && os.Args[1] == usagePostCommand {
		return RunUsagePost()
	}
	// A reader that goes away (`termag … | head -1`) makes writes fail with EPIPE, which LineWriter
	// absorbs, instead of the Go runtime killing the process with SIGPIPE on fd 1 or 2. Notify, not
	// Ignore: an ignored signal stays ignored in the children this process execs.
	signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE)
	return Run(os.Args[1:], DefaultCtx())
}
