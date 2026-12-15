package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// The environments envManageFake knows, as the orchestrator sends them (written out, so the escapes,
// number forms and key orders the CLIs must reprint as JS does are the fixture's own).
var envManageStore = map[string]string{
	"shop": `{"id":"e1","name":"shop","kind":"inline","definition":{"$schema":"https://termag/env.json","repos":["example-org/web"],"resources":"large"},` +
		`"updatedAt":"2026-11-20T09:05:00.000Z","createdBy":{"email":"a@b.c","name":"Ann"},"updatedBy":{"email":"a@b.c","name":"Ann"},"visibility":"personal","owner":{"email":"a@b.c","name":"Ann"}}`,
	"full-stack": `{"id":"e2","name":"full-stack","kind":"pointer","file":{"repo":"example-org/webapp","branch":null,"path":".termag/environment.json"},` +
		`"updatedAt":"2026-11-21T17:45:00.000Z","createdBy":null,"updatedBy":{"email":"kai@b.c","name":""},"visibility":"shared","owner":null}`,
	"gone": `{"id":"e3","name":"gone","kind":"pointer","file":{"repo":"example-org/api","branch":"next","path":"env.json"},` +
		`"updatedAt":null,"createdBy":null,"updatedBy":null,"visibility":"shared","owner":{"email":"old@b.c","name":""}}`,
	"odd": `{"id":"e4","name":"odd","kind":"inline","definition":{"repos":[{"repo":"example-org/web"}],"note":"café <&> \"q\"","n":1.50,"big":1e3,"ts":1700000000000000256,"tiny":0.0000001,"2":"two","1":"one","nested":{"b":1,"a":[true,null]}},` +
		`"updatedAt":"2026-11-22T00:00:00.000Z","createdBy":null,"updatedBy":{"email":"a@b.c","name":"Ann"},"visibility":"personal","owner":{"email":"a@b.c","name":"Ann"},"resolved":"kept?"}`,
}

var envManageResolved = map[string]string{
	"shop":       `{"repos":[{"repo":"example-org/web"},{"repo":"example-org/api","branch":"next","path":"svc"},{"repo":"example-org/docs","path":"site"}],"size":"large","warnings":["example-org/docs has no default branch yet","é"]}`,
	"full-stack": `{"repos":[{"repo":"example-org/webapp","branch":"main"}],"size":{"cpu":4,"memGiB":16.0},"warnings":[]}`,
	"odd":        `{"repos":[],"size":null,"warnings":[]}`,
}

var envManageEvents = map[string]string{
	"shop": `{"events":[` +
		`{"id":"v9","at":"2026-11-23T10:00:00.000Z","action":"environment.visibility","actor":{"email":"a@b.c","name":"Ann"},"before":{"name":"shop","kind":"inline","definition":{},"visibility":"personal"},"after":{"name":"shop","kind":"inline","definition":{},"visibility":"shared"}},` +
		`{"id":"v8","at":"2026-11-23T09:00:00.000Z","action":"environment.visibility","actor":null,"before":null,"after":{"name":"shop","kind":"inline","definition":{},"visibility":"personal"}},` +
		`{"id":"v7","at":"2026-11-23T08:00:00.000Z","action":"environment.visibility","actor":null,"before":null,"after":null},` +
		`{"id":"v6","at":"2026-11-22T10:00:00.000Z","action":"environment.update","actor":{"email":"kai@b.c","name":""},` +
		`"before":{"name":"shop","kind":"inline","definition":{"$schema":"x","repos":["example-org/web"],"resources":"small","old":true,"same":{"a":1}}},` +
		`"after":{"name":"shop","kind":"inline","definition":{"$schema":"y","repos":["example-org/web","example-org/api"],"resources":"small","new":{"a":1.0,"s":"é"},"same":{"a":1},"3":3}}},` +
		`{"id":"v5","at":"2026-11-21T10:00:00.000Z","action":"environment.update","actor":{"email":"a@b.c","name":"Ann"},` +
		`"before":{"name":"shop-old","kind":"pointer","file":{"repo":"example-org/web","branch":null,"path":"a.json"}},"after":{"name":"shop","kind":"pointer","file":{"repo":"example-org/web","branch":"dev","path":"a.json"}}},` +
		`{"id":"v4","at":"2026-11-20T10:00:00.000Z","action":"environment.update","actor":{"email":"a@b.c","name":"Ann"},` +
		`"before":{"name":"shop","kind":"pointer","file":{"repo":"example-org/web","branch":null,"path":"a.json"}},"after":{"name":"shop","kind":"inline","definition":{"$schema":"x"}}},` +
		`{"id":"v3","at":"2026-11-19T10:00:00.000Z","action":"environment.update","actor":{"email":"a@b.c","name":"Ann"},` +
		`"before":{"name":"shop","kind":"pointer","file":{"repo":"example-org/web","branch":null,"path":"a.json"}},"after":{"name":"shop","kind":"pointer","file":{"repo":"example-org/web","branch":null,"path":"a.json"}}},` +
		`{"id":"v2","at":"2026-11-18T10:00:00.000Z","action":"environment.delete","actor":null,"before":{"name":"shop","kind":"pointer","file":{"repo":"example-org/web","branch":null,"path":"a.json"}},"after":null},` +
		`{"id":"v1","at":"2026-11-17T10:00:00.000Z","action":"environment.create","actor":{"email":"a@b.c","name":"Ann"},"before":null,"after":{"name":"shop","kind":"inline","definition":{"$schema":"x","repos":["example-org/web"]}}},` +
		`{"id":"v0","at":null,"action":"environment.archive","actor":{"email":"a@b.c","name":"Ann"},"before":null,"after":{"name":"shop","kind":"inline","definition":{}}}` +
		`]}`,
	"full-stack": `{"events":[]}`,
}

