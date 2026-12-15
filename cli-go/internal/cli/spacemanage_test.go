package cli

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

const spaceTeamMembers = `{"members":[
 {"userId":"u1","email":"Ann@Example.com","displayName":"Ann","role":"owner"},
 {"userId":"u2","email":"kai@example.com","displayName":"Kai","role":"viewer"}],
 "invites":[{"id":"i1","email":"new@example.com","role":"editor"}]}`

// spaceManageFake: spaces "team" (members, an invite), "empty" (none) and "ro" (a viewer's, refused);
// "solo" is the only space a caller with spaceShareOne reaches. Records each request but GET
// /spaces and /usage.
type spaceManageFake struct {
	mu       sync.Mutex
	spaces   string
	requests []string
}

func (f *spaceManageFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	reply := func(status int, body string) { w.WriteHeader(status); w.Write([]byte(body)) }
	if path == "/spaces" && r.Method == "GET" {
		reply(200, f.spaces)
		return
	}
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+r.URL.RequestURI()[len("/termag/api/cli/v1"):]+" "+string(body)))
	f.mu.Unlock()
	switch {
	case path == "/spaces" && r.Method == "POST":
		switch {
		case strings.Contains(string(body), `"taken"`):
			reply(409, `{"error":"A space named taken already exists","code":"conflict"}`)
		case strings.Contains(string(body), `"Bad Name"`):
			reply(400, `{"error":"Space names are lowercase letters, digits and -","code":"usage"}`)
		default:
			reply(201, `{"space":{"id":"s9","name":"fresh","description":"d","role":"owner","createdAt":"2026-11-23T10:00:00.000Z"}}`)
		}
	case path == "/spaces/team/members" && r.Method == "GET":
		reply(200, spaceTeamMembers)
	case path == "/spaces/greek/members" && r.Method == "GET":
		// Both sigmas: JS lowers a word-final Σ to ς, so AΣ@example.com is i8's invite, not i7's.
		reply(200, `{"members":[],"invites":[{"id":"i7","email":"aσ@example.com","role":"viewer"},{"id":"i8","email":"aς@example.com","role":"viewer"}]}`)
	case strings.HasPrefix(path, "/spaces/greek/invites/") && r.Method == "DELETE":
		reply(200, `{"ok":true}`)
	case path == "/spaces/empty/members" && r.Method == "GET":
		reply(200, `{"members":[],"invites":[]}`)
	case path == "/spaces/team/members" && r.Method == "POST":
		switch {
		case strings.Contains(string(body), `"new2@example.com"`):
			reply(200, `{"invite":{"email":"new2@example.com","role":"viewer"}}`)
		case strings.Contains(string(body), `"boss"`):
			reply(400, `{"error":"The role is owner, editor or viewer","code":"usage"}`)
		default:
			reply(200, `{"member":{"userId":"u2","email":"kai@example.com","displayName":"Kai","role":"editor"}}`)
		}
	case strings.HasPrefix(path, "/spaces/team/members/") && r.Method == "DELETE",
		strings.HasPrefix(path, "/spaces/team/invites/") && r.Method == "DELETE":
		reply(200, `{"ok":true}`)
	case strings.HasPrefix(path, "/spaces/ro/"):
		reply(403, `{"error":"You are a viewer of ro","code":"forbidden"}`)
	case strings.HasSuffix(path, "/files/share") && r.Method == "DELETE":
		reply(200, `{"shared":false,"path":"server-path"}`)
	default:
		reply(404, `{"error":"No such space","code":"not_found"}`)
	}
}

