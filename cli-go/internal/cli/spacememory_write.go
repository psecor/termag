package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// The writing half of space memory (spaceMemory.ts): add, edit and rm, the change log, and the
// launcher an interactive Claude Code pane in a space starts with (pane-claude).
//
// add and edit write with the secret scan and conditionally: a write that would overwrite someone
// else's change fails with exit 6 instead, and an edit that lost prints their version to merge.

const memoryDescriptionChars = 200

var (
	crOrLF      = regexp.MustCompile(`[\r\n]`)
	leadingNLs  = regexp.MustCompile(`^\n+`)
	logFilePfx  = regexp.MustCompile(`^file\.`)
	logRootPath = regexp.MustCompile(`(^|-> )\.termag/`)
	paneKeyRE   = regexp.MustCompile(`^[A-Za-z0-9_-]{1,140}$`)
)

// memExecInteractive runs $EDITOR on this terminal (system.ts execInteractive); tests swap it.
var memExecInteractive = doctorSpawnInherit

// memoryFile is a memory as stored: frontmatter, then the body with one trailing newline.
func memoryFile(name, description, body string) string {
	nl := "\n"
	if strings.HasSuffix(body, "\n") {
		nl = ""
	}
	return "---\nname: " + name + "\ndescription: " + description + "\n---\n" + leadingNLs.ReplaceAllString(body, "") + nl
}

// memoryText is the text of a memory to write: stdin (or $EDITOR at a terminal), frontmatter given or made.
// description is --description, nil without it; current the copy's text for an edit, "" for none.
func memoryText(c *Ctx, name string, description *string, current string) (string, error) {
	var raw string
	if c.Interactive {
		tmp, err := os.MkdirTemp(os.TempDir(), "termag-memory-")
		if err != nil {
			return "", err
		}
		defer os.RemoveAll(tmp)
		file := filepath.Join(tmp, name+".md")
		seed := current
		if seed == "" {
			d := ""
			if description != nil {
				d = *description
			}
			seed = memoryFile(name, d, "\n")
		}
		if err := os.WriteFile(file, []byte(seed), 0o600); err != nil {
			return "", err
		}
		editor := c.Env["VISUAL"]
		if editor == "" {
			editor = c.Env["EDITOR"]
		}
		if editor == "" {
			editor = "vi"
		}
		if memExecInteractive(editor, []string{file}) != 0 {
			return "", newErr("failed", editor+" exited with an error; nothing written")
		}
		b, err := os.ReadFile(file)
		if err != nil {
			return "", err
		}
		raw = nodeUTF8(b)
	} else {
		if c.Stdin == nil {
			return "", usageError("Give the memory's body on stdin")
		}
		b, err := io.ReadAll(c.Stdin)
		if err != nil {
			return "", newErr("failed", err.Error())
		}
		raw = nodeUTF8(b)
	}
	f := parseFront(raw)
	if f.name != "" && f.name != name {
		return "", usageError(fmt.Sprintf("The frontmatter names %s, not %s", CompactJSON(f.name), CompactJSON(name)))
	}
	// description ?? front.description ?? (current ? parseFront(current).description : undefined)
	desc, has := "", false
	switch {
	case description != nil:
		desc, has = *description, true
	case f.hasDescription:
		desc, has = f.description, true
	case current != "":
		if cf := parseFront(current); cf.hasDescription {
			desc, has = cf.description, true
		}
	}
	if !has || jsTrim(desc) == "" {
		return "", usageError("A memory needs --description: one line saying what it is about, used to decide when it is relevant")
	}
	if crOrLF.MatchString(desc) || jsLen(desc) > memoryDescriptionChars {
		return "", usageError(fmt.Sprintf("--description is one line of at most %d characters", memoryDescriptionChars))
	}
	if jsTrim(f.body) == "" {
		return "", usageError("The memory's body is empty; use `termag space memory rm` to delete one")
	}
	return memoryFile(name, jsTrim(desc), f.body), nil
}

