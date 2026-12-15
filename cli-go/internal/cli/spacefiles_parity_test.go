package cli

import (
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
)

// spaceFilesFake is the orchestrator's spaces API for the commands that read or name one file
// (ls, get, url, share, unshare, rm, mv), Project files and My files included: those commands are
// Go's own now (they stopped handing runs that could use them to Node).
//
//   - spaces: the GET /spaces body;
//   - tree: two files under docs/ and one dir;
//   - download, link, share, files DELETE and files/move answer canned success;
//   - any other space is a 404, as for a box without a grant.
//
// Records every request but /usage: method, URI and body.
type spaceFilesFake struct {
	mu       sync.Mutex
	url      string
	spaces   string
	requests []string
}

const spaceFilesThree = `{"spaces":[{"id":"s1","name":"team","description":null,"role":"editor","readOnly":false,"usedBytes":1,"quotaBytes":10},` +
	`{"id":"s2","name":"ana-termag","description":null,"role":"editor","readOnly":false,"usedBytes":1,"quotaBytes":10},` +
	`{"id":"s3","name":"ana-my-files","description":null,"role":"owner","readOnly":false,"usedBytes":1,"quotaBytes":10}]}`

func (f *spaceFilesFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	f.mu.Lock()
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+strings.TrimPrefix(r.URL.RequestURI(), "/termag/api/cli/v1")+" "+string(body)))
	f.mu.Unlock()
	reply := func(status int, v string) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(v))
	}
	switch {
	case path == "/spaces" && r.Method == "GET":
		reply(200, f.spaces)
	case strings.HasPrefix(path, "/s3/"):
		w.Write([]byte("hello"))
	case strings.HasSuffix(path, "/tree") && r.Method == "GET":
		// The listing answers its prefix: anything under docs/ gets the page, any other
		// prefix an empty one — a string prefix (`ls docs/inte`) lists nothing, and the
		// segmentMatches ask (the parent's listing) is what the CLI sends after. The parent's
		// listing is itself two pages, and the "inte" match lives on the second: a later
		// page's match must not drop.
		if p := r.URL.Query().Get("prefix"); p != "" && p != "docs/" {
			reply(200, fmt.Sprintf(`{"prefix":%q,"dirs":[],"files":[],"nextCursor":null}`, p))
		} else if r.URL.Query().Get("cursor") == "" {
			reply(200, `{"prefix":"docs/","dirs":[{"name":"notes","path":"docs/notes"}],`+
				`"files":[],"nextCursor":"page-2"}`)
		} else {
			reply(200, `{"prefix":"docs/","dirs":[],`+
				`"files":[{"name":"a.md","path":"docs/a.md","size":5,"modifiedAt":"2026-11-20T10:00:00.000Z","etag":"\"e1\"","shared":false},`+
				`{"name":"internal-notes.md","path":"docs/internal-notes.md","size":2,"modifiedAt":"2026-11-21T10:00:00.000Z","etag":"\"e2\"","shared":false}],`+
				`"nextCursor":null}`)
		}
	case strings.HasSuffix(path, "/files/download") && r.Method == "POST":
		p := jsonField(body, "path")
		reply(200, fmt.Sprintf(`{"path":%q,"url":%q,"size":5,"etag":"\"e1\"","versionId":"v1"}`, p, f.url+"/s3/get"))
	case strings.HasSuffix(path, "/files/link") && r.Method == "POST":
		p := jsonField(body, "path")
		reply(200, fmt.Sprintf(`{"url":%q,"path":%q,"size":5}`, f.url+"/s3/link", p))
	case strings.HasSuffix(path, "/files/share") && r.Method == "PUT":
		reply(200, `{"shared":true,"sharedAt":"2026-11-20T10:00:00.000Z","sharedBy":{"displayName":"Ana","email":"a@b.c"}}`)
	case strings.HasSuffix(path, "/files/share") && r.Method == "DELETE":
		reply(200, `{"shared":false}`)
	case strings.HasSuffix(path, "/files/move") && r.Method == "POST":
		reply(200, `{"ok":true,"moved":1,"failed":[]}`)
	case strings.HasSuffix(path, "/files") && r.Method == "DELETE":
		reply(200, `{"ok":true,"deleted":1,"failed":[]}`)
	default:
		reply(404, `{"error":"no route","code":"not_found"}`)
	}
}

