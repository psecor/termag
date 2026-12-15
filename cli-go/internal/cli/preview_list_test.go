package cli

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakePreviews answers what `preview list` asks: /boxes, /projects and /preview-links (yours, or
// ?project=<id>'s). linksFor maps a project id to its answer; "off" is the orchestrator's bare 404.
type fakePreviews struct {
	mine     string
	linksFor map[string]string
	status   int
	mu       sync.Mutex
	gets     []string
}

// requests is what the fake was asked, in order; read it once the server is closed.
func (f *fakePreviews) requests() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.gets...)
}

func (f *fakePreviews) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	f.mu.Lock()
	f.gets = append(f.gets, r.Method+" "+strings.TrimPrefix(r.URL.RequestURI(), "/termag/api/cli/v1"))
	f.mu.Unlock()
	switch path {
	case "/boxes":
		w.Write([]byte(`{"boxes":[{"id":"b1","name":"dev","state":"running","projects":[]},{"id":"b2","name":"other","state":"running","projects":[]}]}`))
	case "/projects":
		w.Write([]byte(`{"projects":[{"id":"p1","name":"web","ref":"dev/web","box":{"id":"b1","name":"dev"}},{"id":"p2","name":"api","ref":"dev/api","box":{"id":"b1","name":"dev"}},{"id":"p3","name":"off","ref":"dev/off","box":{"id":"b1","name":"dev"}}]}`))
	case "/preview-links":
		if f.status != 0 {
			w.WriteHeader(f.status)
			w.Write([]byte(`{"error":"Preview links need a device sign-in","code":"forbidden"}`))
			return
		}
		id := r.URL.Query().Get("project")
		if id == "" {
			w.Write([]byte(f.mine))
			return
		}
		body, ok := f.linksFor[id]
		if !ok || body == "off" {
			w.WriteHeader(404)
			w.Write([]byte(`{"error":"Not found","code":"not_found"}`))
			return
		}
		w.Write([]byte(body))
	default:
		w.WriteHeader(404)
		w.Write([]byte(`{"error":"Not found","code":"not_found"}`))
	}
}

const previewLinksJSON = `{"links":[
 {"id":"l1","name":"web-feature","projectId":"p1","workstream":"feature","port":5173,"audience":"people","hostMode":"localhost","live":true,"expiresAt":"2026-11-24T10:00:00.000Z","endedAt":null,"endReason":null,"url":"https://web-feature.preview.example","host":null,
  "viewers":[{"email":"x@y.z","lastOpenedAt":"2026-11-23T09:00:00.000Z","revokedAt":null},{"email":"q@y.z","lastOpenedAt":"2026-11-23T09:00:00.000Z","revokedAt":"2026-11-23T09:30:00.000Z"}]},
 {"id":"l2","name":"web","projectId":"p1","port":3000,"audience":"owner","hostMode":"public","live":false,"expiresAt":"2026-11-20T10:00:00.000Z","endedAt":"2026-11-21T00:00:00.000Z","endReason":"revoked","url":"https://web.preview.example","host":"web.example"},
 {"id":"l3","name":"gone","projectId":"p1","port":8080,"audience":"link","hostMode":"localhost","live":false,"expiresAt":"2026-11-20T10:00:00.000Z","endedAt":null,"endReason":null,"url":"https://gone.preview.example","host":null,"viewers":[]}
],"extra":"dropped by preview list --json"}`

func newFakePreviews() *fakePreviews {
	return &fakePreviews{mine: previewLinksJSON, linksFor: map[string]string{
		"p1": `{"links":[{"id":"l1","name":"web-feature","projectId":"p1","workstream":"feature","port":5173,"audience":"people","hostMode":"localhost","live":true,"expiresAt":"2026-11-24T10:00:00.000Z","endedAt":null,"endReason":null,"url":"https://web-feature.preview.example","host":null,"owner":{"email":"a@b.c"}}],` +
			`"requests":[{"id":"r1","port":4000,"note":"the \"storybook\" <one>  ","createdAt":"2026-11-23T08:00:00.000Z"},{"id":"r2","port":9000,"note":null,"createdAt":"2026-11-23T08:30:00.000Z"},{"id":"r3","port":9001,"note":"","createdAt":"2026-11-23T08:31:00.000Z"}]}`,
		"p2": `{"requests":[],"links":[]}`,
		"p3": "off",
	}}
}