// checkWritable: under the memory cap, and no secret in it.
func checkWritable(text, rel string) ([]byte, error) {
	b := []byte(text)
	limit := capOf(rel)
	if float64(len(b)) > limit {
		return nil, usageError(fmt.Sprintf("A memory is at most %s KB (this one is %s KB); keep one fact per memory",
			jsNumber(limit/1024), jsNumber(math.Ceil(float64(len(b))/1024))))
	}
	if reason := secretReason(text); reason != "" {
		return nil, newErr("failed", fmt.Sprintf("Refusing to write %s: it %s. Remove the secret; space memory is read by every member's agents.", rel, reason))
	}
	return b, nil
}

// conditionalPut is one conditional PUT and its confirm, with the note. A lost condition is exit 6.
func conditionalPut(c *Ctx, api *Api, space, path string, data []byte, cond *writeCondition, note string) (written, error) {
	base := "/spaces/" + enc(space)
	bg := context.Background()
	var start uploadStart
	if err := api.Request(bg, "POST", base+"/files/upload", cond.addTo(newObject().Set("path", path).Set("size", len(data)).Set("contentType", "text/markdown")), &start); err != nil {
		return written{}, err
	}
	if start.Kind != "single" || start.URL == "" || start.Conditional == nil || !*start.Conditional {
		return written{}, newErr("failed", "This orchestrator cannot sign conditional writes yet; nothing written. `termag space put` writes without the check.")
	}
	req, err := http.NewRequest("PUT", start.URL, bytes.NewReader(data))
	if err != nil {
		return written{}, err
	}
	for k, v := range start.Headers {
		req.Header.Set(k, v)
	}
	res, err := c.s3Client().Do(req)
	if err != nil {
		return written{}, errors.New("fetch failed") // undici's TypeError message
	}
	_, _ = io.Copy(io.Discard, res.Body)
	res.Body.Close()
	if res.StatusCode == 412 || res.StatusCode == 409 {
		msg := fmt.Sprintf("%s:%s changed since you read it", space, path)
		if cond.ifNoneMatch {
			msg = fmt.Sprintf("%s:%s already exists; read it and use `termag space memory edit`, or pick another name", space, path)
		}
		return written{}, newErr("changed", msg)
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return written{}, newErr("failed", fmt.Sprintf("upload %s:%s: storage answered HTTP %d", space, path, res.StatusCode))
	}
	// The condition and the PUT's ETag go with the confirm, so the orchestrator checks the version again where storage didn't.
	etag := res.Header.Get("Etag")
	b := cond.addTo(newObject().Set("path", path))
	if etag != "" {
		b.Set("etag", etag)
	}
	if note != "" {
		b.Set("note", note)
	}
	var w *writtenResp
	if err := api.Request(bg, "POST", base+"/files/uploaded", b, &w); err != nil {
		return written{}, err
	}
	out := written{Size: float64(len(data)), Etag: etag}
	if w != nil {
		if w.Etag != nil {
			out.Etag = *w.Etag
		}
		out.VersionID = strOr(w.VersionID, "")
	}
	return out, nil
}

// noteArg is --note: trimmed, at most 200 characters, no secret; "" for none.
func noteArg(a *ParsedArgs) (string, error) {
	raw, _ := a.Str("note")
	note := jsTrim(raw)
	if note == "" {
		return "", nil
	}
	if jsLen(note) > 200 {
		return "", usageError("--note is at most 200 characters")
	}
	if len(findSecretsInText(note)) > 0 {
		return "", usageError("--note looks like it holds a secret")
	}
	return note, nil
}

func memCopyPath(home, space, rel string) string {
	return filepath.Join(append([]string{spaceDirOf(home, space), "files"}, strings.Split(rel, "/")...)...)
}

func readCopy(home, space, rel string) (string, bool) {
	b, err := os.ReadFile(memCopyPath(home, space, rel))
	if err != nil {
		return "", false
	}
	return nodeUTF8(b), true
}

