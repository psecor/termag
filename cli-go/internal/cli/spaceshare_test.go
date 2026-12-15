package cli

import (
	"fmt"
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

func TestSpaceBoxesListingScope(t *testing.T) {
	const direct = `{"boxes":[{"id":"b1","name":"alpha","status":"running","ownerEmail":null,"children":[]}],"listed":[]}`
	const empty = `{"boxes":[],"listed":[]}`
	const hint = "Box credentials list only directly added boxes. To see inherited boxes you own, choose Share space from the space's menu or sign in with `termag login --device <name>`.\n"
	for _, tc := range []struct {
		name, response, out, note string
		person, json              bool
	}{
		{name: "direct", response: direct, out: "BOX    OWNER  STATUS\nalpha  -      running\n", note: hint},
		{name: "empty", response: empty, out: "No directly added boxes to list for team.\n", note: hint},
		{name: "JSON", response: direct, json: true, out: "{\n  \"boxes\": [\n    {\n      \"id\": \"b1\",\n      \"name\": \"alpha\",\n      \"status\": \"running\",\n      \"ownerEmail\": null,\n      \"children\": []\n    }\n  ]\n}\n"},
		{name: "empty JSON", response: empty, json: true, out: "{\n  \"boxes\": []\n}\n"},
		{name: "person on a box", response: spaceShareBoxes, person: true, out: "BOX                 OWNER  STATUS\nalpha               a@b.c  running\n  kid (via alpha)   a@b.c  -\n  kid2 (via alpha)  a@b.c  -\nbeta                -      stopped\n"},
		{name: "person empty", response: empty, person: true, out: "No boxes reach team. Add yours with `termag space boxes team add <box>`.\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			wantBearer := "Bearer tmag_fixture"
			if tc.person {
				wantBearer = "Bearer access-1"
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" || r.URL.Path != "/termag/api/cli/v1/spaces/team/boxes" {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
				}
				if r.Header.Get("Authorization") != wantBearer {
					t.Error("request used the wrong credential")
				}
				w.Header().Set("Content-Type", "application/json")
				io.WriteString(w, tc.response)
			}))
			defer srv.Close()

			c, out, errOut := testCtx(t)
			config := filepath.Join(c.Home, "agent.config.json")
			c.Env["TERMAG_AGENT_CONFIG"] = config
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/termag/ws/agent"
			if err := os.WriteFile(config, []byte(fmt.Sprintf(`{"server_url":%q,"token":"tmag_fixture"}`, wsURL)), 0o600); err != nil {
				t.Fatal(err)
			}
			if tc.person {
				writeLogin(t, c, srv.URL+"/termag", time.Hour)
			}
			argv := []string{"space", "boxes", "team"}
			if tc.json {
				argv = append(argv, "--json")
			}
			if code := Run(argv, c); code != 0 {
				t.Fatalf("exit %d: %s", code, errOut)
			}
			if out.String() != tc.out || errOut.String() != tc.note {
				t.Errorf("stdout = %q, stderr = %q; want stdout = %q, stderr = %q", out, errOut, tc.out, tc.note)
			}
		})
	}
}

const spaceShareBoxes = `{"boxes":[
 {"id":"b1","name":"alpha","status":"running","ownerEmail":"a@b.c","mine":true,"children":[{"id":"c1","name":"kid"},{"id":"c2","name":"kid2"}]},
 {"id":"b2","name":"beta","status":"stopped","ownerEmail":null,"mine":false,"children":[]}]}`

// spaceShareFake: spaces "team" (with two boxes) and "empty" (none); "solo" is the only space a
// caller reaches when it has one. Records each request but GET /spaces and /usage.
type spaceShareFake struct {
	mu       sync.Mutex
	spaces   string
	requests []string
}

