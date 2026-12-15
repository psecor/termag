package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The writes of space memory (add, edit, rm), its change log and pane-claude, run by the Node CLI
// and by this one against fakeSpaces: stdout, stderr, exit codes, the requests that change something
// (with an S3 PUT's condition headers), and every file left under HOME must match.

// serveWrites answers the routes the writes use; false for any other (fakeSpaces.serve's own). Called with f.mu held.
//
//   - POST /spaces/:space/files/upload presigns a conditional PUT on the fake's S3, except a memory
//     named full-* (413 quota_exceeded), hot-* (429 rate_limited, Retry-After 30), cold-* (429, none)
//     and old-* (an orchestrator that can't sign conditions); a space the fake doesn't have is a 404;
//   - a stale ifMatch / ifNoneMatch is refused at the upload, 412 changed, before anything is signed, as
//     routes/spaces.ts does (refuseIfChanged);
//   - PUT /s3/:space/:path checks If-Match / If-None-Match against what is there (412): reached only when
//     raceOnPut writes between the signing and the PUT; s3fail-* is a 500;
//   - POST .../files/uploaded confirms; DELETE .../files deletes ({ ok: false } for nothing there);
//   - GET .../memory/log lists two changes, none for --since 0d.
func (f *fakeSpaces) serveWrites(w http.ResponseWriter, r *http.Request) bool {
	p := r.URL.Path
	if strings.HasPrefix(p, "/s3/") && r.Method == "PUT" {
		space, path, _ := strings.Cut(strings.TrimPrefix(p, "/s3/"), "/")
		body, _ := io.ReadAll(r.Body)
		f.writes = append(f.writes, fmt.Sprintf("PUT /s3/%s/%s If-Match=%q If-None-Match=%q %s", space, path, r.Header.Get("If-Match"), r.Header.Get("If-None-Match"), body))
		if body, ok := f.raceOnPut[space+":"+path]; ok {
			delete(f.raceOnPut, space+":"+path)
			f.files[space][path] = fakeFile{body, "2026-11-21T11:00:00.000Z"}
		}
		cur, there := f.files[space][path]
		switch {
		case strings.Contains(path, "/s3fail-"):
			w.WriteHeader(500)
			_, _ = w.Write([]byte("<Error><Code>InternalError</Code></Error>"))
		case r.Header.Get("If-None-Match") == "*" && there, r.Header.Get("If-Match") != "" && (!there || f.etag(cur.body) != r.Header.Get("If-Match")):
			w.WriteHeader(412)
			_, _ = w.Write([]byte("<Error><Code>PreconditionFailed</Code></Error>"))
		default:
			f.files[space][path] = fakeFile{string(body), "2026-11-20T10:00:00.000Z"}
			w.Header().Set("ETag", f.etag(string(body)))
			w.WriteHeader(200)
		}
		return true
	}
	api := strings.TrimPrefix(p, "/termag/api/cli/v1")
	if !strings.HasPrefix(api, "/spaces/") {
		return false
	}
	space, rest, _ := strings.Cut(strings.TrimPrefix(api, "/spaces/"), "/")
	route := r.Method + " " + rest
	if route != "POST files/upload" && route != "POST files/uploaded" && route != "DELETE files" && route != "GET memory/log" {
		return false
	}
	body, _ := io.ReadAll(r.Body)
	f.writes = append(f.writes, strings.TrimSpace(r.Method+" "+strings.TrimPrefix(r.URL.RequestURI(), "/termag/api/cli/v1")+" "+string(body)))
	files, known := f.files[space]
	if !known {
		f.writeJSON(w, 404, `{"error":"Not found","code":"not_found"}`)
		return true
	}
	var in map[string]any
	_ = json.Unmarshal(body, &in)
	path, _ := in["path"].(string)
	name := strings.TrimSuffix(filepath.Base(path), ".md")
	switch route {
	case "POST files/upload":
		// As routes/spaces.ts (refuseIfChanged, changedBody): a stale condition is refused before anything is signed.
		cur, there := files[path]
		m, hasMatch := in["ifMatch"].(string)
		changed := func(msg, yours string, now any) bool {
			// changedBody: the last writer (store.lastWrite) is named on every conflict, a removal's too.
			b, _ := json.Marshal(map[string]any{"error": msg, "code": "changed", "path": path, "yours": yours, "now": now,
				"by": "bo@example.com", "box": "bobox", "at": "2026-11-21T10:00:00.000Z"})
			f.writeJSON(w, 412, string(b))
			return true
		}
		who := " by bo@example.com (bobox) at 2026-11-21T10:00:00.000Z"
		switch {
		case in["ifNoneMatch"] == "*" && there:
			return changed(fmt.Sprintf("%s:%s already exists (now %s%s)", space, path, f.etag(cur.body), who), "new", f.etag(cur.body))
		case hasMatch && !there:
			return changed(fmt.Sprintf("%s:%s changed since you read it (yours %s, now gone%s)", space, path, m, who), m, nil)
		case hasMatch && f.etag(cur.body) != m:
			return changed(fmt.Sprintf("%s:%s changed since you read it (yours %s, now %s%s)", space, path, m, f.etag(cur.body), who), m, f.etag(cur.body))
		}
		switch {
		case strings.HasPrefix(name, "full-"):
			f.writeJSON(w, 413, fmt.Sprintf(`{"error":"%s is over its quota (107374182412 of 107374182400 bytes, history included)","code":"quota_exceeded"}`, space))
		case strings.HasPrefix(name, "hot-"):
			w.Header().Set("Retry-After", "30")
			f.writeJSON(w, 429, `{"error":"Too many requests; slow down","code":"rate_limited"}`)
		case strings.HasPrefix(name, "cold-"):
			f.writeJSON(w, 429, `{"error":"Too many requests; slow down","code":"rate_limited"}`)
		case strings.HasPrefix(name, "old-"):
			f.writeJSON(w, 200, fmt.Sprintf(`{"kind":"single","path":%q,"url":%q,"headers":{}}`, path, f.srv.URL+"/s3/"+space+"/"+path))
		default:
			headers := `{"Content-Type":"text/markdown"}`
			if m, ok := in["ifMatch"].(string); ok {
				headers = fmt.Sprintf(`{"Content-Type":"text/markdown","If-Match":%q}`, m)
			} else if in["ifNoneMatch"] == "*" {
				headers = `{"Content-Type":"text/markdown","If-None-Match":"*"}`
			}
			f.writeJSON(w, 200, fmt.Sprintf(`{"kind":"single","path":%q,"url":%q,"method":"PUT","headers":%s,"conditional":true}`, path, f.srv.URL+"/s3/"+space+"/"+path, headers))
		}
	case "POST files/uploaded":
		file := files[path]
		f.writeJSON(w, 200, fmt.Sprintf(`{"size":%d,"etag":%q,"versionId":"v-%s","path":%q}`, len(file.body), f.etag(file.body), f.etag(file.body)[1:7], path))
	case "DELETE files":
		path = r.URL.Query().Get("path")
		if _, ok := files[path]; !ok {
			f.writeJSON(w, 200, `{"ok":false,"deleted":0}`)
			return true
		}
		delete(files, path)
		f.writeJSON(w, 200, `{"ok":true,"deleted":1}`)
	case "GET memory/log":
		if r.URL.Query().Get("since") == "0d" {
			f.writeJSON(w, 200, `{"since":"2026-11-20T10:00:00.000Z","entries":[]}`)
			return true
		}
		f.writeJSON(w, 200, `{"since":"2026-11-13T10:00:00.000Z","entries":[`+
			`{"at":"2026-11-19T08:30:12.000Z","action":"file.saved","path":".termag/memory/a.md","bytes":40,"note":"keep it current","email":"bo@example.com","name":"Bo","box":"bobox"},`+
			`{"at":"2026-11-18T07:00:00.000Z","action":"file.moved","path":".termag/memory/x.md -> .termag/memory/y.md","bytes":null,"note":null,"email":null,"name":"Me","box":null},`+
			`{"at":"2026-11-17T07:00:00.000Z","action":"file.deleted","path":".termag/memory/z.md","bytes":null,"note":null,"email":null,"name":null,"box":null}]}`)
	}
	return true
}

