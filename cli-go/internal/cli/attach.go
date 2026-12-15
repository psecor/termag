package cli

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

// `termag pr attach` (cli/src/attach.ts): a PR body's local screenshots and
// videos uploaded to GitHub's attachment storage through the orchestrator, and the body printed
// with their URLs in place of the paths. The termag-pr skill reads its stdout, --json and --check,
// so all three are Node's byte for byte.
//
// Offsets here are byte offsets into the body where Node's are UTF-16 code units: both index the
// same string they came from, and masking blanks every byte (Node: every code unit) to a space, so
// the matches and the rewrite are the same.

const (
	attachUploadTimeout = 120 * time.Second
	attachMaxBytes      = 10 * 1024 * 1024
	attachCacheMax      = 200
)

func init() { register("pr attach", cmdPrAttach) }

// attachWS is JS's \s (ES whitespace and line terminators), which RE2's \s is not.
const attachWS = `\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

var (
	attachMarkdownImage = regexp.MustCompile(`!\[[^\]\n]*\]\([` + attachWS + `]*(?:<([^<>\n]+)>|([^)` + attachWS + `<>]+))(?:[` + attachWS + `]+(?:"[^"\n]*"|'[^'\n]*'))?[` + attachWS + `]*\)`)
	// /…/i spelled out: RE2's (?i) folds ſ to s and K to k, which JS's non-unicode /i does not.
	attachHTMLSrc     = regexp.MustCompile(`<(?:[iI][mM][gG]|[vV][iI][dD][eE][oO]|[sS][oO][uU][rR][cC][eE])\b[^>]*?[` + attachWS + `][sS][rR][cC][` + attachWS + `]*=[` + attachWS + `]*(?:"([^"\n]+)"|'([^'\n]+)')`)
	attachScheme      = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.-]*:`)
	attachFence       = regexp.MustCompile("^ {0,3}(`{3,}|~{3,})")
	attachComment     = regexp.MustCompile(`(?s)<!--.*?(?:-->|$)`)
	attachVideoExt    = regexp.MustCompile(`\.(?:[mM][pP]4|[mM][oO][vV]|[wW][eE][bB][mM])$`)
	attachRemoteRepo  = regexp.MustCompile(`[:/]([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?/?$`)
	attachRepoOption  = regexp.MustCompile(`^([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?$`)
	attachGitHubURL   = regexp.MustCompile(`^[hH][tT][tT][pP][sS]?://([wW][wW][wW]\.)?[gG][iI][tT][hH][uU][bB]\.[cC][oO][mM]/`)
	attachGitHubValue = regexp.MustCompile(`^https://github\.com/`)
)

func attachIsJSSpace(r rune) bool {
	return isJSWhitespace(r) || r == '\n' || r == '\r' || r == 0x2028 || r == 0x2029
}

// attachBlank is s with every byte but \n a space.
func attachBlank(s string) string {
	b := []byte(s)
	for i := range b {
		if b[i] != '\n' {
			b[i] = ' '
		}
	}
	return string(b)
}

// attachClosesFence is Node's `^ {0,3}<c>{n,}\s*$` for the fence that opened with run.
func attachClosesFence(line, run string) bool {
	i := 0
	for i < len(line) && i < 3 && line[i] == ' ' {
		i++
	}
	c := run[0]
	n := 0
	for i < len(line) && line[i] == c {
		i++
		n++
	}
	if n < len(run) {
		return false
	}
	return strings.TrimFunc(line[i:], attachIsJSSpace) == ""
}

// attachMaskInlineCode is Node's s.replace(/(`+)[\s\S]*?[^`]\1(?!`)/g, blank), as the backtracking
// engine finds the matches: leftmost start, the longest backtick run first, the shortest content.
func attachMaskInlineCode(s string) string {
	b := []byte(s)
	i := 0
	for i < len(s) {
		if s[i] != '`' {
			i++
			continue
		}
		run := 0
		for i+run < len(s) && s[i+run] == '`' {
			run++
		}
		end := -1
		for k := run; k >= 1 && end < 0; k-- {
			for p := i + k; p < len(s); p++ {
				if s[p] == '`' || p+1+k > len(s) {
					continue
				}
				if strings.Count(s[p+1:p+1+k], "`") != k {
					continue
				}
				if p+1+k < len(s) && s[p+1+k] == '`' {
					continue
				}
				end = p + 1 + k
				break
			}
		}
		if end < 0 {
			i++
			continue
		}
		for j := i; j < end; j++ {
			if b[j] != '\n' {
				b[j] = ' '
			}
		}
		i = end
	}
	return string(b)
}

