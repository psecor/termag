package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// `termag preview run -- <command>` (cli/src/preview/run.ts): this box's agent starts the command
// confined to a copy of the checkout, over its local socket (one JSON line each way); the CLI
// follows the run's log, stops the run on Ctrl-C, and says what the sandbox refused when it ends.

func init() { register("preview run", cmdPreviewRun) }

const (
	previewRunPoll       = 250 * time.Millisecond
	previewAgentTimeout  = 180 * time.Second
	previewStatusTimeout = 10 * time.Second
	previewLogChunk      = 1 << 20
	previewLauncherGone  = "This box's image predates the preview launcher. Update or recreate the box, then try again."
)

var previewRefusalRE = regexp.MustCompile(`^[a-z_]+$`)

// previewRunUntilInterrupted blocks until SIGINT, SIGTERM or SIGHUP (tests replace it). Once it has
// fired, a second signal ends the process, as Node's removed handlers do.
var previewRunUntilInterrupted = func() {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	<-ch
	signal.Reset(syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
}

// previewGit runs git for its output and exit code (tests replace it).
var previewGit = func(args ...string) (string, int) {
	out, err := exec.Command("git", args...).Output()
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			return string(out), ee.ExitCode()
		}
		return "", 127
	}
	return string(out), 0
}

func previewAgentSocket(env map[string]string) string {
	dir := env["XDG_RUNTIME_DIR"]
	if dir == "" {
		dir = fmt.Sprintf("/run/user/%d", os.Getuid())
	}
	return filepath.Join(dir, "termag", "agent.sock")
}

// previewRefusal is refusalError: the agent's refusal, named so it isn't read as a generic failure.
func previewRefusal(msg string, code *string) *CliError {
	named := ""
	if code != nil && previewRefusalRE.MatchString(*code) {
		named = *code
	}
	if named == "launcher_missing" {
		return &CliError{Code: "failed", Message: previewLauncherGone + "\n(termag preview run refused: launcher_missing)", Body: map[string]any{"refusal": named}}
	}
	if named != "" {
		return &CliError{Code: "failed", Message: msg + "\n(termag preview run refused: " + named + ")", Body: map[string]any{"refusal": named}}
	}
	return newErr("failed", msg)
}

// previewErrnoNames are the codes Node puts in a socket error's message.
var previewErrnoNames = map[syscall.Errno]string{
	syscall.EACCES: "EACCES", syscall.EPERM: "EPERM", syscall.ENOTDIR: "ENOTDIR", syscall.ECONNRESET: "ECONNRESET",
	syscall.EPIPE: "EPIPE", syscall.ETIMEDOUT: "ETIMEDOUT", syscall.ENAMETOOLONG: "ENAMETOOLONG", syscall.ELOOP: "ELOOP",
	syscall.EAGAIN: "EAGAIN",
}

// previewAgentGone: nothing listens at the socket (none, or one a dead agent left).
func previewAgentGone(at string) *CliError {
	return &CliError{Code: "failed", Message: fmt.Sprintf("No termag agent answers at %s: run this on a termag box, whose agent is new enough for termag preview run (update the box)", at),
		Body: map[string]any{"gone": true}}
}

func previewIsGone(err error) bool {
	var ce *CliError
	return errors.As(err, &ce) && ce.Body != nil && ce.Body["gone"] == true
}

// previewAskAgent is askAgent: one request to the agent's local socket, its answer read to EOF.
func previewAskAgent(at string, body *Object, timeout time.Duration, out any) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	var d net.Dialer
	conn, err := d.DialContext(ctx, "unix", at)
	if err != nil {
		if ctx.Err() != nil {
			return newErr("timeout", "The agent didn't answer")
		}
		var errno syscall.Errno
		if errors.As(err, &errno) {
			switch errno {
			case syscall.ENOENT, syscall.ECONNREFUSED, syscall.ENOTSOCK:
				return previewAgentGone(at)
			}
			if name, ok := previewErrnoNames[errno]; ok {
				return newErr("failed", fmt.Sprintf("The agent's socket: connect %s %s", name, at))
			}
		}
		return newErr("failed", "The agent's socket: "+err.Error())
	}
	defer conn.Close()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	if _, err := io.WriteString(conn, CompactJSON(body)+"\n"); err != nil {
		return previewSocketErr(err)
	}
	raw, err := io.ReadAll(conn)
	if err != nil {
		return previewSocketErr(err)
	}
	var head struct {
		Error any     `json:"error"`
		Code  *string `json:"code"`
	}
	if json.Unmarshal(raw, &head) != nil || !json.Valid(raw) {
		return newErr("failed", "The agent sent an answer this CLI does not understand")
	}
	if e := jsTruthy(head.Error); e {
		return previewRefusal(jsTemplate(head.Error), head.Code)
	}
	if out != nil {
		_ = json.Unmarshal(raw, out)
	}
	return nil
}

func previewSocketErr(err error) error {
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return newErr("timeout", "The agent didn't answer")
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		if name, ok := previewErrnoNames[errno]; ok {
			return newErr("failed", "The agent's socket: read "+name)
		}
	}
	return newErr("failed", "The agent's socket: "+err.Error())
}