// Node and Go print and exit the same for every preview list line.
func TestPreviewListMatchesNode(t *testing.T) {
	cases := []struct {
		name string
		f    func() *fakePreviews
		argv []string
	}{
		{"mine", newFakePreviews, nil},
		{"mine json", newFakePreviews, []string{"--json"}},
		{"mine, none", func() *fakePreviews { f := newFakePreviews(); f.mine = `{"links":[]}`; return f }, nil},
		{"mine, none json", func() *fakePreviews { f := newFakePreviews(); f.mine = `{"links":[]}`; return f }, []string{"--json"}},
		{"refused", func() *fakePreviews { f := newFakePreviews(); f.status = 403; return f }, nil},
		{"refused json", func() *fakePreviews { f := newFakePreviews(); f.status = 403; return f }, []string{"--json"}},
		{"a project's", newFakePreviews, []string{"dev/web"}},
		{"a project's json", newFakePreviews, []string{"dev/web", "--json"}},
		{"by box id", newFakePreviews, []string{"b1/web"}},
		{"empty project", newFakePreviews, []string{"dev/api"}},
		{"previews off", newFakePreviews, []string{"dev/off"}},
		{"previews off json", newFakePreviews, []string{"dev/off", "--json"}},
		{"no such box", newFakePreviews, []string{"nope/web"}},
		{"no such project", newFakePreviews, []string{"other/web"}},
		{"a workstream is not a project", newFakePreviews, []string{"dev/web@feature"}},
		{"not a ref", newFakePreviews, []string{"dev"}},
		// Pasted white space JS's \s matches and RE2's does not: a usage error, nothing looked up.
		{"no-break space", newFakePreviews, []string{"dev/web\u00a0"}},
		{"no-break space in the box", newFakePreviews, []string{"de\u00a0v/web"}},
		{"narrow no-break space", newFakePreviews, []string{"dev/\u202fweb"}},
		{"ideographic space", newFakePreviews, []string{"dev/web\u3000"}},
		{"byte order mark", newFakePreviews, []string{"\ufeffdev/web"}},
		{"en space", newFakePreviews, []string{"dev/we\u2002b"}},
		{"too many", newFakePreviews, []string{"dev/web", "x"}},
		{"alias", newFakePreviews, []string{"--json"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := []string{"preview", "list"}
			if tc.name == "alias" {
				cmd = []string{"preview", "ls"}
			}
			node, goOut := parityRun(t, func() http.Handler { return tc.f() }, append(cmd, tc.argv...)...)
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
		})
	}
}

// The same lines pinned in-process (they run without Node), with what each asks the orchestrator.
func TestPreviewList(t *testing.T) {
	cases := []struct {
		argv     []string
		code     int
		out, err string
		gets     []string
	}{
		{[]string{"preview", "list"}, 0,
			"NAME         PORT  WORKSTREAM  AUDIENCE  EXPIRES               VIEWERS  URL\n" +
				"web-feature  5173  feature     people    " + FormatDate("2026-11-24T10:00:00.000Z") + "  1        https://web-feature.preview.example\n" +
				"web          3000  -           owner     revoked               0        https://web.preview.example\n" +
				"gone         8080  -           link      ended                 0        https://gone.preview.example\n", "",
			[]string{"GET /preview-links"}},
		{[]string{"preview", "list", "dev/web"}, 0,
			"NAME         PORT  WORKSTREAM  AUDIENCE  EXPIRES               VIEWERS  URL\n" +
				"web-feature  5173  feature     people    " + FormatDate("2026-11-24T10:00:00.000Z") + "  0        https://web-feature.preview.example\n" +
				"\nPending agent requests (publish one in the web UI):\n" +
				"  port 4000: \"the \\\"storybook\\\" <one>  \" (" + FormatDate("2026-11-23T08:00:00.000Z") + ")\n" +
				"  port 9000 (" + FormatDate("2026-11-23T08:30:00.000Z") + ")\n" +
				"  port 9001 (" + FormatDate("2026-11-23T08:31:00.000Z") + ")\n", "",
			[]string{"GET /boxes", "GET /projects", "GET /preview-links?project=p1"}},
		{[]string{"preview", "list", "dev/api"}, 0, "No preview links in dev/api.\n", "", []string{"GET /boxes", "GET /projects", "GET /preview-links?project=p2"}},
		{[]string{"preview", "list", "dev/off"}, 3, "", "termag: Preview links aren't available for dev/off (they're off, or it isn't your project or shared with you)\n", nil},
		{[]string{"preview", "list", "nope/web"}, 3, "", "termag: No box named \"nope\". Run `termag box list`.\n", nil},
		{[]string{"preview", "list", "other/web"}, 3, "", "termag: No project \"web\" on other. Run `termag project list`.\n", nil},
		{[]string{"preview", "list", "dev/web@x"}, 2, "", "termag: \"dev/web@x\" is not <box>/<project>\n", []string{}},
		{[]string{"preview", "list", "dev"}, 2, "", "termag: \"dev\" is not <box>/<project>\n", []string{}},
		{[]string{"preview", "list", "dev/web\u00a0"}, 2, "", "termag: \"dev/web\u00a0\" is not <box>/<project>\n", []string{}},
		{[]string{"preview", "list", "dev/we\u2009b"}, 2, "", "termag: \"dev/we\u2009b\" is not <box>/<project>\n", []string{}},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := newFakePreviews()
			srv := httptest.NewServer(f)
			defer srv.Close()
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			if code := Run(tc.argv, c); code != tc.code {
				t.Errorf("exit %d, want %d", code, tc.code)
			}
			if out.String() != tc.out || errb.String() != tc.err {
				t.Errorf("stdout\n%q\nwant\n%q\nstderr %q, want %q", out.String(), tc.out, errb.String(), tc.err)
			}
			srv.Close() // every handler has returned: the log is complete
			if got := f.requests(); tc.gets != nil && strings.Join(got, "\n") != strings.Join(tc.gets, "\n") {
				t.Errorf("requests %q, want %q", got, tc.gets)
			}
		})
	}
}