// attachMaskCode is maskCode: fenced blocks, inline code and HTML comments blanked to spaces.
func attachMaskCode(body string) string {
	lines := strings.Split(body, "\n")
	fence := ""
	for i, line := range lines {
		if fence != "" {
			if attachClosesFence(line, fence) {
				fence = ""
			}
			lines[i] = attachBlank(line)
			continue
		}
		if m := attachFence.FindStringSubmatch(line); m != nil {
			fence = m[1]
			lines[i] = attachBlank(line)
		}
	}
	masked := attachMaskInlineCode(strings.Join(lines, "\n"))
	return attachComment.ReplaceAllStringFunc(masked, attachBlank)
}

type attachFound struct {
	source   string
	at       int
	markdown []int // [start, end) of the whole ![alt](source); nil for an HTML tag
}

func attachSubmatch(body string, m []int) (string, int) {
	if m[2] >= 0 {
		return body[m[2]:m[3]], m[2]
	}
	return body[m[4]:m[5]], m[4]
}

// attachFindSources is findSources: each image source outside code, by its offset in the body.
func attachFindSources(body string) []attachFound {
	masked := attachMaskCode(body)
	var found []attachFound
	for _, m := range attachMarkdownImage.FindAllStringSubmatchIndex(masked, -1) {
		src, at := attachSubmatch(masked, m)
		found = append(found, attachFound{source: src, at: at, markdown: []int{m[0], m[1]}})
	}
	for _, m := range attachHTMLSrc.FindAllStringSubmatchIndex(masked, -1) {
		src, at := attachSubmatch(masked, m)
		found = append(found, attachFound{source: src, at: at})
	}
	sort.SliceStable(found, func(i, j int) bool { return found[i].at < found[j].at })
	// A Markdown image of a video is rewritten whole (to the bare URL), so it owns its span: a source
	// inside it (an <img src> in its alt text) is neither uploaded nor rewritten. Node keeps it and
	// splices its URL in at an offset the video's rewrite has already moved, which corrupts the body
	// (or reaches past its end); Go drops it instead.
	var spans [][]int
	for _, f := range found {
		if f.markdown != nil && attachIsVideo(f.source) {
			spans = append(spans, f.markdown)
		}
	}
	if len(spans) == 0 {
		return found
	}
	kept := found[:0]
	for _, f := range found {
		inside := false
		for _, sp := range spans {
			if f.at >= sp[0] && f.at < sp[1] && (f.markdown == nil || f.markdown[0] != sp[0]) {
				inside = true
				break
			}
		}
		if !inside {
			kept = append(kept, f)
		}
	}
	return kept
}

func attachIsLocal(source string) bool {
	return !attachScheme.MatchString(source) && !strings.HasPrefix(source, "//") && !strings.HasPrefix(source, "#")
}

// decodeURIComponentJS is decodeURIComponent: ok is false where it throws (a bad escape, or bytes
// that are not UTF-8).
func decodeURIComponentJS(s string) (string, bool) {
	if !strings.Contains(s, "%") {
		return s, true
	}
	d, err := url.PathUnescape(s)
	if err != nil || !utf8.ValidString(d) {
		return s, false
	}
	return d, true
}

type prAttachRef struct{ source, path string }

// attachLocalRefs is localRefs: the body's local sources, each once, in order, with their paths.
func attachLocalRefs(body, bodyDir, home string) []prAttachRef {
	seen := map[string]bool{}
	var out []prAttachRef
	for _, f := range attachFindSources(body) {
		if !attachIsLocal(f.source) || seen[f.source] {
			continue
		}
		seen[f.source] = true
		decoded, _ := decodeURIComponentJS(f.source)
		var path string
		switch {
		case strings.HasPrefix(decoded, "~/"):
			path = filepath.Join(home, decoded[2:])
		case filepath.IsAbs(decoded):
			path = decoded
		default:
			path = filepath.Join(bodyDir, decoded)
		}
		out = append(out, prAttachRef{source: f.source, path: path})
	}
	return out
}

func attachIsVideo(source string) bool {
	path, _ := decodeURIComponentJS(source)
	return attachVideoExt.MatchString(path)
}