// envManageFake is the orchestrator's environment routes for show, edit, share, unshare, history and
// delete: envManageStore's environments; "hot" is a 429 rate_limited with a Retry-After (exit 8) and
// "full" a 413 quota_exceeded (exit 7) on every route; full-stack and theirs are shared and refuse
// a non-admin's change with 403 environment_admin_only. Records every request but /usage.
type envManageFake struct {
	mu       sync.Mutex
	requests []string
}

func (f *envManageFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	reply := func(status int, body string) { w.WriteHeader(status); _, _ = w.Write([]byte(body)) }
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+path+" "+string(body)))
	f.mu.Unlock()
	rest := strings.Split(strings.TrimPrefix(path, "/environments/"), "/")
	name, sub := rest[0], ""
	if len(rest) > 1 {
		sub = rest[1]
	}
	adminOnly := func(what string) {
		reply(403, `{"error":"Only an admin `+what+` a shared environment","code":"environment_admin_only"}`)
	}
	switch {
	case !strings.HasPrefix(path, "/environments/"):
		reply(404, `{"error":"No such CLI endpoint","code":"not_found"}`)
	case name == "hot":
		w.Header().Set("Retry-After", "30")
		reply(429, `{"error":"Too many requests; slow down","code":"rate_limited"}`)
	case name == "full":
		reply(413, `{"error":"This account is over its environment quota","code":"quota_exceeded"}`)
	case r.Method == "GET" && sub == "":
		env, ok := envManageStore[name]
		if !ok {
			reply(404, `{"error":"No environment `+name+`","code":"not_found"}`)
			return
		}
		reply(200, `{"environment":`+env+`}`)
	case r.Method == "GET" && sub == "resolved":
		if res, ok := envManageResolved[name]; ok {
			reply(200, res)
			return
		}
		reply(502, `{"error":"GitHub did not answer","code":"failed"}`)
	case r.Method == "GET" && sub == "events":
		if ev, ok := envManageEvents[name]; ok {
			reply(200, ev)
			return
		}
		reply(404, `{"error":"No environment `+name+`","code":"not_found"}`)
	case r.Method == "PUT" && sub == "":
		var in map[string]any
		_ = json.Unmarshal(body, &in)
		if name == "full-stack" || name == "theirs" {
			adminOnly("changes")
			return
		}
		env, ok := envManageStore[name]
		if !ok {
			reply(404, `{"error":"No environment `+name+`","code":"not_found"}`)
			return
		}
		if _, problem := envParseInput(in); problem != "" {
			out, _ := json.Marshal(map[string]any{"error": problem, "code": "invalid_environment"})
			reply(400, string(out))
			return
		}
		// The same definition again changes nothing.
		changed := !strings.Contains(string(body), `\"resources\":\"large\"`)
		reply(200, `{"environment":`+env+`,"changed":`+map[bool]string{true: "true", false: "false"}[changed]+`}`)
	case r.Method == "POST" && sub == "visibility":
		var in map[string]any
		_ = json.Unmarshal(body, &in)
		to, _ := in["visibility"].(string)
		switch name {
		case "theirs":
			adminOnly("shares or unshares")
		case "shop":
			if to == "shared" {
				reply(400, `{"error":"a shared environment runs from a file on a repository's default branch, not inline JSON","code":"environment_not_shareable"}`)
				return
			}
			reply(200, `{"environment":`+envManageStore["shop"]+`,"changed":false}`)
		case "full-stack":
			if to == "shared" {
				reply(200, `{"environment":`+envManageStore["full-stack"]+`,"changed":false}`)
				return
			}
			reply(200, `{"environment":`+strings.Replace(strings.Replace(envManageStore["full-stack"], `"owner":null`, `"owner":{"email":"kai@b.c","name":""}`, 1), `"shared"`, `"personal"`, 1)+`,"changed":true}`)
		case "gone":
			if to == "shared" {
				reply(200, `{"environment":`+envManageStore["gone"]+`,"changed":true}`)
				return
			}
			reply(200, `{"environment":`+strings.Replace(envManageStore["gone"], `"shared"`, `"personal"`, 1)+`,"changed":true}`)
		default:
			reply(404, `{"error":"No environment `+name+`","code":"not_found"}`)
		}
	case r.Method == "DELETE" && sub == "":
		switch {
		case name == "full-stack" || name == "theirs":
			adminOnly("deletes")
		case envManageStore[name] != "":
			reply(200, `{"ok":true}`)
		default:
			reply(404, `{"error":"No environment `+name+`","code":"not_found"}`)
		}
	default:
		reply(404, `{"error":"No such CLI endpoint","code":"not_found"}`)
	}
}