func (f *spaceShareFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	reply := func(status int, body string) { w.WriteHeader(status); w.Write([]byte(body)) }
	if path == "/spaces" {
		reply(200, f.spaces)
		return
	}
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+r.URL.RequestURI()[len("/termag/api/cli/v1"):]+" "+string(body)))
	f.mu.Unlock()
	switch {
	case path == "/spaces/team/boxes" && r.Method == "GET":
		reply(200, spaceShareBoxes)
	case path == "/spaces/empty/boxes" && r.Method == "GET":
		reply(200, `{"boxes":[]}`)
	case path == "/spaces/team/boxes" && r.Method == "POST":
		if strings.Contains(string(body), `"nope"`) {
			reply(404, `{"error":"No box named nope","code":"not_found"}`)
			return
		}
		reply(200, `{"box":{"name":"gamma","id":"b3"},"extra":true}`)
	case strings.HasPrefix(path, "/spaces/team/boxes/") && r.Method == "DELETE":
		reply(200, `{"ok":true}`)
	case path == "/spaces/ro/boxes":
		reply(403, `{"error":"You are a viewer of ro","code":"forbidden"}`)
	case strings.HasSuffix(path, "/files/share") && r.Method == "PUT":
		if strings.HasPrefix(path, "/spaces/ro/") {
			reply(403, `{"error":"Sharing needs editor or owner","code":"forbidden"}`)
			return
		}
		reply(200, `{"shared":true,"path":"server-path","sharedAt":"2026-11-23T10:00:00.000Z","sharedBy":{"displayName":"A","email":"a@b.c"}}`)
	default:
		reply(404, `{"error":"No such space","code":"not_found"}`)
	}
}

const spaceShareTwo = `{"spaces":[{"id":"1","name":"team","role":"owner"},{"id":"2","name":"other","role":"viewer"}]}`
const spaceShareOne = `{"spaces":[{"id":"1","name":"solo","role":"owner"}]}`

func TestSpaceBoxesAndShareMatchNode(t *testing.T) {
	cases := []struct {
		spaces string
		argv   []string
	}{
		{spaceShareTwo, []string{"space", "boxes", "team"}},
		{spaceShareTwo, []string{"space", "boxes", "team", "--json"}},
		{spaceShareTwo, []string{"space", "boxes", "empty"}},
		{spaceShareTwo, []string{"space", "boxes", "ghost"}},
		{spaceShareTwo, []string{"space", "boxes", "ro", "--json"}},
		{spaceShareTwo, []string{"space", "boxes", "team", "add", "gamma"}},
		{spaceShareTwo, []string{"space", "boxes", "team", "add", "gamma", "--json"}},
		{spaceShareTwo, []string{"space", "boxes", "team", "add", "nope"}},
		{spaceShareTwo, []string{"space", "boxes", "team", "add"}},
		{spaceShareTwo, []string{"space", "boxes", "team", "rm", "beta"}},
		{spaceShareTwo, []string{"space", "boxes", "team", "rm", "b1", "--json"}},
		{spaceShareTwo, []string{"space", "boxes", "team", "rm", "kid"}},
		{spaceShareTwo, []string{"space", "boxes", "team", "grant", "x"}},
		{spaceShareTwo, []string{"space", "boxes", "team", `"odd"`, "x"}},
		{spaceShareTwo, []string{"space", "boxes"}},
		{spaceShareTwo, []string{"space", "boxes", "a", "b", "c", "d"}},
		{spaceShareTwo, []string{"space", "share", "team:docs/a.md"}},
		{spaceShareTwo, []string{"space", "share", "team:docs/a.md", "--json"}},
		{spaceShareOne, []string{"space", "share", "a b.md"}},
		{spaceShareTwo, []string{"space", "share", "a.md"}},
		{`{"spaces":[]}`, []string{"space", "share", "a.md"}},
		{spaceShareTwo, []string{"space", "share", "team:docs/"}},
		{spaceShareTwo, []string{"space", "share", "team:"}},
		{spaceShareTwo, []string{"space", "share"}},
		{spaceShareTwo, []string{"space", "share", "ro:x.md", "--json"}},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			t.Parallel()
			node, goOut := parityRun(t, func() http.Handler { return &spaceShareFake{spaces: tc.spaces} }, tc.argv...)
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
		})
	}
}