// attachRewriteBody is rewriteBody: each source replaced by its URL; a Markdown image of a video
// becomes the bare URL in a paragraph of its own, which is what GitHub plays inline.
func attachRewriteBody(body string, urls map[string]string) string {
	out := body
	found := attachFindSources(body)
	for i := len(found) - 1; i >= 0; i-- {
		f := found[i]
		u, ok := urls[f.source]
		if !ok || u == "" {
			continue
		}
		if f.markdown != nil && attachIsVideo(f.source) {
			before := strings.TrimRight(out[:f.markdown[0]], " \t")
			after := strings.TrimLeft(out[f.markdown[1]:], " \t")
			lead := "\n\n"
			if before == "" || strings.HasSuffix(before, "\n\n") {
				lead = ""
			} else if strings.HasSuffix(before, "\n") {
				lead = "\n"
			}
			trail := "\n\n"
			if after == "" || strings.HasPrefix(after, "\n\n") {
				trail = ""
			} else if strings.HasPrefix(after, "\n") {
				trail = "\n"
			}
			out = before + lead + u + trail + after
		} else {
			out = out[:f.at] + u + out[f.at+len(f.source):]
		}
	}
	return out
}

func attachCachePath(home string) string {
	return filepath.Join(home, ".cache", "termag", "pr-attachments.json")
}

// attachReadCache is readCache: the uploads so far, in the file's order; anything unreadable is empty.
func attachReadCache(home string) *Object {
	kept := newObject()
	raw, err := os.ReadFile(attachCachePath(home))
	if err != nil {
		return kept
	}
	all := newObject()
	if err := all.UnmarshalJSON(raw); err != nil {
		return kept
	}
	for _, k := range all.Keys() {
		v, _ := all.Get(k)
		var s string
		if rm, ok := v.(json.RawMessage); ok && json.Unmarshal(rm, &s) == nil && attachGitHubValue.MatchString(s) {
			kept.Set(k, s)
		}
	}
	return kept
}

func attachCached(home, key string) string {
	v, ok := attachReadCache(home).Get(key)
	if !ok {
		return ""
	}
	s, _ := v.(string)
	return s
}

// attachRemember is rememberUpload: re-read, move the key to the end, keep the last 200, and
// rename a temp file over the cache. A cache that can't be written is just a miss next time.
func attachRemember(home, key, u string) {
	cache := attachReadCache(home)
	cache.Delete(key)
	cache.Set(key, u)
	keys := cache.Keys()
	kept := cache
	if len(keys) > attachCacheMax {
		kept = newObject()
		for _, k := range keys[len(keys)-attachCacheMax:] {
			v, _ := cache.Get(k)
			kept.Set(k, v)
		}
	}
	path := attachCachePath(home)
	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if os.MkdirAll(filepath.Dir(path), 0o777) != nil {
		return
	}
	if os.WriteFile(tmp, []byte(CompactJSON(kept)), 0o600) != nil {
		return
	}
	_ = os.Rename(tmp, path)
}

// repoFromRemote is attach.ts's: owner/name from a remote URL.
func repoFromRemote(remote string) string {
	m := attachRemoteRepo.FindStringSubmatch(jsTrim(remote))
	if m == nil {
		return ""
	}
	return m[1] + "/" + m[2]
}

// attachGitRemote is `git remote get-url origin` here, under five seconds; tests replace it.
var attachGitRemote = func() (string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "git", "remote", "get-url", "origin").Output()
	return string(out), err == nil
}

func attachTargetRepo(a *ParsedArgs) (string, error) {
	if raw, ok := a.Str("repo"); ok {
		v := strings.TrimSuffix(attachGitHubURL.ReplaceAllString(jsTrim(raw), ""), "/")
		m := attachRepoOption.FindStringSubmatch(v)
		if m == nil {
			return "", usageError("--repo is owner/name, e.g. example-org/webapp")
		}
		return m[1] + "/" + m[2], nil
	}
	if out, ok := attachGitRemote(); ok {
		if repo := repoFromRemote(out); repo != "" {
			return repo, nil
		}
	}
	return "", usageError("No origin remote here to take the repository from; pass --repo <owner/name>")
}

// attachFSError is the message Node's readFileSync throws, for the errors a stat that passed leaves.
func attachFSError(path string, err error) *CliError {
	switch {
	case errors.Is(err, syscall.EISDIR):
		return newErr("failed", "EISDIR: illegal operation on a directory, read")
	case errors.Is(err, fs.ErrPermission):
		return newErr("failed", fmt.Sprintf("EACCES: permission denied, open '%s'", path))
	}
	return newErr("failed", err.Error())
}

