package cli

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// `termag doctor` (cli/src/doctor.ts, doctorProbes.ts): checks a laptop's (or a box's) termag
// setup, one line per check, and at a terminal offers to fix what it can. `termag login` runs it
// after signing in (doctorRun). The checks, their order, their lines, --json's report and the exit
// code (1 when any check fails) are Node's.

func init() { register("doctor", cmdDoctor) }

// The Termag account `termag ssh` signs in to (doctorProbes.ts): set TERMAG_AWS_PROFILE and
// TERMAG_AWS_ACCOUNT to your organization's; the defaults are placeholders.
var (
	doctorAwsProfile = envOr("TERMAG_AWS_PROFILE", "termag-boxes")
	doctorAccount    = envOr("TERMAG_AWS_ACCOUNT", "123456789012")
)

const (
	doctorRole = "TermagUser"
	// sshConfigMarker is the first line of the block `termag ssh-config --install` writes.
	doctorSSHConfigMarker = "# >>> termag ssh-config >>>"
	doctorExecTimeout     = 20 * time.Second
)

// doctorConnectTimeout is doctor.ts's CONNECT_TIMEOUT_MS (a var so a test can wait less).
var doctorConnectTimeout = 30 * time.Second

// doctorGitHubOrgs: the orgs whose SSO a GitHub token must be authorized for.
var doctorGitHubOrgs = []string{"example-org", "example-team"}

// doctorExecResult is system.ts's ExecResult: 127 when the program is not installed.
type doctorExecResult struct {
	Code           int
	Stdout, Stderr string
}

// doctorSystem is what doctor runs and asks on this machine (system.ts); tests swap it.
type doctorSystem struct {
	// Exec runs a program to completion with its output captured (execFile).
	Exec func(cmd string, args []string, timeout time.Duration) doctorExecResult
	// ExecInteractive runs a program on this terminal (spawn, stdio inherit).
	ExecInteractive func(cmd string, args []string) int
	// Prompt asks on stderr and reads one line; ok is false once stdin has ended.
	Prompt func(question string) (string, bool)
}

// newDoctorSystem builds the real one; a variable so tests can hand in stand-ins.
var newDoctorSystem = func(c *Ctx) doctorSystem {
	return doctorSystem{
		Exec:            doctorExecFile,
		ExecInteractive: doctorSpawnInherit,
		Prompt:          doctorPrompter(c.Stdin, os.Stderr),
	}
}

// doctorPrompter asks on out and reads one line of in per question. Once in has ended it stays
// ended, as Node's readline does after 'close': a terminal's Ctrl-D is not sticky, so reading
// again would block the next question on more input.
func doctorPrompter(in io.Reader, out io.Writer) func(question string) (string, bool) {
	var reader *bufio.Reader
	ended := false
	return func(question string) (string, bool) {
		io.WriteString(out, question)
		if ended {
			return "", false
		}
		if reader == nil {
			reader = bufio.NewReader(in)
		}
		line, err := reader.ReadString('\n')
		if err != nil {
			ended = true
			if line == "" {
				return "", false
			}
		}
		return strings.TrimRight(strings.TrimSuffix(line, "\n"), "\r"), true
	}
}

// doctorExecMaxBuffer is system.ts's maxBuffer: what execFile keeps of each of stdout and stderr.
var doctorExecMaxBuffer = 4 * 1024 * 1024

// doctorExecFile is system.ts's exec: execFile with a timeout and a 4 MiB cap per stream. ENOENT is
// 127, a numeric exit its own code, anything else (a timeout, a signal, a spawn error, output past
// the cap) 1, as Node's err.code reads.
//
// The timeout and the cap end a run as execFile's kill() does: both pipes are closed first, so
// nothing written after that is kept and a descendant holding them open doesn't hold up the
// result, then the child (only the child, not its group) gets SIGTERM. Past the cap the first
// 4 MiB of that stream are kept (Node counts bytes; it cuts a string, the same for ASCII).
func doctorExecFile(cmd string, args []string, timeout time.Duration) doctorExecResult {
	if timeout == 0 {
		timeout = doctorExecTimeout
	}
	child := exec.Command(cmd, args...)
	outPipe, err1 := child.StdoutPipe()
	errPipe, err2 := child.StderrPipe()
	if err1 != nil || err2 != nil {
		return doctorExecResult{Code: 1}
	}
	if err := child.Start(); err != nil {
		if errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
			return doctorExecResult{Code: 127}
		}
		return doctorExecResult{Code: 1}
	}
	var (
		mu       sync.Mutex
		bufs     [2][]byte
		killed   bool
		killOnce sync.Once
	)
	kill := func() {
		killOnce.Do(func() {
			mu.Lock()
			killed = true
			mu.Unlock()
			_ = outPipe.Close()
			_ = errPipe.Close()
			_ = child.Process.Signal(syscall.SIGTERM)
		})
	}
	timer := time.AfterFunc(timeout, kill)
	defer timer.Stop()
	var readers sync.WaitGroup
	for i, pipe := range []io.Reader{outPipe, errPipe} {
		readers.Add(1)
		go func(i int, pipe io.Reader) {
			defer readers.Done()
			chunk := make([]byte, 64*1024)
			for {
				n, err := pipe.Read(chunk)
				if n > 0 {
					mu.Lock()
					over := false
					if !killed {
						room := doctorExecMaxBuffer - len(bufs[i])
						if n > room {
							bufs[i] = append(bufs[i], chunk[:room]...)
							over = true
						} else {
							bufs[i] = append(bufs[i], chunk[:n]...)
						}
					}
					mu.Unlock()
					if over {
						kill()
					}
				}
				if err != nil {
					return
				}
			}
		}(i, pipe)
	}
	readers.Wait()
	err := child.Wait()
	mu.Lock()
	r := doctorExecResult{Stdout: string(bufs[0]), Stderr: string(bufs[1])}
	ended := killed
	mu.Unlock()
	var ee *exec.ExitError
	switch {
	case ended:
		r.Code = 1
	case err == nil:
	case errors.As(err, &ee) && ee.Exited():
		r.Code = ee.ExitCode()
	default:
		r.Code = 1
	}
	return r
}