var spaceManageLines = []struct {
	spaces string
	argv   []string
}{
	{spaceShareTwo, []string{"space", "unshare", "team:docs/a b.md"}},
	{spaceShareTwo, []string{"space", "unshare", "team:docs/a.md", "--json"}},
	{spaceShareTwo, []string{"space", "unshare", "team:docs/ü?&.md"}},
	// fetch percent-encodes ' in the query, where encodeURIComponent keeps it.
	{spaceShareTwo, []string{"space", "unshare", "team:docs/it's (v2)!.md"}},
	{spaceShareOne, []string{"space", "unshare", "x.md"}},
	{spaceShareTwo, []string{"space", "unshare", "x.md"}},
	{`{"spaces":[]}`, []string{"space", "unshare", "x.md"}},
	{spaceShareTwo, []string{"space", "unshare", "team:docs/"}},
	{spaceShareTwo, []string{"space", "unshare", "team:"}},
	{spaceShareTwo, []string{"space", "unshare"}},
	{spaceShareTwo, []string{"space", "unshare", "ro:x.md", "--json"}},
	{spaceShareTwo, []string{"space", "create", "fresh"}},
	{spaceShareTwo, []string{"space", "create", "fresh", "--description", "For the team"}},
	{spaceShareTwo, []string{"space", "create", "fresh", "--description="}},
	{spaceShareTwo, []string{"space", "create", "fresh", "--json"}},
	{spaceShareTwo, []string{"space", "create", "taken"}},
	{spaceShareTwo, []string{"space", "create", "taken", "--json"}},
	{spaceShareTwo, []string{"space", "create", "Bad Name"}},
	{spaceShareTwo, []string{"space", "create"}},
	{spaceShareTwo, []string{"space", "create", ""}},
	{spaceShareTwo, []string{"space", "create", "a", "b"}},
	{spaceShareTwo, []string{"space", "members", "team"}},
	{spaceShareTwo, []string{"space", "members", "team", "--json"}},
	{spaceShareTwo, []string{"space", "members", "empty"}},
	{spaceShareTwo, []string{"space", "members", "ghost"}},
	{spaceShareTwo, []string{"space", "members", "ro", "--json"}},
	{spaceShareTwo, []string{"space", "members", "team", "add", "kai@example.com", "editor"}},
	{spaceShareTwo, []string{"space", "members", "team", "add", "kai@example.com", "editor", "--json"}},
	{spaceShareTwo, []string{"space", "members", "team", "add", "new2@example.com", "viewer"}},
	{spaceShareTwo, []string{"space", "members", "team", "add", "new2@example.com", "viewer", "--json"}},
	{spaceShareTwo, []string{"space", "members", "team", "add", "kai@example.com", "boss"}},
	{spaceShareTwo, []string{"space", "members", "team", "add", "kai@example.com"}},
	{spaceShareTwo, []string{"space", "members", "team", "add"}},
	{spaceShareTwo, []string{"space", "members", "team", "rm", "ann@example.com"}},
	{spaceShareTwo, []string{"space", "members", "team", "rm", "KAI@EXAMPLE.COM", "--json"}},
	// toLowerCase() on both sides: the Kelvin sign (U+212A) lowers to k.
	{spaceShareTwo, []string{"space", "members", "team", "rm", "Kai@example.com"}},
	{spaceShareTwo, []string{"space", "members", "team", "rm", "NEW@example.com"}},
	// A word-final Σ lowers to ς (Final_Sigma): the ς invite, i8, is the one removed.
	{spaceShareTwo, []string{"space", "members", "greek", "rm", "AΣ@example.com"}},
	{spaceShareTwo, []string{"space", "members", "greek", "rm", "AΣ@EXAMPLE.COM", "--json"}},
	{spaceShareTwo, []string{"space", "members", "team", "rm", "nobody@example.com"}},
	{spaceShareTwo, []string{"space", "members", "team", "rm", "nobody@example.com", "--json"}},
	{spaceShareTwo, []string{"space", "members", "team", "rm"}},
	{spaceShareTwo, []string{"space", "members", "team", "grant", "x"}},
	{spaceShareTwo, []string{"space", "members", "team", `"odd"`}},
	{spaceShareTwo, []string{"space", "members"}},
	{spaceShareTwo, []string{"space", "members", "a", "b", "c", "d", "e"}},
}