func memoryWriteSteps() []parityStep {
	long := strings.Repeat("n", 201)
	return []parityStep{
		// Usage, in Node's order.
		{name: "add usage", args: []string{"space", "memory", "add"}},
		{name: "add no name", args: []string{"space", "memory", "add", "s1"}},
		{name: "edit no name", args: []string{"space", "memory", "edit", "s1"}},
		{name: "add bad space", args: []string{"space", "memory", "add", "Bad!", "x"}},
		{name: "add bad name", args: []string{"space", "memory", "add", "s1", "Bad_Name", "--description", "d"}, stdin: "b\n"},
		{name: "add long note", args: []string{"space", "memory", "add", "s1", "x", "--description", "d", "--note", long}, stdin: "b\n"},
		{name: "add secret note", args: []string{"space", "memory", "add", "s1", "x", "--description", "d", "--note", "tmag_ABCDEFGHIJKLMNOPQRS"}, stdin: "b\n"},
		{name: "add no description", args: []string{"space", "memory", "add", "s1", "x"}, stdin: "just a body\n"},
		{name: "add blank description", args: []string{"space", "memory", "add", "s1", "x", "--description", "  "}, stdin: "b\n"},
		{name: "add two-line description", args: []string{"space", "memory", "add", "s1", "x", "--description", "one\ntwo"}, stdin: "b\n"},
		{name: "add empty body", args: []string{"space", "memory", "add", "s1", "x", "--description", "d"}, stdin: "\n \n"},
		{name: "add other name", args: []string{"space", "memory", "add", "s1", "x"}, stdin: "---\nname: y\ndescription: d\n---\nb\n"},
		{name: "add too big", args: []string{"space", "memory", "add", "s1", "x", "--description", "d"}, stdin: strings.Repeat("x", 9000)},
		{name: "add secret", args: []string{"space", "memory", "add", "s1", "x", "--description", "d"}, stdin: "token tmag_ABCDEFGHIJKLMNOPQRS\n"},
		// Written.
		{name: "add", args: []string{"space", "memory", "add", "s1", "new-fact", "--description", " A new fact ", "--note", " seen in CI "}, stdin: "\n\nThe build needs Go 1.24."},
		{name: "add again", args: []string{"space", "memory", "add", "s1", "new-fact", "--description", "again"}, stdin: "b\n"},
		{name: "add front json", args: []string{"space", "memory", "add", "s1", "fronted", "--json"}, stdin: "---\nname: fronted\ndescription: \"From the frontmatter\"\n---\nbody é\n"},
		// The refusals: 413 is exit 7, 429 exit 8, 404 exit 3, an old orchestrator and S3's 500 exit 1.
		{name: "add quota", args: []string{"space", "memory", "add", "s1", "full-x", "--description", "d"}, stdin: "b\n"},
		{name: "add quota json", args: []string{"space", "memory", "add", "s1", "full-x", "--description", "d", "--json"}, stdin: "b\n"},
		{name: "add throttled", args: []string{"space", "memory", "add", "s1", "hot-x", "--description", "d"}, stdin: "b\n"},
		{name: "add throttled json", args: []string{"space", "memory", "add", "s1", "hot-x", "--description", "d", "--json"}, stdin: "b\n"},
		{name: "add throttled no retry-after", args: []string{"space", "memory", "add", "s1", "cold-x", "--description", "d"}, stdin: "b\n"},
		{name: "add old orchestrator", args: []string{"space", "memory", "add", "s1", "old-x", "--description", "d"}, stdin: "b\n"},
		{name: "add storage fails", args: []string{"space", "memory", "add", "s1", "s3fail-x", "--description", "d"}, stdin: "b\n"},
		{name: "add unknown space", args: []string{"space", "memory", "add", "s9", "x", "--description", "d"}, stdin: "b\n"},
		{name: "add unknown space json", args: []string{"space", "memory", "add", "s9", "x", "--description", "d", "--json"}, stdin: "b\n"},
		// Edit: the version read last, the description kept, a conflict with their version shown.
		{name: "edit missing", args: []string{"space", "memory", "edit", "s1", "nope"}, stdin: "b\n"},
		{name: "edit", args: []string{"space", "memory", "edit", "s1", "a", "--note", "fix"}, stdin: "new body for a\n"},
		{name: "edit json", args: []string{"space", "memory", "edit", "s1", "a", "--description", "Renamed fact", "--json"}, stdin: "newer body\n"},
		{name: "edit conflict", args: []string{"space", "memory", "edit", "s1", "a"}, stdin: "mine\n", before: func(f *fakeSpaces) {
			f.files["s1"][".termag/memory/a.md"] = fakeFile{"---\nname: a\ndescription: Theirs\n---\ntheir body\n", "2026-11-21T10:00:00.000Z"}
		}},
		{name: "edit after conflict", args: []string{"space", "memory", "edit", "s1", "a"}, stdin: "merged\n"},
		// A write between the signing and the PUT: storage refuses the condition the orchestrator passed (exit 6 too).
		{name: "edit raced at storage", args: []string{"space", "memory", "edit", "s1", "a"}, stdin: "mine again\n", before: func(f *fakeSpaces) {
			f.raceOnPut["s1:.termag/memory/a.md"] = "---\nname: a\ndescription: Raced\n---\nraced body\n"
		}},
		{name: "add raced at storage", args: []string{"space", "memory", "add", "s1", "late", "--description", "d"}, stdin: "b\n", before: func(f *fakeSpaces) {
			f.raceOnPut["s1:.termag/memory/late.md"] = "---\nname: late\ndescription: first\n---\nfirst\n"
		}},
		{name: "edit no frontmatter", args: []string{"space", "memory", "edit", "s1", "nofront", "--description", "d"}, stdin: "b\n"},
		{name: "edit after a removal", args: []string{"space", "memory", "edit", "s1", "nofront"}, stdin: "b\n", before: func(f *fakeSpaces) {
			delete(f.files["s1"], ".termag/memory/nofront.md")
		}},
		// rm.
		{name: "rm usage", args: []string{"space", "memory", "rm", "s1"}},
		{name: "rm bad name", args: []string{"space", "memory", "rm", "s1", "A"}},
		{name: "rm", args: []string{"space", "memory", "rm", "s1", "new-fact", "--note", "superseded"}},
		{name: "rm gone", args: []string{"space", "memory", "rm", "s1", "new-fact"}},
		{name: "rm json", args: []string{"space", "memory", "rm", "s1", "fronted", "--json"}},
		{name: "rm unknown space", args: []string{"space", "memory", "rm", "s9", "x"}},
		// log.
		{name: "log", args: []string{"space", "memory", "log", "s1"}},
		{name: "log json", args: []string{"space", "memory", "log", "s1", "--since", "30d", "--json"}},
		{name: "log none", args: []string{"space", "memory", "log", "s1", "--since", "0d"}},
		{name: "log default space", args: []string{"space", "memory", "log"}},
		{name: "log bad space", args: []string{"space", "memory", "log", "Bad!"}},
		{name: "log unknown space", args: []string{"space", "memory", "log", "s9", "--json"}},
		// pane-claude: never fails a launch; a bad key is exit 2 with nothing said.
		{name: "pane bad key", args: []string{"space", "memory", "pane-claude", "s1", "--key", "a/b"}},
		{name: "pane resume none", args: []string{"space", "memory", "pane-claude", "s1", "--key", "p1--main", "--resume"}},
		{name: "pane", args: []string{"space", "memory", "pane-claude", "s1", "--key", "p1--main"}},
		{name: "pane resume", args: []string{"space", "memory", "pane-claude", "--key", "p1--main", "--resume"}},
		{name: "pane unknown space", args: []string{"space", "memory", "pane-claude", "s9", "--key", "p1--other"}},
		{name: "pane no skills", args: []string{"space", "memory", "pane-claude", "s2", "--key", "p1--s2"}},
		{name: "pane memory off", args: []string{"space", "memory", "pane-claude", "s2", "--key", "p1--off"}, before: func(f *fakeSpaces) { f.memory404 = true }},
		{name: "pane after off", args: []string{"space", "memory", "pane-claude", "s2", "--key", "p1--off", "--resume"}},
	}
}