// doctorSpawnInherit is system.ts's execInteractive: 127 when it can't be found, 1 for a signal.
func doctorSpawnInherit(cmd string, args []string) int {
	child := exec.Command(cmd, args...)
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	err := child.Run()
	var ee *exec.ExitError
	switch {
	case err == nil:
		return 0
	case errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist):
		return 127
	case errors.As(err, &ee) && ee.Exited():
		return ee.ExitCode()
	}
	return 1
}

// ── The report ──────────────────────────────────────────────────────────────

// doctorCheckResult is a CheckResult, in its key order; fix, skipped and fixed only when set.
type doctorCheckResult struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Status  string `json:"status"`
	Detail  string `json:"detail"`
	Fix     string `json:"fix,omitempty"`
	Skipped bool   `json:"skipped,omitempty"`
	Fixed   bool   `json:"fixed,omitempty"`
}

type doctorSummary struct {
	OK   int `json:"ok"`
	Warn int `json:"warn"`
	Fail int `json:"fail"`
}

type doctorReport struct {
	Host    string              `json:"host"`
	OK      bool                `json:"ok"`
	Summary doctorSummary       `json:"summary"`
	Checks  []doctorCheckResult `json:"checks"`
}

type doctorRepair struct {
	Question string
	// Apply returns a note for the result line, or an error with the reason it failed.
	Apply func() (string, error)
}

type doctorOutcome struct {
	Status  string
	Detail  string
	Fix     string
	Skipped bool
	Repair  *doctorRepair
}

type doctorCheck struct {
	ID, Title string
	Run       func(s *doctorState) (doctorOutcome, error)
}

type doctorCredentials struct {
	GitHub struct {
		Available bool `json:"available"`
		Connected *struct {
			Label     string `json:"label"`
			UpdatedAt string `json:"updatedAt"`
		} `json:"connected"`
	} `json:"github"`
	ClaudeGateway struct {
		Available bool `json:"available"`
		Enabled   bool `json:"enabled"`
	} `json:"claudeGateway"`
	SSHKeys []struct {
		Fingerprint string `json:"fingerprint"`
		Comment     string `json:"comment"`
	} `json:"sshKeys"`
}

type doctorGh struct {
	Installed bool
	// Token is held in memory to store it with termag; never printed.
	Token, Login string
}

type doctorState struct {
	c         *Ctx
	sys       doctorSystem
	host      string
	credsPath string
	// A device login wins over the box's own token, as in authedApi.
	login          *StoredLogin
	boxToken       string
	api            *Api
	credentialKind string // "device", "box" or ""
	// credentials: nil until fetched; unsupported once the orchestrator answered 404.
	credentials *doctorCredentials
	unsupported bool
	gh          *doctorGh
	connect     bool
	connectTo   string
}

func (s *doctorState) exec(cmd string, args ...string) doctorExecResult {
	return s.sys.Exec(cmd, args, 0)
}

func (s *doctorState) tilde(p string) string {
	if strings.HasPrefix(p, s.c.Home+"/") {
		return "~" + p[len(s.c.Home):]
	}
	return p
}

// doctorFirstLine is doctor.ts's firstLine: the first non-empty line, trimmed.
func doctorFirstLine(text string) string {
	for _, l := range regexp.MustCompile(`\r?\n`).Split(jsTrim(text), -1) {
		if l != "" {
			return jsTrim(l)
		}
	}
	return ""
}

func doctorFail(detail, fix string, r *doctorRepair) doctorOutcome {
	return doctorOutcome{Status: "fail", Detail: detail, Fix: fix, Repair: r}
}
func doctorWarn(detail, fix string, r *doctorRepair) doctorOutcome {
	return doctorOutcome{Status: "warn", Detail: detail, Fix: fix, Repair: r}
}
func doctorOK(detail string) doctorOutcome { return doctorOutcome{Status: "ok", Detail: detail} }

var (
	doctorOnBox       = doctorOutcome{Status: "ok", Detail: "skipped: not needed on a box", Skipped: true}
	doctorNeedsLogin  = doctorOutcome{Status: "warn", Detail: "skipped: needs a sign-in (see Login)", Skipped: true}
	doctorUnsupported = doctorOutcome{Status: "warn", Detail: "skipped: this orchestrator predates `termag doctor`", Skipped: true}
)

func doctorFixInTerminal(what string) string { return "run `termag doctor` in a terminal to " + what }

func (s *doctorState) creds() (*doctorCredentials, error) {
	if s.credentials == nil && !s.unsupported {
		var v doctorCredentials
		if err := s.api.Request(context.Background(), "GET", "/credentials", nil, &v); err != nil {
			var ce *CliError
			if errors.As(err, &ce) && ce.Code == "not_found" {
				s.unsupported = true
				return nil, nil
			}
			return nil, err
		}
		s.credentials = &v
	}
	return s.credentials, nil
}

var doctorGhTokenRE = regexp.MustCompile(`^[A-Za-z0-9_]{20,300}$`)

func (s *doctorState) localGh() *doctorGh {
	if s.gh == nil {
		r := s.exec("gh", "auth", "token")
		token := ""
		if r.Code == 0 && doctorGhTokenRE.MatchString(jsTrim(r.Stdout)) {
			token = jsTrim(r.Stdout)
		}
		login := ""
		if token != "" {
			who := s.exec("gh", "api", "user", "--jq", ".login")
			if who.Code == 0 {
				login = jsTrim(who.Stdout)
			}
		}
		s.gh = &doctorGh{Installed: r.Code != 127, Token: token, Login: login}
	}
	return s.gh
}

// ── Probes (doctorProbes.ts) ────────────────────────────────────────────────

var doctorB64RE = regexp.MustCompile(`^[A-Za-z0-9+/]+={0,2}$`)