func cmdMemAddEdit(c *Ctx, a *ParsedArgs, mode string) (int, error) {
	space, name := argAt(a, 1), argAt(a, 2)
	if space == "" || name == "" {
		desc := ""
		if mode == "add" {
			desc = "--description <text> "
		}
		return 0, usageError(fmt.Sprintf("Usage: termag space memory %s <space> <name> %s[--note <why>] < body", mode, desc))
	}
	if err := checkSpaceName(space); err != nil {
		return 0, err
	}
	rel, err := memoryRel(name)
	if err != nil {
		return 0, err
	}
	path := memoryRoot + rel
	note, err := noteArg(a)
	if err != nil {
		return 0, err
	}
	var description *string
	if d, ok := a.Str("description"); ok {
		description = &d
	}
	api, err := spaceApi(c, a)
	if err != nil {
		return 0, err
	}
	cond := &writeCondition{ifNoneMatch: true}
	current := ""
	if mode == "edit" {
		// The version this client last read (space get, memory ls/cat, or the sync, whichever came last;
		// spaceversions.go), not whatever is there now: a change made since is the conflict.
		state := readMemState(c.Home, space)
		inState := func() (localFile, bool) {
			if state == nil {
				return localFile{}, false
			}
			f, ok := state.files[rel]
			return f, ok
		}
		if _, ok := inState(); !ok && versionOf(c.Home, space, path) == nil {
			if _, err := syncSpace(c, api, space, syncOpts{}); err != nil {
				return 0, err
			}
			state = readMemState(c.Home, space)
		}
		read := ""
		if v := versionOf(c.Home, space, path); v != nil {
			read = v.Etag
		}
		if read == "" {
			if f, ok := inState(); ok {
				read = f.Etag
			}
		}
		if read == "" {
			return 0, newErr("not_found", fmt.Sprintf("No memory %s in %s (or it is withheld; see %s)", name, space, filepath.Join(spaceDirOf(c.Home, space), "index.md")))
		}
		cond = &writeCondition{ifMatch: read}
		current, _ = readCopy(c.Home, space, rel)
	}
	text, err := memoryText(c, name, description, current)
	if err != nil {
		return 0, err
	}
	data, err := checkWritable(text, rel)
	if err != nil {
		return 0, err
	}
	w, err := conditionalPut(c, api, space, path, data, cond, note)
	if err != nil {
		var ce *CliError
		if errors.As(err, &ce) && ce.Code == "changed" && mode == "edit" {
			// Show what the other writer left, so the agent can merge and try again.
			_, _ = syncSpace(c, api, space, syncOpts{})
			theirs, _ := readCopy(c.Home, space, rel)
			where := " is not readable here"
			if theirs != "" {
				where = " (now in " + filepath.Join(spaceDirOf(c.Home, space), "files", rel) + ")"
			}
			c.Err(ce.Message + ". Their version" + where + ":")
			if theirs != "" {
				c.Err(theirs)
			}
			c.Err("Merge your change into it and run the edit again.")
		}
		return 0, err
	}
	// The local copy follows at once, so the next edit compares with what was just written.
	_, _ = syncSpace(c, api, space, syncOpts{})
	remembering(c, rememberVersion(c, c.Home, space, path, w.Etag, w.VersionID, mode))
	if a.JSON {
		c.Out(JSONText(newObject().Set("space", space).Set("path", path).Set("bytes", len(data)).Set("mode", mode)))
		return ExitOK, nil
	}
	verb := "Updated"
	if mode == "add" {
		verb = "Added"
	}
	why := ""
	if note != "" {
		why = " (" + note + ")"
	}
	c.Out(fmt.Sprintf("%s %s:%s%s", verb, space, path, why))
	return ExitOK, nil
}