func TestSpaceBoxesAndShareCommands(t *testing.T) {
	cases := []struct {
		spaces   string
		argv     []string
		code     int
		out, err string
		requests []string
	}{
		{spaceShareTwo, []string{"space", "boxes", "team"}, 0,
			"BOX                 OWNER  STATUS\nalpha               a@b.c  running\n  kid (via alpha)   a@b.c  -\n  kid2 (via alpha)  a@b.c  -\nbeta                -      stopped\n", "",
			[]string{"GET /spaces/team/boxes"}},
		{spaceShareTwo, []string{"space", "boxes", "empty"}, 0, "No boxes reach empty. Add yours with `termag space boxes empty add <box>`.\n", "", []string{"GET /spaces/empty/boxes"}},
		{spaceShareTwo, []string{"space", "boxes", "team", "add", "gamma"}, 0, "gamma can now reach team, with your role.\n", "", []string{`POST /spaces/team/boxes {"box":"gamma"}`}},
		{spaceShareTwo, []string{"space", "boxes", "team", "rm", "beta"}, 0, "beta can no longer reach team.\n", "", []string{"GET /spaces/team/boxes", "DELETE /spaces/team/boxes/b2"}},
		{spaceShareTwo, []string{"space", "boxes", "team", "rm", "kid"}, 3, "", "termag: kid does not reach team\n", []string{"GET /spaces/team/boxes"}},
		{spaceShareTwo, []string{"space", "boxes", "team", "rm"}, 2, "", "termag: Usage: termag space boxes team rm <box>\n", nil},
		{spaceShareTwo, []string{"space", "boxes", "team", "grant", "x"}, 2, "", "termag: Unknown action \"grant\". Usage: termag space boxes <space> [add <box> | rm <box>]\n", nil},
		{spaceShareTwo, []string{"space", "share", "team:docs/a b.md"}, 0, "team:docs/a b.md is shared: everyone signed in to termag can open its link (`termag space url team:docs/a b.md`).\n", "",
			[]string{`PUT /spaces/team/files/share {"path":"docs/a b.md"}`}},
		{spaceShareTwo, []string{"space", "share", "team:docs/a.md", "--json"}, 0,
			"{\n  \"space\": \"team\",\n  \"path\": \"server-path\",\n  \"shared\": true,\n  \"sharedAt\": \"2026-11-23T10:00:00.000Z\",\n  \"sharedBy\": {\n    \"displayName\": \"A\",\n    \"email\": \"a@b.c\"\n  }\n}\n", "",
			[]string{`PUT /spaces/team/files/share {"path":"docs/a.md"}`}},
		{spaceShareOne, []string{"space", "share", "x.md"}, 0, "solo:x.md is shared: everyone signed in to termag can open its link (`termag space url solo:x.md`).\n", "", []string{`PUT /spaces/solo/files/share {"path":"x.md"}`}},
		{spaceShareTwo, []string{"space", "share", "x.md"}, 2, "", "termag: Name the space as space:path; you reach team, other\n", nil},
		{spaceShareTwo, []string{"space", "share", "team:docs/"}, 2, "", "termag: Name a file, not a folder: only one file is shared at a time\n", nil},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := &spaceShareFake{spaces: tc.spaces}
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

// Nothing hands Project files or My files runs to Node any more: space share resolves them
// itself (TestSpaceFilesMatchNode pins the parity), and space boxes never resolves them at all —
// unsigned in, the run fails as itself (exit 4), never the Node fallback.
func TestSpaceShareNeverHandsProjectFilesToNode(t *testing.T) {
	var got []string
	FallbackHook = func(argv []string) int { got = argv; return 42 }
	defer func() { FallbackHook = nil }()
	for _, argv := range [][]string{{"space", "share", "a.md"}, {"space", "boxes", "team"}} {
		c, _, _ := testCtx(t)
		c.Env["TERMAG_SPACE"] = "proj"
		got = nil
		if code := Run(argv, c); code != 4 || got != nil {
			t.Errorf("%v with TERMAG_SPACE: exit %d, fell back %v", argv, code, got)
		}
	}
}