// sshKeyFingerprint is `SHA256:<unpadded base64>` of an OpenSSH public key line, as `ssh-keygen -l`
// and the orchestrator print it; "" when the line is not one.
func sshKeyFingerprint(line string) string {
	fields := regexp.MustCompile(`[ \t]+`).Split(jsTrim(line), -1)
	if len(fields) < 2 || fields[0] == "" || fields[1] == "" || !doctorB64RE.MatchString(fields[1]) {
		return ""
	}
	// Buffer.from(b64, 'base64') is lenient: padding optional, the trailing bits of a partial byte dropped.
	blob := lenientBase64(strings.TrimRight(fields[1], "="))
	if len(blob) < 4 {
		return ""
	}
	sum := sha256.Sum256(blob)
	return "SHA256:" + strings.TrimRight(base64.StdEncoding.EncodeToString(sum[:]), "=")
}

// lenientBase64 decodes whole bytes from unpadded base64, ignoring the trailing bits.
func lenientBase64(raw string) []byte {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	var out []byte
	var acc, bits uint
	for _, ch := range raw {
		acc = acc<<6 | uint(strings.IndexRune(alphabet, ch))
		bits += 6
		if bits >= 8 {
			bits -= 8
			out = append(out, byte(acc>>bits))
		}
	}
	return out
}

// awsProfileSection is the keys of one `[profile <name>]` section, or nil when there is none.
func awsProfileSection(text, name string) map[string]string {
	if text == "" {
		return nil
	}
	var header *regexp.Regexp
	if name == "default" {
		header = regexp.MustCompile(`^\[\s*(profile\s+)?default\s*\]$`)
	} else {
		header = regexp.MustCompile(`^\[\s*profile\s+` + regexp.QuoteMeta(name) + `\s*\]$`)
	}
	comment := regexp.MustCompile(`[#;].*$`)
	var section map[string]string
	for _, raw := range regexp.MustCompile(`\r?\n`).Split(text, -1) {
		line := jsTrim(comment.ReplaceAllString(raw, ""))
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "[") {
			if section != nil {
				return section
			}
			if header.MatchString(line) {
				section = map[string]string{}
			}
			continue
		}
		if eq := strings.Index(line, "="); section != nil && eq > 0 {
			section[jsTrim(line[:eq])] = jsTrim(line[eq+1:])
		}
	}
	return section
}

var (
	ghStatusRE = regexp.MustCompile(`^HTTP/[\d.]+\s+(\d{3})`)
	ghSSORE    = regexp.MustCompile(`(?i)^x-github-sso:\s*(.*)$`)
	ssoURLRE   = regexp.MustCompile(`url=(\S+)`)
)

// parseGhInclude is the status and the X-GitHub-SSO header of `gh api --include` output.
func parseGhInclude(stdout string) (status int, sso string, hasSSO bool) {
	lines := regexp.MustCompile(`\r?\n`).Split(stdout, -1)
	if m := ghStatusRE.FindStringSubmatch(lines[0]); m != nil {
		status, _ = strconv.Atoi(m[1])
	}
	for _, line := range lines[1:] {
		if jsTrim(line) == "" {
			break
		}
		if h := ghSSORE.FindStringSubmatch(line); h != nil {
			sso, hasSSO = jsTrim(h[1]), true
		}
	}
	return status, sso, hasSSO
}

func ssoAuthorizeURL(header string) string {
	m := ssoURLRE.FindStringSubmatch(header)
	if m == nil {
		return ""
	}
	u := m[1]
	if strings.HasSuffix(u, ";") || strings.HasSuffix(u, ",") {
		u = u[:len(u)-1]
	}
	return u
}

func globToRegExp(glob string) *regexp.Regexp {
	var b strings.Builder
	b.WriteString("^")
	for _, r := range glob {
		switch r {
		case '*':
			b.WriteString(".*")
		case '?':
			b.WriteString(".")
		default:
			b.WriteString(regexp.QuoteMeta(string(r)))
		}
	}
	b.WriteString("$")
	return regexp.MustCompile(b.String())
}

type termagSSHHost struct {
	Path    string
	Managed bool
}

var (
	sshCommentRE = regexp.MustCompile(`#.*$`)
	sshHostRE    = regexp.MustCompile(`(?i)^host\s+(.+)$`)
	sshIncludeRE = regexp.MustCompile(`(?i)^include\s+(.+)$`)
	wsRE         = regexp.MustCompile(`\s+`)
)

// findTermagSSHHost is where ~/.ssh/config (or a file it Includes) has a `Host` line matching
// termag-*, the entry `termag ssh-config --install` adds; nil when there is none.
func findTermagSSHHost(home string, read func(string) string, list func(string) []string) *termagSSHHost {
	sshDir := filepath.Join(home, ".ssh")
	seen := map[string]bool{}
	var visit func(p string, depth int) *termagSSHHost
	visit = func(p string, depth int) *termagSSHHost {
		if seen[p] || depth > 4 {
			return nil
		}
		seen[p] = true
		text := read(p)
		if text == "" {
			return nil
		}
		managed := false
		for _, raw := range regexp.MustCompile(`\r?\n`).Split(text, -1) {
			if jsTrim(raw) == doctorSSHConfigMarker {
				managed = true
			}
			line := jsTrim(sshCommentRE.ReplaceAllString(raw, ""))
			if h := sshHostRE.FindStringSubmatch(line); h != nil {
				for _, pat := range wsRE.Split(h[1], -1) {
					if pat == "termag-*" || (strings.HasPrefix(pat, "termag-") && !strings.HasPrefix(pat, "!")) {
						return &termagSSHHost{p, managed}
					}
				}
			}
			inc := sshIncludeRE.FindStringSubmatch(line)
			if inc == nil {
				continue
			}
			for _, pattern := range wsRE.Split(inc[1], -1) {
				abs := filepath.Join(sshDir, pattern)
				if strings.HasPrefix(pattern, "~/") {
					abs = filepath.Join(home, pattern[2:])
				} else if strings.HasPrefix(pattern, "/") {
					abs = pattern
				}
				slash := strings.LastIndex(abs, "/")
				dir, base := abs[:slash], abs[slash+1:]
				names := []string{base}
				if strings.ContainsAny(base, "*?") {
					re := globToRegExp(base)
					names = nil
					for _, n := range list(dir) {
						if re.MatchString(n) {
							names = append(names, n)
						}
					}
					sort.Strings(names)
				}
				for _, n := range names {
					if found := visit(filepath.Join(dir, n), depth+1); found != nil {
						return found
					}
				}
			}
		}
		return nil
	}
	return visit(filepath.Join(sshDir, "config"), 0)
}