func runWriteScript(t *testing.T, f *fakeSpaces, cli []string, home string, steps []parityStep) ([]string, []string) {
	f.reset()
	freshHome(t, home, f.srv.URL)
	var outs []string
	for _, s := range steps {
		f.mu.Lock()
		f.writes = nil
		if s.before != nil {
			s.before(f)
		}
		f.mu.Unlock()
		r := runCLI(t, append(append([]string(nil), cli...), s.args...), home, s.stdin)
		f.mu.Lock()
		writes := strings.Join(f.writes, "\n")
		f.mu.Unlock()
		outs = append(outs, fmt.Sprintf("== %s (exit %d)\n%s\n-- stderr\n%s\n-- requests\n%s", s.name, r.code, memoryNormalize(r.stdout), memoryNormalize(r.stderr), memoryNormalize(writes)))
	}
	return outs, snapshot(t, home)
}

func TestSpaceMemoryWritesMatchNode(t *testing.T) {
	node, script := memoryNodeCLI(t)
	goBin := goBinary(t)
	f := newFakeSpaces()
	defer f.srv.Close()
	home := filepath.Join(t.TempDir(), "home")
	defer chmodWritable(home)
	steps := memoryWriteSteps()
	nodeOut, nodeFS := runWriteScript(t, f, []string{node, script}, home, steps)
	goOut, goFS := runWriteScript(t, f, []string{goBin}, home, steps)
	for i := range steps {
		if nodeOut[i] != goOut[i] {
			t.Errorf("step %s differs:\n--- node\n%s\n--- go\n%s", steps[i].name, nodeOut[i], goOut[i])
		}
	}
	if strings.Join(nodeFS, "\n") != strings.Join(goFS, "\n") {
		t.Errorf("files differ:\n--- node\n%s\n--- go\n%s", strings.Join(nodeFS, "\n"), strings.Join(goFS, "\n"))
	}
	if os.Getenv("TERMAG_PARITY_DUMP") != "" {
		t.Log(strings.Join(goOut, "\n"))
	}
	paritySaveDemo(t, "space-memory", nodeOut, goOut)
	if t.Failed() {
		return
	}
	// Each conflict step ends the way it is named for, not merely somewhere in the script.
	byStep := map[string]struct {
		exit int
		want string
	}{
		"add again":             {6, "already exists (now "},
		"edit conflict":         {6, "Their version (now in"},
		"edit after conflict":   {0, "Updated s1:.termag/memory/a.md"},
		"edit raced at storage": {6, "changed since you read it. Their version (now in"},
		"add raced at storage":  {6, "already exists; read it and use `termag space memory edit`"},
		"edit after a removal":  {6, "now gone by bo@example.com (bobox) at 2026-11-21T10:00:00.000Z). Their version is not readable here"},
	}
	for i, st := range steps {
		w, ok := byStep[st.name]
		if !ok {
			continue
		}
		if !strings.HasPrefix(goOut[i], fmt.Sprintf("== %s (exit %d)\n", st.name, w.exit)) || !strings.Contains(goOut[i], w.want) {
			t.Errorf("step %s: want exit %d and %q:\n%s", st.name, w.exit, w.want, goOut[i])
		}
		delete(byStep, st.name)
	}
	for name := range byStep {
		t.Errorf("no step named %q", name)
	}
	// The script reaches the paths it names.
	all := strings.Join(goOut, "\n")
	for _, want := range []string{"(exit 7)", "(exit 8)", "(exit 6)", "Their version (now in", "Their version is not readable here", "Added s1:.termag/memory/new-fact.md (seen in CI)",
		"Deleted s1:.termag/memory/new-fact.md", "keep it current", "No changes to s1:.termag/", "/.panes/p1--main/claude", "If-Match=\"\\\""} {
		if !strings.Contains(all, want) {
			t.Errorf("the script never printed %q", want)
		}
	}
}