func cmdMemRm(c *Ctx, a *ParsedArgs) (int, error) {
	space, name := argAt(a, 1), argAt(a, 2)
	if space == "" || name == "" {
		return 0, usageError("Usage: termag space memory rm <space> <name> [--note <why>]")
	}
	if err := checkSpaceName(space); err != nil {
		return 0, err
	}
	rel, err := memoryRel(name)
	if err != nil {
		return 0, err
	}
	path := memoryRoot + rel
	note, err := noteArg(a)
	if err != nil {
		return 0, err
	}
	api, err := spaceApi(c, a)
	if err != nil {
		return 0, err
	}
	q := "/spaces/" + enc(space) + "/files?path=" + encodeURIComponent(path)
	if note != "" {
		q += "&note=" + encodeURIComponent(note)
	}
	raw, err := api.RequestRaw(context.Background(), "DELETE", q, nil)
	if err != nil {
		return 0, err
	}
	var r struct {
		OK bool `json:"ok"`
	}
	_ = json.Unmarshal(raw, &r)
	// Gone now: a later put of the path must not say it replaces the version read before (exit 6).
	remembering(c, forgetVersions(c.Home, space, path))
	_, _ = syncSpace(c, api, space, syncOpts{})
	if a.JSON {
		c.Out(JSONText(spreadInto(newObject().Set("space", space).Set("path", path), raw)))
	} else {
		c.Out(fmt.Sprintf("Deleted %s:%s (S3 keeps the old version)", space, path))
	}
	if r.OK {
		return ExitOK, nil
	}
	return ExitFailed, nil
}

type memLogEntry struct {
	At     string  `json:"at"`
	Action string  `json:"action"`
	Path   string  `json:"path"`
	Note   *string `json:"note"`
	Email  *string `json:"email"`
	Name   *string `json:"name"`
	Box    *string `json:"box"`
}

func cmdMemLog(c *Ctx, a *ParsedArgs) (int, error) {
	api, err := spaceApi(c, a)
	if err != nil {
		return 0, err
	}
	space, err := resolveSpace(c, api, argAt(a, 1), nil, false, false)
	if err != nil {
		return 0, err
	}
	if space == "" {
		return 0, usageError("Name the space: this box has no explicitly granted space")
	}
	since := "7d"
	if s, ok := a.Str("since"); ok {
		since = s
	}
	raw, err := api.RequestRaw(context.Background(), "GET", "/spaces/"+enc(space)+"/memory/log?since="+encodeURIComponent(since), nil)
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(JSONText(spreadInto(newObject().Set("space", space), raw)))
		return ExitOK, nil
	}
	var r struct {
		Entries []memLogEntry `json:"entries"`
	}
	_ = json.Unmarshal(raw, &r)
	if len(r.Entries) == 0 {
		c.Out(fmt.Sprintf("No changes to %s:.termag/ in the last %s.", space, since))
		return ExitOK, nil
	}
	rows := make([][]string, 0, len(r.Entries))
	for _, e := range r.Entries {
		who := "?"
		if e.Email != nil {
			who = *e.Email
		} else if e.Name != nil {
			who = *e.Name
		}
		if truthy(e.Box) {
			who += " (" + *e.Box + ")"
		}
		rows = append(rows, []string{
			strings.Replace(jsSlicePrefix(e.At, 16), "T", " ", 1),
			who,
			logFilePfx.ReplaceAllString(e.Action, ""),
			logRootPath.ReplaceAllString(e.Path, "$1"),
			strOr(e.Note, ""),
		})
	}
	c.Out(Table([]string{"WHEN", "WHO", "WHAT", "PATH", "WHY"}, rows))
	return ExitOK, nil
}

// ---- panes ----

// paneDir is ~/.termag/spaces/.panes/<key>: one interactive pane's frozen skills, keyed by project and workstream.
func paneDir(home, key string) (string, error) {
	if !paneKeyRE.MatchString(key) {
		return "", usageError("Not a pane key: " + CompactJSON(key))
	}
	return filepath.Join(spacesDir(home), ".panes", key), nil
}