func (s *doctorState) readFile(p string) string {
	b, ok := s.c.ReadFile(p)
	if !ok {
		return ""
	}
	return string(b)
}

func doctorListDir(p string) []string {
	entries, err := os.ReadDir(p)
	if err != nil {
		return nil
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out
}

// ── Checks ──────────────────────────────────────────────────────────────────

func doctorLoginCheck(s *doctorState) (doctorOutcome, error) {
	if s.login == nil && s.boxToken == "" {
		return doctorFail("not signed in to "+s.host, "termag login", nil), nil
	}
	token := s.boxToken
	var who *whoamiResponse
	var api *Api
	err := func() error {
		if s.login != nil {
			t, err := freshAccess(context.Background(), s.c, s.host, s.credsPath, s.login, "", 0)
			if err != nil {
				return err
			}
			token = t
		}
		api = &Api{Host: s.host, Token: token, Client: s.c.HTTP}
		w, err := getWhoami(api)
		who = w
		return err
	}()
	if err != nil {
		var ce *CliError
		if !errors.As(err, &ce) {
			return doctorOutcome{}, err
		}
		switch ce.Code {
		case "auth_required":
			return doctorFail(fmt.Sprintf("%s refused the sign-in: %s", s.host, ce.Message), "termag login", nil), nil
		case "unreachable", "timeout":
			return doctorFail(ce.Message, "check --host / TERMAG_URL and your network", nil), nil
		}
		return doctorFail(ce.Message, "", nil), nil
	}
	s.api = api
	s.credentialKind = who.Credential.Kind
	if who.Credential.Kind == "device" {
		return doctorOK(fmt.Sprintf("%s on %s, device \"%s\" (lapses %s if unused)", who.User.Email, s.host, who.Credential.DeviceName, FormatDate(who.Credential.ExpiresAt))), nil
	}
	return doctorOK(fmt.Sprintf("%s on %s, through this box's own credentials", who.User.Email, s.host)), nil
}

type doctorLocalKey struct{ Path, Line, Fingerprint string }

func (s *doctorState) localKeys() []doctorLocalKey {
	var out []doctorLocalKey
	for _, name := range []string{"id_ed25519", "id_ecdsa", "id_rsa"} {
		p := filepath.Join(s.c.Home, ".ssh", name+".pub")
		line := jsTrim(s.readFile(p))
		if line == "" {
			continue
		}
		if fp := sshKeyFingerprint(line); fp != "" {
			out = append(out, doctorLocalKey{p, line, fp})
		}
	}
	return out
}

// Adding a key is web-only: the CLI API has no route for it. The key never travels in the URL.
func (s *doctorState) addKeyInWebUI(p string) string {
	return fmt.Sprintf("add %s in the web UI: %s/settings (SSH keys)", s.tilde(p), s.host)
}

// doctorClipboardTools: the clipboard tools doctor can put a public key on, in preference order.
var doctorClipboardTools = []struct {
	Name string
	Args []string
}{
	{"pbcopy", nil},  // macOS
	{"wl-copy", nil}, // Wayland
	{"xclip", []string{"-selection", "clipboard"}}, // X11
	{"xsel", []string{"--clipboard", "--input"}},   // X11, the other spelling
}

type doctorClipboard struct {
	ToolPath  string
	Argv      []string
	ShellPath string
}

func (s *doctorState) clipboard() *doctorClipboard {
	if s.c.Platform != "darwin" && s.c.Platform != "linux" {
		return nil
	}
	for _, t := range doctorClipboardTools {
		if p := findTool(t.Name, s.c.Env, false); p != "" {
			sh := findTool("sh", s.c.Env, false)
			if sh == "" {
				sh = "/bin/sh"
			}
			return &doctorClipboard{p, t.Args, sh}
		}
	}
	return nil
}

// copyToClipboard feeds the key file to the clipboard tool through a shell's <, with the tool's
// output kept off the captured pipes (xclip and wl-copy fork a server that would hold them open).
func (s *doctorState) copyToClipboard(p string) error {
	cb := s.clipboard()
	words := []string{shQuote(cb.ToolPath)}
	for _, a := range cb.Argv {
		words = append(words, shQuote(a))
	}
	script := fmt.Sprintf(`e=$(mktemp); %s < %s > /dev/null 2> "$e"; c=$?; [ $c -ne 0 ] && cat "$e" >&2; rm -f "$e"; exit $c`, strings.Join(words, " "), shQuote(p))
	r := s.exec(cb.ShellPath, "-c", script)
	if r.Code != 0 {
		why := ""
		if l := doctorFirstLine(r.Stderr); l != "" {
			why = ": " + l
		}
		return newErr("failed", fmt.Sprintf("the clipboard exited %d%s; copy the key from %s by hand", r.Code, why, s.tilde(p)))
	}
	return nil
}

func (s *doctorState) copyKeyRepair(p string) *doctorRepair {
	return &doctorRepair{
		Question: fmt.Sprintf("Copy %s to the clipboard, to paste into the page the link opens?", s.tilde(p)),
		Apply: func() (string, error) {
			if err := s.copyToClipboard(p); err != nil {
				return "", err
			}
			return fmt.Sprintf("copied; paste it into the form at %s/settings (SSH keys)", s.host), nil
		},
	}
}

func doctorSSHKeyCheck(s *doctorState) (doctorOutcome, error) {
	if s.credentialKind == "box" {
		return doctorOnBox, nil
	}
	keys := s.localKeys()
	defaultPath := filepath.Join(s.c.Home, ".ssh", "id_ed25519")
	generate := &doctorRepair{
		Question: fmt.Sprintf("Generate %s with ssh-keygen?", s.tilde(defaultPath)),
		Apply: func() (string, error) {
			if err := os.MkdirAll(filepath.Dir(defaultPath), 0o700); err != nil {
				return "", err
			}
			code := s.sys.ExecInteractive("ssh-keygen", []string{"-t", "ed25519", "-f", defaultPath})
			if code != 0 {
				if code == 127 {
					return "", newErr("failed", "ssh-keygen is not installed")
				}
				return "", newErr("failed", fmt.Sprintf("ssh-keygen exited %d", code))
			}
			// The new key still needs registering, and only one repair is asked per check: put
			// it on the clipboard too when a tool is installed.
			if s.api == nil || s.clipboard() == nil {
				return "", nil
			}
			if err := s.copyToClipboard(defaultPath + ".pub"); err != nil {
				return "generated; " + err.Error(), nil
			}
			return fmt.Sprintf("generated, and copied; paste it into the form at %s/settings (SSH keys)", s.host), nil
		},
	}
	if s.api == nil {
		if len(keys) > 0 {
			return doctorNeedsLogin, nil
		}
		return doctorFail("no SSH key in ~/.ssh", "ssh-keygen -t ed25519, then `termag doctor`", generate), nil
	}
	creds, err := s.creds()
	if err != nil {
		return doctorOutcome{}, err
	}
	if creds == nil {
		return doctorUnsupported, nil
	}
	registered := map[string]bool{}
	for _, k := range creds.SSHKeys {
		registered[k.Fingerprint] = true
	}
	for _, k := range keys {
		if registered[k.Fingerprint] {
			return doctorOK(fmt.Sprintf("%s (%s) is registered", s.tilde(k.Path), k.Fingerprint)), nil
		}
	}
	const byHand = " — copy its one line from the .pub file first"
	if len(keys) == 0 {
		return doctorFail("no SSH key in ~/.ssh to register", "ssh-keygen -t ed25519, then "+s.addKeyInWebUI(defaultPath+".pub")+byHand, generate), nil
	}
	key := keys[0]
	var copyRepair *doctorRepair
	if s.clipboard() != nil {
		copyRepair = s.copyKeyRepair(key.Path)
	}
	return doctorFail(fmt.Sprintf("%s (%s) is not registered, so boxes won't accept it", s.tilde(key.Path), key.Fingerprint),
		s.addKeyInWebUI(key.Path)+byHand, copyRepair), nil
}

func doctorGitHubCheck(s *doctorState) (doctorOutcome, error) {
	if s.credentialKind == "box" {
		return doctorOnBox, nil
	}
	if s.api == nil {
		return doctorNeedsLogin, nil
	}
	creds, err := s.creds()
	if err != nil {
		return doctorOutcome{}, err
	}
	if creds == nil {
		return doctorUnsupported, nil
	}
	gh := s.localGh()
	var store *doctorRepair
	if gh.Token != "" {
		store = &doctorRepair{
			Question: "Store your `gh` login's token with termag? Boxes use it through termag; it never lands on a box.",
			Apply: func() (string, error) {
				return "", s.api.Request(context.Background(), "PUT", "/github", map[string]string{"token": gh.Token}, nil)
			},
		}
	}
	noLocal := "install gh (https://cli.github.com), run gh auth login, then `termag doctor`"
	if gh.Installed {
		noLocal = "gh auth login, then `termag doctor`"
	}
	if !creds.GitHub.Available {
		return doctorWarn("this orchestrator has no credential store, so boxes cannot use your GitHub login", "", nil), nil
	}
	if connected := creds.GitHub.Connected; connected != nil {
		if gh.Login != "" && connected.Label != "@"+gh.Login {
			return doctorWarn(fmt.Sprintf("termag holds %s's token, but gh is signed in as @%s", connected.Label, gh.Login),
				doctorFixInTerminal(fmt.Sprintf("replace it with @%s's", gh.Login)), store), nil
		}
		return doctorOK(fmt.Sprintf("connected as %s (stored %s)", connected.Label, FormatDate(connected.UpdatedAt))), nil
	}
	if gh.Token == "" {
		why := "gh is not installed"
		if gh.Installed {
			why = "gh is not signed in"
		}
		return doctorFail("not connected, and "+why, noLocal, nil), nil
	}
	return doctorFail("not connected: boxes cannot clone private repositories",
		doctorFixInTerminal("store your gh token")+", or paste `gh auth token` in the web UI (Settings, Credentials)", store), nil
}

func doctorGitHubSSOCheck(s *doctorState) (doctorOutcome, error) {
	if s.credentialKind == "box" {
		return doctorOnBox, nil
	}
	gh := s.localGh()
	if gh.Token == "" {
		return doctorOutcome{Status: "warn", Detail: "skipped: needs a gh login (see GitHub)", Skipped: true}, nil
	}
	var authorized, needsSSO, urls, other []string
	for _, org := range doctorGitHubOrgs {
		r := s.exec("gh", "api", "--include", "user/memberships/orgs/"+org)
		status, sso, hasSSO := parseGhInclude(r.Stdout)
		switch {
		case status == 200:
			authorized = append(authorized, org)
		case status == 403 && hasSSO && sso != "":
			needsSSO = append(needsSSO, org)
			if u := ssoAuthorizeURL(sso); u != "" {
				urls = append(urls, u)
			}
		case status == 404:
			other = append(other, "not a member of "+org)
		default:
			why := ""
			if status != 0 {
				why = fmt.Sprintf(" (HTTP %d)", status)
			} else {
				l := doctorFirstLine(r.Stderr)
				if l == "" {
					l = "gh api failed"
				}
				why = ": " + l
			}
			other = append(other, "could not check "+org+why)
		}
	}
	if len(needsSSO) > 0 {
		orgs := strings.Join(needsSSO, " and ")
		fix := fmt.Sprintf("gh auth refresh -h github.com, and authorize %s when asked", orgs)
		if len(urls) > 0 {
			fix = "authorize it at " + strings.Join(urls, " and ")
		}
		return doctorWarn(fmt.Sprintf("the gh token is not SSO-authorized for %s: clones from %s will fail", orgs, orgs), fix, nil), nil
	}
	if len(other) > 0 {
		return doctorWarn(strings.Join(other, "; "), "", nil), nil
	}
	return doctorOK("the gh token is authorized for " + strings.Join(authorized, " and ")), nil
}

func doctorAwsProfileCheck(s *doctorState) (doctorOutcome, error) {
	if s.credentialKind == "box" {
		return doctorOnBox, nil
	}
	p := awsConfigPath(s.c.Env, s.c.Home)
	section := awsProfileSection(s.readFile(p), doctorAwsProfile)
	if section == nil {
		return doctorFail(fmt.Sprintf("no [profile %s] in %s", doctorAwsProfile, s.tilde(p)), doctorFixInTerminal("add it"), &doctorRepair{
			Question: fmt.Sprintf("Add the %s profile (Termag account, %s role) to %s?", doctorAwsProfile, doctorRole, s.tilde(p)),
			// The same managed [sso-session] block `termag ssh` writes.
			Apply: func() (string, error) {
				r := s.exec("aws", "--version")
				if v, ok := parseAwsCliVersion(r.Stdout + " " + r.Stderr); ok && !supportsSsoSession(v) {
					return "", fmt.Errorf("AWS CLI %d.%d predates the [sso-session] profile; install %d.%d or later", v[0], v[1], minAwsCLI[0], minAwsCLI[1])
				}
				_, err := installAwsProfile(p, doctorAwsProfile)
				return "", err
			},
		}), nil
	}
	if section["sso_account_id"] != doctorAccount || section["sso_role_name"] != doctorRole {
		orQ := func(k string) string {
			if v, ok := section[k]; ok {
				return v
			}
			return "?"
		}
		return doctorWarn(fmt.Sprintf("[profile %s] signs in to account %s as %s, not %s as %s", doctorAwsProfile, orQ("sso_account_id"), orQ("sso_role_name"), doctorAccount, doctorRole),
			fmt.Sprintf("set sso_account_id = %s and sso_role_name = %s in %s", doctorAccount, doctorRole, s.tilde(p)), nil), nil
	}
	return doctorOK(fmt.Sprintf("[profile %s] in %s", doctorAwsProfile, s.tilde(p))), nil
}

func doctorSSMPluginCheck(s *doctorState) (doctorOutcome, error) {
	if s.credentialKind == "box" {
		return doctorOnBox, nil
	}
	r := s.exec("session-manager-plugin", "--version")
	if r.Code == 0 {
		v := doctorFirstLine(r.Stdout)
		if v == "" {
			v = "installed"
		}
		return doctorOK("session-manager-plugin " + v), nil
	}
	if s.c.Platform == "darwin" {
		return doctorFail("session-manager-plugin is not installed", "brew install --cask session-manager-plugin", &doctorRepair{
			Question: "Install it with `brew install --cask session-manager-plugin`?",
			Apply: func() (string, error) {
				code := s.sys.ExecInteractive("brew", []string{"install", "--cask", "session-manager-plugin"})
				if code == 127 {
					return "", newErr("failed", "Homebrew is not installed")
				} else if code != 0 {
					return "", newErr("failed", fmt.Sprintf("brew exited %d", code))
				}
				return "", nil
			},
		}), nil
	}
	return doctorFail("session-manager-plugin is not installed",
		"install it: https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html", nil), nil
}

func doctorAwsSSOCheck(s *doctorState) (doctorOutcome, error) {
	if s.credentialKind == "box" {
		return doctorOnBox, nil
	}
	if v := s.exec("aws", "--version"); v.Code == 127 {
		fix := "install AWS CLI v2: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html"
		if s.c.Platform == "darwin" {
			fix = "brew install awscli"
		}
		return doctorFail("the AWS CLI is not installed", fix, nil), nil
	}
	if awsProfileSection(s.readFile(awsConfigPath(s.c.Env, s.c.Home)), doctorAwsProfile) == nil {
		return doctorFail(fmt.Sprintf("needs the %s profile (see AWS profile)", doctorAwsProfile), "", nil), nil
	}
	r := s.exec("aws", "sts", "get-caller-identity", "--profile", doctorAwsProfile, "--output", "json")
	if r.Code == 0 {
		arn := ""
		var id map[string]any
		if json.Unmarshal([]byte(r.Stdout), &id) == nil {
			if v, ok := id["Arn"]; ok && v != nil {
				arn = jsValueString(v)
			}
		}
		if arn != "" {
			return doctorOK("signed in as " + arn), nil
		}
		return doctorOK("signed in with " + doctorAwsProfile), nil
	}
	why := ""
	if l := doctorFirstLine(r.Stderr); l != "" {
		why = " (" + l + ")"
	}
	login := "aws sso login --profile " + doctorAwsProfile
	return doctorFail(fmt.Sprintf("no valid AWS SSO session for %s%s", doctorAwsProfile, why), login, &doctorRepair{
		Question: fmt.Sprintf("Run `%s` now?", login),
		Apply: func() (string, error) {
			if code := s.sys.ExecInteractive("aws", []string{"sso", "login", "--profile", doctorAwsProfile}); code != 0 {
				return "", newErr("failed", fmt.Sprintf("aws sso login exited %d", code))
			}
			return "", nil
		},
	}), nil
}

// jsValueString is String(v) for a decoded JSON value.
func jsValueString(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return jsNumber(x)
	case bool:
		return strconv.FormatBool(x)
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			if e != nil {
				parts[i] = jsValueString(e)
			}
		}
		return strings.Join(parts, ",")
	case map[string]any:
		return "[object Object]"
	}
	return ""
}