func envManageLines(dir string) [][]string {
	p := func(n string) string { return filepath.Join(dir, n) }
	return [][]string{
		// show
		{"environment", "show"},
		{"environment", "show", "shop"},
		{"environment", "show", "shop", "--json"},
		{"env", "show", "full-stack"},
		{"environment", "show", "full-stack", "--json"},
		{"environment", "show", "gone"},
		{"environment", "show", "gone", "--json"},
		{"environment", "show", "odd"},
		{"environment", "show", "odd", "--json"},
		{"environment", "show", "nope"},
		{"environment", "show", "nope", "--json"},
		{"environment", "show", "a b/c"},
		{"environment", "show", "hot"},
		{"environment", "show", "hot", "--json"},
		{"environment", "show", "full"},
		{"environment", "show", "full", "--json"},
		{"environment", "show", "shop", "extra"},
		// edit
		{"environment", "edit"},
		{"environment", "edit", "shop"},
		{"environment", "edit", "shop", "x.json"},
		{"environment", "edit", "shop", "--file", p("def.json")},
		{"environment", "edit", "shop", "--file", p("def.json"), "--json"},
		{"environment", "edit", "shop", "--file", p("small.json")},
		{"environment", "edit", "shop", "--file", p("small.json"), "--json"},
		{"environment", "edit", "shop", "--file", p("missing.json")},
		{"environment", "edit", "shop", "--file", p("norepos.json")},
		{"environment", "edit", "shop", "--file", p("notjson")},
		{"environment", "edit", "shop", "--pointer", "example-org/web:dev:env.json"},
		{"environment", "edit", "shop", "--pointer", "acme"},
		{"environment", "edit", "shop", "--pointer", "a/b", "--file", p("def.json")},
		{"env", "edit", "full-stack", "--pointer", "example-org/webapp:main"},
		{"environment", "edit", "full-stack", "--file", p("def.json"), "--json"},
		{"environment", "edit", "theirs", "-"},
		{"environment", "edit", "nope", "--file", p("def.json")},
		{"environment", "edit", "hot", "--file", p("def.json")},
		{"environment", "edit", "full", "--file", p("def.json"), "--json"},
		// share and unshare
		{"environment", "share"},
		{"environment", "share", "full-stack"},
		{"environment", "share", "full-stack", "--json"},
		{"environment", "share", "gone"},
		{"environment", "share", "shop"},
		{"environment", "share", "theirs"},
		{"environment", "share", "theirs", "--json"},
		{"environment", "share", "nope"},
		{"environment", "share", "hot"},
		{"environment", "unshare"},
		{"environment", "unshare", "full-stack"},
		{"environment", "unshare", "full-stack", "--json"},
		{"env", "unshare", "gone"},
		{"environment", "unshare", "shop"},
		{"environment", "unshare", "theirs"},
		{"environment", "unshare", "full", "--json"},
		{"environment", "unshare", "shop", "x"},
		// history
		{"environment", "history"},
		{"environment", "history", "shop"},
		{"environment", "history", "shop", "--json"},
		{"environment", "history", "full-stack"},
		{"environment", "history", "full-stack", "--json"},
		{"environment", "history", "nope"},
		{"environment", "history", "hot", "--json"},
		{"environment", "history", "full"},
		// delete (and its aliases): no terminal, so --yes or a usage error
		{"environment", "delete"},
		{"environment", "delete", "shop"},
		{"environment", "delete", "shop", "--json"},
		{"environment", "delete", "shop", "--yes"},
		{"environment", "delete", "shop", "--yes", "--json"},
		{"environment", "rm", "gone", "--yes"},
		{"env", "rm", "shop", "--yes"},
		{"env", "delete", "shop", "--yes"},
		{"environment", "delete", "full-stack", "--yes"},
		{"environment", "delete", "full-stack", "--yes", "--json"},
		{"environment", "delete", "nope", "--yes"},
		{"environment", "delete", "hot", "--yes"},
		{"environment", "delete", "full", "--yes", "--json"},
	}
}