func previewExists(p string) bool { _, err := os.Stat(p); return err == nil }

// previewCheckoutToRun is checkoutToRun: the git work tree holding the working directory, or with
// --repo that repository of the workstream root the CLI runs from.
func previewCheckoutToRun(c *Ctx, repo *string) (string, error) {
	cwd := previewCwd(c)
	if repo != nil {
		dir := *repo
		if !filepath.IsAbs(dir) {
			dir = filepath.Join(cwd, dir)
		}
		dir = filepath.Clean(dir)
		rel := previewRelative(cwd, dir)
		if rel == "" || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
			return "", usageError("--repo names a repository inside " + cwd)
		}
		if !previewExists(filepath.Join(dir, ".git")) {
			return "", usageError(dir + " isn't a git checkout")
		}
		return dir, nil
	}
	if out, code := previewGit("-C", cwd, "rev-parse", "--show-toplevel"); code == 0 && jsTrim(out) != "" {
		return jsTrim(out), nil
	}
	var repos []string
	if entries, err := os.ReadDir(cwd); err == nil {
		for _, e := range entries {
			if e.IsDir() && !strings.HasPrefix(e.Name(), ".") && previewExists(filepath.Join(cwd, e.Name(), ".git")) {
				repos = append(repos, e.Name())
			}
		}
	}
	sort.Strings(repos)
	if len(repos) > 0 {
		return "", usageError("This workstream holds several repositories; name one with --repo: " + strings.Join(repos, ", "))
	}
	return "", usageError("Run this in a checkout (a git work tree) on the box")
}

// previewReadFrom is readFrom: what the log holds past from, in one bounded read.
func previewReadFrom(path string, from int64) (string, int64) {
	f, err := os.Open(path)
	if err != nil {
		return "", from
	}
	defer f.Close()
	st, err := os.Stat(path)
	if err != nil || st.Size() <= from {
		return "", from
	}
	n := st.Size() - from
	if n > previewLogChunk {
		n = previewLogChunk
	}
	buf := make([]byte, n)
	got, _ := f.ReadAt(buf, from)
	return nodeUTF8(buf[:got]), from + int64(got)
}

// previewDrain is drain: everything left in the log from from.
func previewDrain(path string, from int64) (string, int64) {
	var text strings.Builder
	at := from
	for {
		t, next := previewReadFrom(path, at)
		if t == "" {
			return text.String(), at
		}
		text.WriteString(t)
		at = next
	}
}

func previewParseAllow(raw string, given bool) ([]float64, error) {
	if !given {
		return nil, nil
	}
	var ports []float64
	bad := false
	for _, p := range strings.Split(raw, ",") {
		p = jsTrim(p)
		n, _ := strconv.ParseFloat(p, 64)
		if !previewDigitsRE.MatchString(p) || n < 1 || n > 65535 {
			bad = true
		}
		ports = append(ports, n)
	}
	if bad {
		return nil, usageError("--allow takes ports separated by commas, e.g. --allow 3001,5432")
	}
	return ports, nil
}

type previewRunStatus struct {
	State     string          `json:"state"`
	Exit      json.RawMessage `json:"exit"`
	Diagnosis json.RawMessage `json:"diagnosis"`
}