func doctorSSHConfigCheck(s *doctorState) (doctorOutcome, error) {
	if s.credentialKind == "box" {
		return doctorOnBox, nil
	}
	found := findTermagSSHHost(s.c.Home, s.readFile, doctorListDir)
	if found != nil && found.Managed {
		return doctorOK("termag ssh-config entry in " + s.tilde(found.Path)), nil
	}
	if found != nil {
		return doctorOK(fmt.Sprintf("Host termag-* entry in %s (written by hand, not by `termag ssh-config --install`)", s.tilde(found.Path))), nil
	}
	return doctorWarn("no Host termag-* entry in ~/.ssh/config: plain ssh, scp, rsync and Remote-SSH cannot reach boxes by name",
		"termag ssh-config --install", nil), nil
}

func doctorClaudeCheck(s *doctorState) (doctorOutcome, error) {
	if s.api == nil {
		return doctorNeedsLogin, nil
	}
	creds, err := s.creds()
	if err != nil {
		return doctorOutcome{}, err
	}
	if creds == nil {
		return doctorUnsupported, nil
	}
	gw := creds.ClaudeGateway
	if !gw.Available {
		return doctorOK("off: this orchestrator has no Claude gateway, so boxes use their own Claude login"), nil
	}
	if !gw.Enabled {
		return doctorWarn("off: your boxes do not get Claude through termag", "turn it on in the web UI (Settings, Credentials)", nil), nil
	}
	return doctorOK("on: your boxes get Claude through termag, nothing to set up"), nil
}