// copyPlugin copies the sync's plugin: files 0444, folders 0755, as the sync leaves them.
func copyPlugin(from, to string) error {
	if err := os.MkdirAll(to, 0o755); err != nil {
		return err
	}
	entries, err := os.ReadDir(from)
	if err != nil {
		return err
	}
	for _, e := range entries {
		a, b := filepath.Join(from, e.Name()), filepath.Join(to, e.Name())
		switch {
		case e.IsDir():
			if err := copyPlugin(a, b); err != nil {
				return err
			}
		case e.Type().IsRegular():
			if err := copyFile(a, b); err != nil {
				return err
			}
			if err := os.Chmod(b, 0o444); err != nil {
				return err
			}
		}
	}
	return os.Chmod(to, 0o755)
}

func shWord(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

func exists(p string) bool { _, err := os.Stat(p); return err == nil }

// cmdMemPaneClaude prints the command an interactive Claude Code pane in a space starts with (backend
// services/launchCommand.ts types it): the path of a launcher that runs `claude --plugin-dir <this
// pane's skills> "$@"`, or nothing, in which case the pane runs plain `claude`. A fresh launch syncs
// (60 s) and freezes the space's plugin for the pane; a --resume keeps what its session started with,
// or none. Never fails the launch: anything wrong prints nothing.
func cmdMemPaneClaude(c *Ctx, a *ParsedArgs) (int, error) {
	key, _ := a.Str("key")
	dir, err := paneDir(c.Home, key)
	if err != nil {
		return ExitUsage, nil
	}
	plugin := filepath.Join(dir, "plugin")
	launcher := filepath.Join(dir, "claude")
	if a.Bool("resume") {
		if exists(filepath.Join(plugin, ".claude-plugin", "plugin.json")) && exists(launcher) {
			c.Out(launcher)
		}
		return ExitOK, nil
	}
	// Off, unreachable, an older orchestrator: the pane starts as plain claude.
	_ = func() (err error) {
		defer recoverInto(&err)
		api, err := spaceApi(c, a)
		if err != nil {
			return err
		}
		spaces, err := listSpaces(api)
		if err != nil {
			return err
		}
		space, err := resolveSpace(c, api, argAt(a, 1), spaces, true, true)
		if err != nil {
			return err
		}
		if _, err := checkInSpaces(c.Home, dir); err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Join(spacesDir(c.Home), ".panes"), 0o700); err != nil {
			return err
		}
		if _, err := checkInSpaces(c.Home, dir); err != nil {
			return err
		}
		if err := removeTree(c.Home, dir); err != nil {
			return err
		}
		if space == "" {
			return nil
		}
		sixty := 60 * time.Second
		if _, err := syncSpace(c, api, space, syncOpts{ifOlder: &sixty, spaces: spaces, haveSpaces: true}); err != nil {
			return err
		}
		state := readMemState(c.Home, space)
		source := filepath.Join(spaceDirOf(c.Home, space), "plugin")
		if state == nil || !state.Enabled || !exists(filepath.Join(source, ".claude-plugin", "plugin.json")) {
			return nil
		}
		to, err := checkInSpaces(c.Home, plugin)
		if err != nil {
			return err
		}
		if err := copyPlugin(source, to); err != nil {
			return err
		}
		var generation any
		if state.Generation != nil {
			generation = *state.Generation
		}
		if err := writeJSONAtomic(c.Home, filepath.Join(dir, "pane.json"), newObject().Set("space", space).Set("generation", generation).Set("at", isoString(c.now())), 0o600); err != nil {
			return err
		}
		// termag writes this file: a fixed exec of claude on PATH, with the pane's own plugin dir.
		target, err := checkInSpaces(c.Home, launcher)
		if err != nil {
			return err
		}
		if err := os.WriteFile(target, []byte("#!/bin/sh\nexec claude --plugin-dir "+shWord(plugin)+" \"$@\"\n"), 0o700); err != nil {
			return err
		}
		c.Out(launcher)
		return nil
	}()
	return ExitOK, nil
}