// Node and Go print the same, byte for byte, exit the same and send the same requests, for each of
// the space commands that can name Project files or My files: a bare path goes to $TERMAG_SPACE,
// --mine to $TERMAG_MY_FILES (or the not-found refusal), a named space always wins, and ls with no
// argument labels and sorts them.
func TestSpaceFilesMatchNode(t *testing.T) {
	lines := []struct {
		spaces string
		env    []string
		argv   []string
	}{
		// ls: the labelled listing (table and --json), plain and with both envs.
		{spaceFilesThree, nil, []string{"space", "ls"}},
		{spaceFilesThree, nil, []string{"space", "ls", "--json"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag", "TERMAG_MY_FILES=ana-my-files"}, []string{"space", "ls"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag", "TERMAG_MY_FILES=ana-my-files"}, []string{"space", "ls", "--json"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=gone-space"}, []string{"space", "ls", "--json"}},
		// ls of a space's files: a bare name, a bare path in Project files, --mine's root.
		{spaceFilesThree, nil, []string{"space", "ls", "team:docs/"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "ls", "docs/"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "ls", "docs/", "--json"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag", "TERMAG_MY_FILES=ana-my-files"}, []string{"space", "ls", "--mine", "docs/"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "ls", "--mine", "docs/"}},
		// ls at a string prefix or a file: an empty listing names what in the parent starts
		// with the last segment, in text and in --json's segmentMatches.
		{spaceFilesThree, nil, []string{"space", "ls", "team:docs/inte"}},
		{spaceFilesThree, nil, []string{"space", "ls", "team:docs/notes"}},
		{spaceFilesThree, nil, []string{"space", "ls", "team:docs/a.md"}},
		{spaceFilesThree, nil, []string{"space", "ls", "team:docs/a.md", "--json"}},
		{spaceFilesThree, nil, []string{"space", "ls", "team:docs/inte", "--json"}},
		{spaceFilesThree, nil, []string{"space", "ls", "team:docs/gone/"}},
		// get, url, share, unshare, rm, mv: named, bare in Project files, --mine, and the refusals.
		{spaceFilesThree, nil, []string{"space", "get", "team:docs/a.md"}},
		{spaceFilesThree, []string{"TERMAG_MY_FILES=ana-my-files"}, []string{"space", "get", "--mine", "a.md"}},
		{spaceFilesThree, []string{"TERMAG_MY_FILES=ana-my-files"}, []string{"space", "url", "--mine", "a.md"}},
		{spaceFilesThree, []string{"TERMAG_MY_FILES=ana-my-files"}, []string{"space", "rm", "--mine", "a.md"}},
		{spaceFilesThree, []string{"TERMAG_MY_FILES=ana-my-files"}, []string{"space", "mv", "--mine", "a.md", "b.md"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "get", "docs/a.md"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "get", "--mine", "a.md"}},
		{spaceFilesThree, []string{"TERMAG_MY_FILES=X"}, []string{"space", "get", "--mine", "a.md"}},
		{spaceFilesThree, nil, []string{"space", "url", "team:docs/a.md"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "url", "a.md"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "url", "--mine", "a.md"}},
		{spaceFilesThree, nil, []string{"space", "share", "team:docs/a.md"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "share", "a.md"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "share", "--mine", "a.md"}},
		{spaceFilesThree, nil, []string{"space", "unshare", "team:docs/a.md"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "unshare", "a.md"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "unshare", "--mine", "a.md"}},
		{spaceFilesThree, nil, []string{"space", "rm", "team:docs/a.md"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "rm", "docs/a.md"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "rm", "--mine", "a.md"}},
		{spaceFilesThree, nil, []string{"space", "mv", "team:docs/a.md", "team:docs/b.md"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "mv", "docs/a.md", "b.md"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "mv", "--mine", "a.md", "b.md"}},
		{spaceFilesThree, []string{"TERMAG_SPACE=ana-termag"}, []string{"space", "mv", "a.md", "team:b.md"}},
	}
	for _, tc := range lines {
		name := strings.Join(append(append([]string{}, tc.env...), tc.argv...), " ")
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var fakes []*spaceFilesFake
			node, goOut := parityRunEnv(t, func(url string) http.Handler {
				f := &spaceFilesFake{url: url, spaces: tc.spaces}
				fakes = append(fakes, f)
				return f
			}, tc.env, tc.argv...)
			// `space url` prints the fake's presigned link, whose host is each run's own server.
			if len(fakes) == 2 {
				node = strings.ReplaceAll(node, fakes[0].url, "URL")
				goOut = strings.ReplaceAll(goOut, fakes[1].url, "URL")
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