var permissionDeniedRE = regexp.MustCompile(`(?i)Permission denied`)

// doctorConnectionCheck is `termag doctor --connect [<box>]`: one no-op command over the exact
// path `termag ssh` takes, so an ok means a connection works, not that the config looks right.
func doctorConnectionCheck(s *doctorState) (doctorOutcome, error) {
	if !s.connect {
		return doctorOutcome{Status: "ok", Detail: "skipped: `termag doctor --connect` tests a real one", Skipped: true}, nil
	}
	if s.credentialKind == "box" {
		return doctorOnBox, nil
	}
	if s.api == nil {
		return doctorNeedsLogin, nil
	}
	var res struct {
		Boxes []ConnectBox `json:"boxes"`
	}
	if err := s.api.Request(context.Background(), "GET", "/boxes", nil, &res); err != nil {
		return doctorOutcome{}, err
	}
	var running []*ConnectBox
	for i := range res.Boxes {
		if res.Boxes[i].State == "running" || res.Boxes[i].State == "unknown" {
			running = append(running, &res.Boxes[i])
		}
	}
	var box *ConnectBox
	switch {
	case s.connectTo != "":
		for i := range res.Boxes {
			if res.Boxes[i].Name == s.connectTo || res.Boxes[i].ID == s.connectTo {
				box = &res.Boxes[i]
				break
			}
		}
		if box == nil {
			return doctorFail(fmt.Sprintf("no box named `%s`", s.connectTo), "`termag box list` says what there is", nil), nil
		}
	case len(running) == 1:
		box = running[0]
	case len(running) > 1:
		names := make([]string, len(running))
		for i, b := range running {
			names[i] = b.Name
		}
		return doctorFail("more than one running box; name the one to test", "termag doctor --connect <box> — running: "+strings.Join(names, ", "), nil), nil
	default:
		return doctorFail("no running box to test the connection against", "start one (`termag box start <name>`) and run `termag doctor --connect` again", nil), nil
	}
	settings := awsSettings(s.c.Env)
	instanceID, region, err := ssmTarget(box, settings.DefaultRegion)
	if err != nil {
		return doctorFail(err.Error(), "", nil), nil
	}
	// The probe never writes a missing profile (that is the AWS profile check's repair, asked first).
	awsPath, err := preflightNoWrite(s.c, settings)
	if err != nil {
		return doctorFail("cannot reach a box over SSM yet",
			err.Error()+" — fix the AWS and SSM plugin checks above, then run `termag doctor --connect` again", nil), nil
	}
	sshPath := findTool("ssh", s.c.Env, false)
	if sshPath == "" {
		return doctorFail("ssh (OpenSSH) is not installed", "macOS has it; on Windows it is an optional feature, on Linux install openssh-client", nil), nil
	}
	user := strOr(box.HostUnixUser, "")
	if user == "" {
		w, err := getWhoami(s.api)
		if err != nil {
			return doctorOutcome{}, err
		}
		user = w.User.UnixUsername
	}
	argv := buildSshArgv(sshPlan{
		Route: ssmRoute{AwsPath: awsPath, InstanceID: instanceID, Region: region, Profile: settings.Profile, Document: settings.Document},
		Alias: aliasFor(box), User: user, Remote: "true", HasRemote: true, Batch: true,
	})
	r := s.sys.Exec(sshPath, argv, doctorConnectTimeout)
	if r.Code == 0 {
		return doctorOK(box.Name + " accepted the connection over SSM: ssh, scp and port forwards reach it"), nil
	}
	if permissionDeniedRE.MatchString(r.Stderr) {
		return doctorFail(box.Name+" refused the key ssh offered (Permission denied)",
			"the registered key and the key ssh offers differ: the SSH key line above says which one it found; add that one in Settings (SSH keys)", nil), nil
	}
	if r.Code == 1 && jsTrim(r.Stderr) == "" && jsTrim(r.Stdout) == "" {
		return doctorFail(fmt.Sprintf("%s did not answer within %d s", box.Name, int(doctorConnectTimeout/time.Second)),
			fmt.Sprintf("the SSM session or the network is slow or blocked; try `termag ssh %s -- true`", box.Name), nil), nil
	}
	why := ""
	if l := doctorFirstLine(r.Stderr); l != "" {
		why = ": " + l
	}
	return doctorFail(fmt.Sprintf("ssh to %s exited %d%s", box.Name, r.Code, why),
		fmt.Sprintf("run `termag ssh %s -- true` to see it in full", box.Name), nil), nil
}