func cmdPreviewRun(c *Ctx, a *ParsedArgs) (int, error) {
	command := a.Args
	if len(command) == 0 {
		return 0, usageError("Name the command to run after --. Usage: " + specByName["preview run"].Usage)
	}
	var port float64
	if raw, ok := a.Str("port"); ok {
		n, _ := strconv.ParseFloat(raw, 64)
		if !previewDigitsRE.MatchString(raw) || n < 1 || n > 65535 {
			return 0, usageError(fmt.Sprintf("\"%s\" is not a port (1 to 65535)", raw))
		}
		port = n
	}
	allowRaw, allowGiven := a.Str("allow")
	allow, err := previewParseAllow(allowRaw, allowGiven)
	if err != nil {
		return 0, err
	}
	var repo *string
	if r, ok := a.Str("repo"); ok {
		repo = &r
	}
	checkout, err := previewCheckoutToRun(c, repo)
	if err != nil {
		return 0, err
	}
	at := previewAgentSocket(c.Env)

	// Armed before the start: a Ctrl-C during the copy stops the run once it's up. (A CLI killed
	// outright closes the socket, and the agent stops it.)
	var mu sync.Mutex
	stopping := false
	var stopRun func()
	go func() {
		previewRunUntilInterrupted()
		mu.Lock()
		stopping = true
		stop := stopRun
		mu.Unlock()
		if stop != nil {
			stop()
		}
	}()
	isStopping := func() bool { mu.Lock(); defer mu.Unlock(); return stopping }

	start := newObject().Set("op", "preview-run").Set("checkout", checkout).Set("command", command)
	if port != 0 {
		start.Set("port", port)
	}
	if len(allow) > 0 {
		start.Set("allow", allow)
	}
	var startedRaw json.RawMessage
	if err := previewAskAgent(at, start, previewAgentTimeout, &startedRaw); err != nil {
		return 0, err
	}
	var run struct {
		ID       json.RawMessage `json:"id"`
		Checkout any             `json:"checkout"`
		LogPath  any             `json:"logPath"`
		Allowed  *[]float64      `json:"allowed"`
	}
	_ = json.Unmarshal(startedRaw, &run)
	var id any
	_ = json.Unmarshal(run.ID, &id)
	idText := jsTemplate(id)
	logPath, _ := run.LogPath.(string)
	if a.JSON {
		ro := newObject()
		_ = ro.UnmarshalJSON(startedRaw)
		c.Out(CompactJSON(newObject().Set("run", ro)))
	} else {
		c.Err(fmt.Sprintf("termag preview run: %s started, confined to a copy of %s (log %s). Ctrl-C stops it.", idText, jsTemplate(run.Checkout), jsTemplate(run.LogPath)))
		if run.Allowed != nil {
			s := ""
			if len(*run.Allowed) > 1 {
				s = "s"
			}
			parts := make([]string, len(*run.Allowed))
			for i, p := range *run.Allowed {
				parts[i] = jsNumber(p)
			}
			c.Err(fmt.Sprintf("termag preview run: TCP connects reach only port%s %s.", s, strings.Join(parts, ", ")))
		}
	}
	withID := func(op string) *Object {
		o := newObject().Set("op", op)
		if run.ID != nil {
			o.Set("id", run.ID)
		}
		return o
	}
	stop := func() { _ = previewAskAgent(at, withID("preview-stop"), previewStatusTimeout, nil) }
	mu.Lock()
	stopRun = stop
	already := stopping
	mu.Unlock()
	if already {
		stop()
	}
	poll := previewRunPoll
	if c.PollInterval > 0 {
		poll = c.PollInterval
	}
	print := func(text string) {
		if text != "" && !a.JSON {
			c.Out(strings.TrimSuffix(text, "\n"))
		}
	}
	var offset int64
	failures := 0
	var status *previewRunStatus
	for {
		var text string
		text, offset = previewReadFrom(logPath, offset)
		print(text)
		var res struct {
			Run *previewRunStatus `json:"run"`
		}
		if err := previewAskAgent(at, withID("preview-status"), previewStatusTimeout, &res); err != nil {
			if isStopping() {
				break
			}
			var rest string
			rest, offset = previewDrain(logPath, offset)
			print(rest)
			msg := asCliError(err).Message
			// The agent went away (a box update, a restart): its runs end with it.
			if previewIsGone(err) {
				return 0, newErr("failed", fmt.Sprintf("%s ended: the box's agent stopped (%s). Its runs end with it; start it again with termag preview run", idText, msg))
			}
			// A live agent that couldn't answer: a few more tries, then stop the run rather than
			// leave it running with nobody in front of it.
			if failures++; failures < 3 {
				c.sleep(poll)
				continue
			}
			var stopped struct {
				Stopped bool `json:"stopped"`
			}
			if previewAskAgent(at, withID("preview-stop"), previewStatusTimeout, &stopped) == nil && stopped.Stopped {
				return 0, newErr("failed", fmt.Sprintf("Stopped %s: the agent stopped answering about it (%s)", idText, msg))
			}
			return 0, newErr("failed", fmt.Sprintf("%s may still be running: the agent didn't answer about it or stop it (%s). Restarting the box's agent ends every run (systemctl --user restart termag-agent)", idText, msg))
		}
		failures = 0
		status = res.Run
		if status == nil || status.State == "ended" {
			rest, _ := previewDrain(logPath, offset)
			print(rest)
			break
		}
		c.sleep(poll)
	}
	exit := json.RawMessage("null")
	diagnosis := json.RawMessage("[]")
	if status != nil {
		if len(status.Exit) > 0 {
			exit = status.Exit
		}
		if len(status.Diagnosis) > 0 && string(status.Diagnosis) != "null" {
			diagnosis = status.Diagnosis
		}
	}
	if a.JSON {
		ended := newObject()
		if run.ID != nil {
			ended.Set("id", run.ID)
		}
		c.Out(CompactJSON(newObject().Set("ended", ended.Set("exit", exit).Set("diagnosis", diagnosis))))
	} else {
		// What the sandbox refused, named: a bare EACCES in the app's own output says nothing about why.
		var ds []struct {
			Message any `json:"message"`
		}
		_ = json.Unmarshal(diagnosis, &ds)
		for _, d := range ds {
			c.Err("termag preview run: " + jsTemplate(d.Message))
		}
		code := ""
		if string(exit) != "null" {
			var v any
			_ = json.Unmarshal(exit, &v)
			code = " (" + jsTemplate(v) + ")"
		}
		c.Err(fmt.Sprintf("termag preview run: %s ended%s.", idText, code))
	}
	var exitValue any
	_ = json.Unmarshal(exit, &exitValue)
	if isStopping() || exitValue == float64(0) {
		return ExitOK, nil
	}
	return ExitFailed, nil
}