// At a terminal, add and edit open $VISUAL (else $EDITOR, else vi) on the memory, seeded with the
// current copy or a fresh frontmatter; an editor that fails writes nothing.
func TestMemoryTextOpensTheEditor(t *testing.T) {
	saved := memExecInteractive
	defer func() { memExecInteractive = saved }()
	var ran []string
	var seeded string
	edit := func(to string, code int) func(string, []string) int {
		return func(cmd string, args []string) int {
			ran = append(ran, cmd)
			b, _ := os.ReadFile(args[0])
			seeded = string(b)
			if to != "" {
				_ = os.WriteFile(args[0], []byte(to), 0o600)
			}
			return code
		}
	}
	d := "What it is about"
	c := &Ctx{Interactive: true, Env: map[string]string{"EDITOR": "nano"}}
	memExecInteractive = edit("---\nname: x\ndescription: kept\n---\nedited body\n", 0)
	got, err := memoryText(c, "x", &d, "")
	if err != nil || got != "---\nname: x\ndescription: What it is about\n---\nedited body\n" {
		t.Fatalf("got %q, %v", got, err)
	}
	if seeded != "---\nname: x\ndescription: What it is about\n---\n" || ran[0] != "nano" {
		t.Errorf("seeded %q with %v", seeded, ran)
	}
	c.Env["VISUAL"] = "code -w"
	memExecInteractive = edit("", 0)
	cur := "---\nname: x\ndescription: Old\n---\nold body\n"
	if got, err := memoryText(c, "x", nil, cur); err != nil || got != cur || seeded != cur || ran[1] != "code -w" {
		t.Errorf("edit of the current copy: %q, %v, seeded %q, ran %v", got, err, seeded, ran)
	}
	memExecInteractive = edit("", 1)
	if _, err := memoryText(c, "x", &d, ""); err == nil || err.Error() != "code -w exited with an error; nothing written" {
		t.Errorf("a failed editor: %v", err)
	}
}

// paritySaveDemo writes what each CLI printed to $TERMAG_PARITY_DEMO/<name>.{node,go}.txt, for a PR's demo.
func paritySaveDemo(t *testing.T, name string, node, goOut []string) {
	dir := os.Getenv("TERMAG_PARITY_DEMO")
	if dir == "" {
		return
	}
	for ext, out := range map[string][]string{"node": node, "go": goOut} {
		if err := os.WriteFile(filepath.Join(dir, name+"."+ext+".txt"), []byte(strings.Join(out, "\n")+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}