var doctorChecks = []doctorCheck{
	{"login", "Login", doctorLoginCheck},
	{"ssh-key", "SSH key", doctorSSHKeyCheck},
	{"github", "GitHub", doctorGitHubCheck},
	{"github-sso", "GitHub SSO", doctorGitHubSSOCheck},
	{"aws-profile", "AWS profile", doctorAwsProfileCheck},
	{"session-manager-plugin", "SSM plugin", doctorSSMPluginCheck},
	{"aws-sso", "AWS SSO", doctorAwsSSOCheck},
	{"ssh-config", "SSH config", doctorSSHConfigCheck},
	{"claude", "Claude", doctorClaudeCheck},
	{"connection", "Connection", doctorConnectionCheck},
}

// ── Runner ──────────────────────────────────────────────────────────────────

func doctorRunOne(check doctorCheck, s *doctorState) (o doctorOutcome) {
	defer func() {
		if r := recover(); r != nil {
			o = doctorFail(fmt.Sprint(r), "", nil)
		}
	}()
	o, err := check.Run(s)
	if err != nil {
		return doctorFail(err.Error(), "", nil)
	}
	return o
}

func doctorTitleWidth() int {
	w := 0
	for _, c := range doctorChecks {
		if len(c.Title) > w {
			w = len(c.Title)
		}
	}
	return w
}