func cmdPrAttachCheck(c *Ctx, a *ParsedArgs) (int, error) {
	s, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	api, err := authedApi(c, s, 0)
	if err != nil {
		return 0, err
	}
	if _, err := api.RequestRaw(context.Background(), "GET", "/github/attachments", nil); err != nil {
		// A settled "no" is an answer, not a failure; not_found is an orchestrator from before the route.
		var ce *CliError
		if !errors.As(err, &ce) {
			return 0, err
		}
		code := ce.BodyString("code")
		if code != "attachments_disabled" && code != "box_credential" && code != "github-required" && code != "not_found" {
			return 0, err
		}
		if a.JSON {
			c.Out(JSONText(newObject().Set("enabled", false).Set("reason", code)))
		} else {
			c.Out("off: " + ce.Message)
		}
		return ExitOK, nil
	}
	if a.JSON {
		c.Out(JSONText(newObject().Set("enabled", true)))
	} else {
		c.Out("on")
	}
	return ExitOK, nil
}

// attachPhysicalCwd is process.cwd(): the kernel's working directory, symlinks resolved. Not
// os.Getwd, which returns $PWD when it names the same directory, so in a checkout entered
// through a symlink a ../ in the body would climb out of the link's parent, not the checkout's.
var attachPhysicalCwd = func() (string, error) {
	if d, err := syscall.Getwd(); err == nil {
		return d, nil
	}
	d, err := os.Getwd()
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(d)
}

// attachResolve is path.resolve(file): an absolute path cleaned, a relative one joined to the
// physical working directory.
func attachResolve(file string) string {
	if filepath.IsAbs(file) {
		return filepath.Clean(file)
	}
	cwd, err := attachPhysicalCwd()
	if err != nil {
		return filepath.Clean(file)
	}
	return filepath.Join(cwd, file)
}

func cmdPrAttach(c *Ctx, a *ParsedArgs) (int, error) {
	if a.Bool("check") {
		return cmdPrAttachCheck(c, a)
	}
	if len(a.Args) == 0 || a.Args[0] == "" {
		return 0, usageError("Name the PR body file: `termag pr attach <dir>/body.md > <dir>/attached.md`")
	}
	file := a.Args[0]
	raw, ok := c.ReadFile(file)
	if !ok {
		return 0, newErr("not_found", "Can't read "+file)
	}
	body := nodeUTF8(raw) // readFile(…, 'utf8'): invalid bytes are U+FFFD, as Node reads them
	abs := attachResolve(file)
	refs := attachLocalRefs(body, filepath.Dir(abs), c.Home)
	for _, r := range refs {
		st, err := os.Stat(r.path)
		if err != nil {
			return 0, newErr("not_found", fmt.Sprintf("The body shows %s, but there is no file at %s", r.source, r.path))
		}
		if st.Size() > attachMaxBytes {
			return 0, newErr("usage", r.source+" is over 10 MiB; GitHub won't take it as an attachment")
		}
	}
	urls := map[string]string{}
	attachments := []*Object{}
	if len(refs) > 0 {
		repo, err := attachTargetRepo(a)
		if err != nil {
			return 0, err
		}
		s, err := newSession(c, a)
		if err != nil {
			return 0, err
		}
		api, err := authedApi(c, s, attachUploadTimeout)
		if err != nil {
			return 0, err
		}
		thisRun := map[string]string{}
		for _, r := range refs {
			data, err := os.ReadFile(r.path)
			if err != nil {
				return 0, attachFSError(r.path, err)
			}
			sum := sha256.Sum256(data)
			key := repo + ":" + hex.EncodeToString(sum[:])
			u := thisRun[key]
			if u == "" {
				u = attachCached(c.Home, key)
			}
			if u != "" {
				if !a.JSON {
					c.Err("attached " + r.source + " (already uploaded)")
				}
			} else {
				name := r.path[strings.LastIndex(r.path, "/")+1:]
				var res struct {
					URL string `json:"url"`
				}
				if err := api.Request(context.Background(), "POST", "/github/attachments?"+query("repo", repo, "name", name), octetBody(data), &res); err != nil {
					return 0, err
				}
				u = res.URL
				thisRun[key] = u
				attachRemember(c.Home, key, u)
				if !a.JSON {
					c.Err("attached " + r.source)
				}
			}
			urls[r.source] = u
			attachments = append(attachments, newObject().Set("path", r.source).Set("url", u))
		}
	}
	rewritten := attachRewriteBody(body, urls)
	if a.JSON {
		c.Out(JSONText(newObject().Set("body", rewritten).Set("attachments", attachments)))
	} else {
		c.Out(strings.TrimSuffix(rewritten, "\n"))
	}
	return ExitOK, nil
}