// Node and Go print the same, byte for byte, exit the same and send the same requests, for each line.
func TestSpaceManageMatchesNode(t *testing.T) {
	for _, tc := range spaceManageLines {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			t.Parallel()
			var fakes []*spaceManageFake
			node, goOut := parityRun(t, func() http.Handler {
				f := &spaceManageFake{spaces: tc.spaces}
				fakes = append(fakes, f)
				return f
			}, tc.argv...)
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
func TestSpaceManageCommands(t *testing.T) {
	cases := []struct {
		spaces   string
		argv     []string
		code     int
		out, err string
		requests []string
	}{
		{spaceShareTwo, []string{"space", "unshare", "team:docs/a b.md"}, 0, "team:docs/a b.md is private: only the space's members can open it.\n", "",
			[]string{"DELETE /spaces/team/files/share?path=docs%2Fa%20b.md"}},
		{spaceShareTwo, []string{"space", "unshare", "team:docs/a.md", "--json"}, 0,
			"{\n  \"space\": \"team\",\n  \"path\": \"server-path\",\n  \"shared\": false\n}\n", "",
			[]string{"DELETE /spaces/team/files/share?path=docs%2Fa.md"}},
		{spaceShareTwo, []string{"space", "unshare", "team:docs/it's.md"}, 0, "team:docs/it's.md is private: only the space's members can open it.\n", "",
			[]string{"DELETE /spaces/team/files/share?path=docs%2Fit%27s.md"}},
		{spaceShareTwo, []string{"space", "members", "greek", "rm", "AΣ@example.com"}, 0, "Removed AΣ@example.com from greek.\n", "",
			[]string{"GET /spaces/greek/members", "DELETE /spaces/greek/invites/i8"}},
		{spaceShareOne, []string{"space", "unshare", "x.md"}, 0, "solo:x.md is private: only the space's members can open it.\n", "", []string{"DELETE /spaces/solo/files/share?path=x.md"}},
		{spaceShareTwo, []string{"space", "unshare", "team:docs/"}, 2, "", "termag: Name a file, not a folder: only one file is shared at a time\n", nil},
		{spaceShareTwo, []string{"space", "unshare"}, 2, "", "termag: Usage: termag space unshare <space:path> [--mine]\n", nil},
		{spaceShareTwo, []string{"space", "create", "fresh", "--description", "For the team"}, 0,
			"Created space fresh. Add people with `termag space members fresh add <email> <role>`, boxes with `termag space boxes fresh add <box>`.\n", "",
			[]string{`POST /spaces {"name":"fresh","description":"For the team"}`}},
		{spaceShareTwo, []string{"space", "create", "fresh", "--json"}, 0,
			"{\n  \"space\": {\n    \"id\": \"s9\",\n    \"name\": \"fresh\",\n    \"description\": \"d\",\n    \"role\": \"owner\",\n    \"createdAt\": \"2026-11-23T10:00:00.000Z\"\n  }\n}\n", "",
			[]string{`POST /spaces {"name":"fresh"}`}},
		{spaceShareTwo, []string{"space", "create", "taken"}, 1, "", "termag: A space named taken already exists\n", []string{`POST /spaces {"name":"taken"}`}},
		{spaceShareTwo, []string{"space", "create"}, 2, "", "termag: Usage: termag space create <name> [--description <text>]\n", nil},
		{spaceShareTwo, []string{"space", "members", "team"}, 0,
			"MEMBER           ROLE\nAnn@Example.com  owner\nkai@example.com  viewer\nnew@example.com  editor (not signed in yet)\n", "",
			[]string{"GET /spaces/team/members"}},
		{spaceShareTwo, []string{"space", "members", "team", "add", "kai@example.com", "editor"}, 0, "kai@example.com is now editor of team.\n", "",
			[]string{`POST /spaces/team/members {"email":"kai@example.com","role":"editor"}`}},
		{spaceShareTwo, []string{"space", "members", "team", "add", "new2@example.com", "viewer"}, 0,
			"new2@example.com has not signed in to termag yet; they become viewer of team at their first sign-in.\n", "",
			[]string{`POST /spaces/team/members {"email":"new2@example.com","role":"viewer"}`}},
		{spaceShareTwo, []string{"space", "members", "team", "add", "x"}, 2, "", "termag: Usage: termag space members team add <email> <owner|editor|viewer>\n", nil},
		{spaceShareTwo, []string{"space", "members", "team", "rm", "ANN@example.com"}, 0, "Removed ANN@example.com from team, with their boxes.\n", "",
			[]string{"GET /spaces/team/members", "DELETE /spaces/team/members/u1"}},
		{spaceShareTwo, []string{"space", "members", "team", "rm", "Kai@example.com", "--json"}, 0, "{\n  \"removed\": \"Kai@example.com\"\n}\n", "",
			[]string{"GET /spaces/team/members", "DELETE /spaces/team/members/u2"}},
		{spaceShareTwo, []string{"space", "members", "team", "rm", "new@example.com"}, 0, "Removed new@example.com from team.\n", "",
			[]string{"GET /spaces/team/members", "DELETE /spaces/team/invites/i1"}},
		{spaceShareTwo, []string{"space", "members", "team", "rm", "nobody@example.com"}, 3, "", "termag: nobody@example.com is not a member of team\n", []string{"GET /spaces/team/members"}},
		{spaceShareTwo, []string{"space", "members", "team", "grant"}, 2, "", "termag: Unknown action \"grant\". Usage: termag space members <space> [add <email> <owner|editor|viewer> | rm <email>]\n", nil},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := &spaceManageFake{spaces: tc.spaces}
			srv := httptest.NewServer(f)
			defer srv.Close()
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			if code := Run(tc.argv, c); code != tc.code {
				t.Errorf("exit %d, want %d (%s)", code, tc.code, errb.String())
			}
			if out.String() != tc.out {
				t.Errorf("stdout:\n%q\nwant\n%q", out.String(), tc.out)
			}
			if errb.String() != tc.err {
				t.Errorf("stderr %q, want %q", errb.String(), tc.err)
			}
			if strings.Join(f.requests, "\n") != strings.Join(tc.requests, "\n") {
				t.Errorf("requests %q, want %q", f.requests, tc.requests)
			}
		})
	}
}

// Nothing hands Project files or My files runs to Node any more: space unshare resolves them
// itself (TestSpaceFilesMatchNode pins the parity), and space create and space members never
// resolve them at all — unsigned in, the run fails as itself (exit 4), never the Node fallback.
func TestSpaceUnshareNeverHandsProjectFilesToNode(t *testing.T) {
	var got []string
	FallbackHook = func(argv []string) int { got = argv; return 42 }
	defer func() { FallbackHook = nil }()
	for _, argv := range [][]string{{"space", "unshare", "a.md"}, {"space", "members", "team"}, {"space", "create", "x"}} {
		c, _, _ := testCtx(t)
		c.Env["TERMAG_SPACE"] = "proj"
		got = nil
		if code := Run(argv, c); code != 4 || got != nil {
			t.Errorf("%v with TERMAG_SPACE: exit %d, fell back %v", argv, code, got)
		}
	}
}