func doctorLine(r doctorCheckResult) string {
	head := padEnd(r.Status, 4) + "  " + padEnd(r.Title, doctorTitleWidth()) + "  "
	fixLine := ""
	if r.Fix != "" && r.Status != "ok" {
		fixLine = "\n" + strings.Repeat(" ", len(head)) + "fix: " + r.Fix
	}
	fixed := ""
	if r.Fixed {
		fixed = " (fixed)"
	}
	return head + r.Detail + fixed + fixLine
}

func (s *doctorState) askYes(question string) bool {
	answer, ok := s.sys.Prompt(question + " [Y/n] ")
	if !ok {
		return false
	}
	a := strings.ToLower(jsTrim(answer))
	return a == "" || a == "y" || a == "yes"
}

type doctorOptions struct {
	// Print each check as it runs (the human output); the report is returned either way.
	Print bool
	// Fix offers fixes; only honoured at a terminal.
	Fix bool
	// Yes applies fixes without asking.
	Yes bool
}

// doctorRun is doctor.ts's runDoctor, for `termag doctor` and `termag login`.
func doctorRun(c *Ctx, a *ParsedArgs, opts doctorOptions) (*doctorReport, error) {
	t, err := resolveTarget(a.Host, c.Env, c.Home, c.ReadFile)
	if err != nil {
		return nil, err
	}
	credsPath := CredentialsPath(c.Env, c.Home)
	connect := a.Bool("connect")
	if len(a.Args) > 0 && a.Args[0] != "" && !connect {
		return nil, usageError("the box argument goes with --connect: termag doctor --connect <box>")
	}
	s := &doctorState{c: c, sys: newDoctorSystem(c), host: t.Host, credsPath: credsPath, login: LoadLogin(credsPath, t.Host), connect: connect}
	if t.Box != nil {
		s.boxToken = t.Box.Token
	}
	if connect && len(a.Args) > 0 {
		s.connectTo = a.Args[0]
	}
	canFix := opts.Fix && c.Interactive
	if opts.Print {
		c.Out("Checking termag setup for " + s.host)
		c.Out("")
	}
	var checks []doctorCheckResult
	for _, check := range doctorChecks {
		o := doctorRunOne(check, s)
		fixed := false
		if o.Status != "ok" && o.Repair != nil && canFix {
			if opts.Print {
				c.Out(doctorLine(doctorCheckResult{ID: check.ID, Title: check.Title, Status: o.Status, Detail: o.Detail}))
			}
			if opts.Yes || s.askYes("  "+o.Repair.Question) {
				note, applyErr := doctorApply(o.Repair)
				s.credentials, s.unsupported = nil, false
				after := doctorRunOne(check, s)
				fixed = applyErr == nil && after.Status == "ok"
				parts := []string{}
				for _, p := range []string{after.Detail, note} {
					if p != "" {
						parts = append(parts, p)
					}
				}
				if applyErr != nil {
					parts = append(parts, "fix failed: "+applyErr.Error())
				}
				after.Detail = strings.Join(parts, "; ")
				o = after
			}
		}
		r := doctorCheckResult{ID: check.ID, Title: check.Title, Status: o.Status, Detail: o.Detail, Skipped: o.Skipped, Fixed: fixed}
		if o.Fix != "" && o.Status != "ok" {
			r.Fix = o.Fix
		}
		checks = append(checks, r)
		if opts.Print {
			c.Out(doctorLine(r))
		}
	}
	var sum doctorSummary
	for _, r := range checks {
		switch r.Status {
		case "ok":
			sum.OK++
		case "warn":
			sum.Warn++
		case "fail":
			sum.Fail++
		}
	}
	if opts.Print {
		plural := func(n int, word string) string {
			if n == 1 {
				return fmt.Sprintf("%d %s", n, word)
			}
			return fmt.Sprintf("%d %ss", n, word)
		}
		if sum.Fail > 0 || sum.Warn > 0 {
			c.Out(fmt.Sprintf("\n%s, %s.", plural(sum.Fail, "problem"), plural(sum.Warn, "warning")))
		} else {
			c.Out("\nAll checks passed.")
		}
	}
	return &doctorReport{Host: s.host, OK: sum.Fail == 0, Summary: sum, Checks: checks}, nil
}

// doctorApply runs a repair; a panic is a failed fix, as a throw is in Node.
func doctorApply(r *doctorRepair) (note string, err error) {
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("%v", p)
		}
	}()
	return r.Apply()
}

func cmdDoctor(c *Ctx, a *ParsedArgs) (int, error) {
	report, err := doctorRun(c, a, doctorOptions{Print: !a.JSON, Fix: !a.JSON, Yes: a.Yes})
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(JSONText(report))
	}
	if report.OK {
		return ExitOK, nil
	}
	return ExitFailed, nil
}