func envManageFiles(t *testing.T, dir string) {
	t.Helper()
	for name, body := range map[string]string{
		"def.json":     `{"repos":["example-org/web"],"resources":"large"}`,
		"small.json":   `{"repos":["example-org/web"],"resources":"small"}`,
		"norepos.json": `{"repos":[]}`,
		"notjson":      `{"repos":`,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// Node and Go print the same, byte for byte, exit the same and send the same requests, for each
// line of show, edit, share, unshare, history and delete.
func TestEnvironmentManageMatchesNode(t *testing.T) {
	dir := t.TempDir()
	envManageFiles(t, dir)
	for _, argv := range envManageLines(dir) {
		t.Run(strings.Join(argv, " "), func(t *testing.T) {
			t.Parallel()
			var mu sync.Mutex
			var fakes []*envManageFake
			node, goOut := parityRun(t, func() http.Handler {
				f := &envManageFake{}
				mu.Lock()
				fakes = append(fakes, f)
				mu.Unlock()
				return f
			}, argv...)
			if os.Getenv("PARITY_DEBUG") != "" {
				t.Logf("Node:\n%s", node)
			}
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if len(fakes) == 2 && strings.Join(fakes[0].requests, "\n") != strings.Join(fakes[1].requests, "\n") {
				t.Errorf("requests:\nNode %q\nGo   %q", fakes[0].requests, fakes[1].requests)
			}
		})
	}
}

// A definition piped in (`-`) is edited the same by Node and Go: output, exit code and the request.
func TestEnvironmentEditFromStdinMatchesNode(t *testing.T) {
	for _, tc := range []struct {
		stdin string
		argv  []string
	}{
		{`{"repos":["example-org/web"],"resources":"small"}`, []string{"environment", "edit", "shop", "-"}},
		{"{\"repos\":[\"example-org/web\"],\"x\":\"<&> \xff\"}", []string{"environment", "edit", "shop", "-", "--json"}},
		{`{"repos":["example-org/web"]}`, []string{"environment", "edit", "theirs", "-"}},
		{``, []string{"environment", "edit", "shop", "-"}},
	} {
		t.Run(strings.Join(tc.argv, " ")+" <"+tc.stdin, func(t *testing.T) {
			t.Parallel()
			var mu sync.Mutex
			var fakes []*envManageFake
			node, goOut := parityRunStdin(t, func() http.Handler {
				f := &envManageFake{}
				mu.Lock()
				fakes = append(fakes, f)
				mu.Unlock()
				return f
			}, []byte(tc.stdin), tc.argv...)
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if len(fakes) == 2 && strings.Join(fakes[0].requests, "\n") != strings.Join(fakes[1].requests, "\n") {
				t.Errorf("requests:\nNode %q\nGo   %q", fakes[0].requests, fakes[1].requests)
			}
		})
	}
}

// Pinned in-process, so they hold without Node: the lines and the requests each sends.
func TestEnvironmentManageCommands(t *testing.T) {
	dir := t.TempDir()
	envManageFiles(t, dir)
	cases := []struct {
		argv     []string
		code     int
		out, err string
		requests string
	}{
		{[]string{"show", "shop"}, 0, "shop · personal, owned by Ann · edited 2026-11-20 09:05 UTC by Ann\nDefinition:\n{\n  \"$schema\": \"https://termag/env.json\",\n  \"repos\": [\n    \"example-org/web\"\n  ],\n  \"resources\": \"large\"\n}\n" +
			"Repositories:\n  example-org/web\n  example-org/api (branch next, in svc/)\n  example-org/docs (in site/)\nSize: large\nwarning: example-org/docs has no default branch yet\nwarning: é\n" +
			"Deploy: termag project create <box>/<name> --agent claude --new-box --environment shop\n", "", "GET /environments/shop\nGET /environments/shop/resolved"},
		{[]string{"show", "gone"}, 0, "gone · shared, owned by old@b.c · edited - by someone no longer in termag\nFile: example-org/api:next:env.json\n" +
			"Deploy: termag project create <box>/<name> --agent claude --new-box --environment gone\n", "", ""},
		{[]string{"show", "full-stack"}, 0, "full-stack · shared, owned by someone no longer in termag · edited 2026-11-21 17:45 UTC by kai@b.c\nFile: example-org/webapp::.termag/environment.json\n" +
			"Repositories:\n  example-org/webapp (branch main)\nSize: {\"cpu\":4,\"memGiB\":16}\nDeploy: termag project create <box>/<name> --agent claude --new-box --environment full-stack\n", "", ""},
		// A nanosecond timestamp beyond 2^53 prints as JS's shortest round-tripping decimal, not the float's exact integer.
		{[]string{"show", "odd", "--json"}, 0, "{\n  \"id\": \"e4\",\n  \"name\": \"odd\",\n  \"kind\": \"inline\",\n  \"definition\": {\n    \"1\": \"one\",\n    \"2\": \"two\",\n" +
			"    \"repos\": [\n      {\n        \"repo\": \"example-org/web\"\n      }\n    ],\n    \"note\": \"café <&> \\\"q\\\"\",\n    \"n\": 1.5,\n    \"big\": 1000,\n" +
			"    \"ts\": 1700000000000000300,\n    \"tiny\": 1e-7,\n    \"nested\": {\n      \"b\": 1,\n      \"a\": [\n        true,\n        null\n      ]\n    }\n  },\n" +
			"  \"updatedAt\": \"2026-11-22T00:00:00.000Z\",\n  \"createdBy\": null,\n  \"updatedBy\": {\n    \"email\": \"a@b.c\",\n    \"name\": \"Ann\"\n  },\n  \"visibility\": \"personal\",\n" +
			"  \"owner\": {\n    \"email\": \"a@b.c\",\n    \"name\": \"Ann\"\n  },\n  \"resolved\": {\n    \"repos\": [],\n    \"size\": null,\n    \"warnings\": []\n  }\n}\n", "", ""},
		{[]string{"show", "hot"}, 8, "", "termag: Too many requests; slow down\n" +
			"termag: rate-limited; retry only with backoff (error: rate_limited, retry: backoff) — wait at least 30 s (the server's Retry-After), then retry with exponential backoff and jitter, never in a tight loop\n", "GET /environments/hot"},
		{[]string{"edit", "shop", "--file", filepath.Join(dir, "def.json")}, 0, "Environment shop already says that; nothing changed.\n", "",
			"PUT /environments/shop {\"name\":\"shop\",\"kind\":\"inline\",\"definition\":\"{\\\"repos\\\":[\\\"example-org/web\\\"],\\\"resources\\\":\\\"large\\\"}\"}"},
		{[]string{"edit", "full-stack", "--pointer", "example-org/webapp:main"}, 1, "",
			"termag: Only an admin changes a shared environment.\n  full-stack is shared; ask an admin to change it, or make your own: termag environment create full-stack-mine --pointer example-org/webapp:main\n",
			"PUT /environments/full-stack {\"name\":\"full-stack\",\"kind\":\"pointer\",\"file\":{\"repo\":\"example-org/webapp\",\"branch\":\"main\"}}"},
		{[]string{"unshare", "full-stack"}, 0, "Environment full-stack is personal: only its owner, kai@b.c, sees and uses it.\n", "", "POST /environments/full-stack/visibility {\"visibility\":\"personal\"}"},
		{[]string{"share", "gone"}, 0, "Shared environment gone: everyone signed in can use it, and admins change it.\n", "", ""},
		{[]string{"share", "full-stack"}, 0, "Environment full-stack is already shared.\n", "", ""},
		{[]string{"share", "theirs"}, 1, "", "termag: Only an admin shares or unshares a shared environment.\n  theirs stays personal: yours to use. Ask an admin to make a shared one.\n", ""},
		{[]string{"history", "full-stack"}, 0, "No history for full-stack.\n", "", "GET /environments/full-stack/events"},
		{[]string{"history", "shop"}, 0, "2026-11-23 10:00 UTC  Switched by Ann\n  personal → shared\n" +
			"2026-11-23 09:00 UTC  Switched by someone no longer in termag\n  personal → personal\n" +
			"2026-11-23 08:00 UTC  Switched by someone no longer in termag\n" +
			"2026-11-22 10:00 UTC  Edited by kai@b.c\n  $schema: \"x\" → \"y\"\n  repos: [\"example-org/web\"] → [\"example-org/web\",\"example-org/api\"]\n  removed old\n  added 3: 3\n  added new: {\"a\":1,\"s\":\"é\"}\n" +
			"2026-11-21 10:00 UTC  Edited by Ann\n  renamed shop-old → shop\n  file example-org/web::a.json → example-org/web:dev:a.json\n" +
			"2026-11-20 10:00 UTC  Edited by Ann\n  file example-org/web::a.json → inline (empty)\n" +
			"2026-11-19 10:00 UTC  Edited by Ann\n" +
			"2026-11-18 10:00 UTC  Deleted by someone no longer in termag\n  file example-org/web::a.json\n" +
			"2026-11-17 10:00 UTC  Created by Ann\n  inline (repos)\n" +
			"-  environment.archive by Ann\n  inline (empty)\n", "", ""},
		{[]string{"delete", "shop"}, 2, "", "termag: Delete environment shop (a shared one for everyone; its history stays): pass --yes to confirm when no terminal is attached\n", ""},
		{[]string{"delete", "shop", "--yes", "--json"}, 0, "{\n  \"name\": \"shop\",\n  \"deleted\": true\n}\n", "", "DELETE /environments/shop"},
		{[]string{"delete", "full-stack", "--yes"}, 1, "", "termag: Only an admin deletes a shared environment.\n  full-stack is shared; ask an admin to delete it.\n", ""},
		{[]string{"delete", "full", "--yes"}, 7, "", "termag: This account is over its environment quota\n" +
			"termag: retrying will not help (error: quota_exceeded, retry: never) — the space stays full until a space owner frees its history or its quota is raised (`termag space rm` frees nothing: old versions count); a put hours later can succeed only if expired upload reservations free room\n", ""},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := &envManageFake{}
			srv := httptest.NewServer(f)
			t.Cleanup(srv.Close)
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			if code := Run(append([]string{"environment"}, tc.argv...), c); code != tc.code {
				t.Errorf("exit %d, want %d (stderr %q)", code, tc.code, errb.String())
			}
			if out.String() != tc.out {
				t.Errorf("stdout %q\n  want %q", out.String(), tc.out)
			}
			if errb.String() != tc.err {
				t.Errorf("stderr %q\n  want %q", errb.String(), tc.err)
			}
			if tc.requests != "" && strings.Join(f.requests, "\n") != tc.requests {
				t.Errorf("requests %q\n    want %q", strings.Join(f.requests, "\n"), tc.requests)
			}
		})
	}
}

// delete asks on a terminal, before it signs in: a no sends nothing.
func TestEnvironmentDeleteConfirms(t *testing.T) {
	f := &envManageFake{}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	c, _, errb := testCtx(t)
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	var asked string
	c.Interactive, c.Confirm = true, func(q string) bool { asked = q; return false }
	if code := Run([]string{"environment", "delete", "shop"}, c); code != 1 || errb.String() != "termag: Cancelled\n" || len(f.requests) != 0 {
		t.Errorf("exit %d, stderr %q, requests %q", code, errb.String(), f.requests)
	}
	if asked != "Delete environment shop (a shared one for everyone; its history stays)? [y/N] " {
		t.Errorf("asked %q", asked)
	}
}

// jsJSON reprints the orchestrator's JSON as JSON.parse then JSON.stringify would.
func TestJSJSON(t *testing.T) {
	for in, want := range map[string]string{
		`{"b":1,"a":2}`:                    `{"b":1,"a":2}`,
		`{"x":1,"2":"b","1":"a","01":"c"}`: `{"1":"a","2":"b","x":1,"01":"c"}`,
		`{"a":1,"a":2,"b":3}`:              `{"a":2,"b":3}`,
		`[1.50,1e3,-0.0,"café <"]`:         `[1.5,1000,0,"café <"]`,
		`{"s":" "}`:                        "{\"s\":\" \"}",
	} {
		if got := CompactJSON(jsJSON(json.RawMessage(in))); got != want {
			t.Errorf("%s: %s, want %s", in, got, want)
		}
	}
}
