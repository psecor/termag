package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const slackChannelsTeam = `[` +
	`{"channelId":"C0GENERAL1","name":"general","private":false,"createdByTermag":false,"linkedBy":{"userId":"U1","email":"a@b.c"},"linkedVia":"cli","linkedAt":"2026-11-20T09:05:00.000Z","paused":false},` +
	`{"channelId":"G0SECRET01","name":"secret","private":true,"createdByTermag":true,"linkedBy":{"userId":"U2","email":null},"linkedVia":"slack","linkedAt":"2026-11-21T10:00:00.000Z","paused":true}]`

// The spaces' Slack status, as GET /spaces/:space/slack answers.
var slackStatuses = map[string]string{
	"team": `{"space":"team","enabled":true,"status":"active","runner":{"userId":"U1","email":"a@b.c"},"box":{"kind":"existing","id":"b1","name":"devbox"},` +
		`"pendingRunner":null,"caps":{"channelsPerSpace":5,"allowPrivate":true},"channels":` + slackChannelsTeam + `,"you":{"owner":true,"runner":true},"slack":"slack"}`,
	"newbox": `{"space":"newbox","enabled":true,"status":null,"runner":{"userId":"U9","email":null},"box":{"kind":"new","size":"small"},` +
		`"pendingRunner":{"userId":"U2","email":"kai@b.c"},"caps":{"channelsPerSpace":5,"allowPrivate":false},"channels":[],"you":{"owner":true,"runner":false},"slack":"fake"}`,
	"nobox": `{"space":"nobox","enabled":true,"status":"paused","runner":null,"box":null,"pendingRunner":null,"caps":{"channelsPerSpace":3,"allowPrivate":true},"channels":[],"you":{"owner":true,"runner":false},"slack":"none"}`,
	"solo":  `{"space":"solo","enabled":false,"status":null,"runner":null,"box":null,"pendingRunner":null,"caps":{"channelsPerSpace":5,"allowPrivate":true},"channels":[],"you":{"owner":true,"runner":false},"slack":"slack"}`,
	"half": `{"space":"half","enabled":false,"status":null,"runner":null,"box":null,"pendingRunner":null,"caps":{"channelsPerSpace":5,"allowPrivate":true},"channels":` +
		`[{"channelId":"G0SECRET01","name":"secret","private":true,"createdByTermag":true,"linkedBy":{"userId":"U2","email":null},"linkedVia":"slack","linkedAt":"2026-11-21T10:00:00.000Z","paused":false}],"you":{"owner":true,"runner":false},"slack":"slack"}`,
}

// The picker's channels: a query matches by substring, two to a page.
var slackPicker = []map[string]any{
	{"id": "C0GENERAL0", "name": "general-old", "private": false, "termagIn": true, "members": 12, "linkedTo": nil},
	{"id": "C0GENERAL2", "name": "general-new", "private": false, "termagIn": true, "members": 7},
	{"id": "C0GENERAL1", "name": "general", "private": false, "termagIn": true, "members": 40, "linkedTo": "team", "disabled": "channel_linked"},
	{"id": "C0RANDOM01", "name": "random", "private": false, "termagIn": false, "members": nil},
	{"id": "G0PRIV0001", "name": "priv", "private": true, "termagIn": false, "members": 3, "disabled": "not_in_channel"},
	{"id": "C0WORK0001", "name": "ws-web", "private": false, "termagIn": true, "members": 2, "disabled": "channel_workstream"},
	{"id": "C0LINKED02", "name": "elsewhere", "private": false, "termagIn": true, "members": 5, "disabled": "channel_linked"},
	{"id": "C0ODD00001", "name": "odd", "private": false, "termagIn": true, "members": 0, "disabled": "something_new"},
}

// slackFake is the orchestrator's space-Slack routes (routes/spaceSlack.ts) for team, newbox, nobox,
// solo and half; "hot" is a 429 rate_limited with a Retry-After (exit 8) and "full" a 413
// quota_exceeded (exit 7) on every route; any other space is a 404. Records each request but /usage,
// with its query.
type slackFake struct {
	mu       sync.Mutex
	requests []string
}

func (f *slackFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	reply := func(status int, body string) { w.WriteHeader(status); _, _ = w.Write([]byte(body)) }
	send := func(status int, v any) { b, _ := json.Marshal(v); reply(status, string(b)) }
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+strings.TrimPrefix(r.URL.RequestURI(), "/termag/api/cli/v1")+" "+string(body)))
	f.mu.Unlock()
	var in map[string]any
	_ = json.Unmarshal(body, &in)
	if path == "/spaces/slack/channels" {
		q := r.URL.Query().Get("query")
		switch q {
		case "hot":
			w.Header().Set("Retry-After", "30")
			reply(429, `{"error":"Too many requests; slow down","code":"rate_limited"}`)
			return
		case "many":
			// Never the exact name, and always another page.
			send(200, map[string]any{"channels": []any{map[string]any{"id": "C0MANY0001", "name": "many-more", "private": false, "termagIn": true, "members": 1}}, "nextCursor": "next"})
			return
		}
		var match []any
		for _, c := range slackPicker {
			if strings.Contains(c["name"].(string), q) {
				match = append(match, c)
			}
		}
		start := 0
		if cur := r.URL.Query().Get("cursor"); strings.HasPrefix(cur, "p") {
			start, _ = strconv.Atoi(cur[1:])
		}
		start = min(start, len(match))
		end := min(start+2, len(match))
		var next any
		if end < len(match) {
			next = "p" + strconv.Itoa(end)
		}
		page := append([]any{}, match[start:end]...)
		send(200, map[string]any{"channels": page, "nextCursor": next})
		return
	}
	rest := strings.Split(strings.TrimPrefix(path, "/spaces/"), "/")
	space := rest[0]
	switch space {
	case "hot":
		w.Header().Set("Retry-After", "30")
		reply(429, `{"error":"Too many requests; slow down","code":"rate_limited"}`)
		return
	case "full":
		reply(413, `{"error":"This space is over its Slack channel quota","code":"quota_exceeded"}`)
		return
	}
	status, ok := slackStatuses[space]
	if !ok || len(rest) < 2 || rest[1] != "slack" {
		reply(404, `{"error":"No such space","code":"not_found"}`)
		return
	}
	sub := strings.Join(rest[2:], "/")
	switch {
	case r.Method == "GET" && sub == "":
		reply(200, status)
	case r.Method == "POST" && (sub == "pause" || sub == "resume"):
		reply(200, status)
	case r.Method == "DELETE" && sub == "":
		switch space {
		case "team":
			reply(200, `{"disabled":true,"unlinked":2}`)
		case "half":
			reply(200, `{"disabled":true,"unlinked":0,"remaining":1}`)
		case "newbox":
			reply(200, `{"disabled":true,"unlinked":1,"unfrozen":1}`)
		case "nobox":
			reply(200, `{"disabled":false,"unlinked":0,"reenabled":true}`)
		default:
			reply(200, `{"disabled":true,"unlinked":0,"unfrozen":2,"remaining":1}`)
		}
	case r.Method == "POST" && sub == "runner":
		if space == "solo" {
			reply(409, `{"error":"Slack is off for solo","code":"conflict"}`)
			return
		}
		if to, ok := in["offer"].(string); ok {
			reply(200, strings.Replace(status, `"pendingRunner":null`, `"pendingRunner":{"userId":"U7","email":"`+to+`"}`, 1))
			return
		}
		reply(200, status)
	case r.Method == "POST" && sub == "channels/preview":
		id, _ := in["channelId"].(string)
		switch {
		case in["create"] != nil:
			send(200, map[string]any{"bystanders": 0, "needsInvite": false, "firstLink": space == "solo", "channelName": nil, "isPrivate": false})
		case id == "G0PRIV0001":
			send(200, map[string]any{"bystanders": nil, "needsInvite": true, "firstLink": false, "channelName": "priv", "isPrivate": true})
		case id == "C0GENERAL1" && space == "team":
			send(200, map[string]any{"bystanders": 3, "needsInvite": false, "firstLink": false, "channelName": "general", "isPrivate": false, "alreadyLinked": true})
		case id == "C0ONE00001":
			send(200, map[string]any{"bystanders": 1, "needsInvite": false, "firstLink": true, "channelName": nil, "isPrivate": false})
		case id == "C0NULL0001":
			send(200, map[string]any{"bystanders": nil, "needsInvite": false, "firstLink": false, "channelName": "quiet", "isPrivate": false})
		case id == "C0LINKED02":
			reply(409, `{"error":"#elsewhere is linked to another space","code":"conflict"}`)
		default:
			send(200, map[string]any{"bystanders": 3, "needsInvite": false, "firstLink": space == "solo", "channelName": strings.ToLower(id), "isPrivate": false})
		}
	case r.Method == "POST" && sub == "channels":
		if c, ok := in["create"].(map[string]any); ok {
			res := map[string]any{"channel": map[string]any{"channelId": "C0NEW00001", "name": c["name"], "private": c["private"], "createdByTermag": true}, "already": false, "failedInvites": []any{}}
			if c["inviteMembers"] == true {
				res["failedInvites"] = []any{map[string]any{"id": "U5", "error": "user_disabled"}, map[string]any{"id": "U6", "error": "not_in_team"}}
			}
			send(200, res)
			return
		}
		id, _ := in["channelId"].(string)
		already := in["onlyIfLinked"] == true
		send(200, map[string]any{"channel": map[string]any{"channelId": id, "name": map[bool]string{true: "general", false: strings.ToLower(id)}[already], "private": false, "createdByTermag": false}, "already": already, "failedInvites": []any{}})
	case strings.HasPrefix(sub, "channels/") && r.Method == "GET":
		id := strings.TrimPrefix(sub, "channels/")
		switch id {
		case "C0GENERAL1":
			reply(200, `{"channel":{"channelId":"C0GENERAL1","name":"general"},"threads":4,"canArchive":false}`)
		case "G0SECRET01":
			reply(200, `{"channel":{"channelId":"G0SECRET01","name":"secret"},"threads":1,"canArchive":true}`)
		case "C0RANDOM01":
			reply(200, `{"channel":{"channelId":"C0RANDOM01","name":"random"},"threads":null,"canArchive":false}`)
		default:
			reply(404, `{"error":"That channel is not linked to `+space+`","code":"not_found"}`)
		}
	case strings.HasPrefix(sub, "channels/") && r.Method == "DELETE":
		id := strings.TrimPrefix(sub, "channels/")
		names := map[string]string{"C0GENERAL1": "general", "G0SECRET01": "secret", "C0RANDOM01": "random"}
		send(200, map[string]any{"unlinked": id, "name": names[id], "archived": r.URL.Query().Get("archive") == "true"})
	default:
		reply(404, `{"error":"No such CLI endpoint","code":"not_found"}`)
	}
}

var slackLines = [][]string{
	// usage
	{"space", "slack"},
	{"space", "slack", "frobnicate"},
	{"space", "slack", "status"},
	{"space", "slack", "link"},
	{"space", "slack", "unlink", "team"},
	{"space", "slack", "runner", "team"},
	{"space", "slack", "runner", "team", "offer"},
	{"space", "slack", "runner", "team", "take"},
	{"space", "slack", "runner", "team", "accept", "--runner-box", "devbox", "--new-box"},
	{"space", "slack", "link", "team", "#x", "--create", "y"},
	{"space", "slack", "link", "team", "#x", "--private"},
	{"space", "slack", "link", "team", "--invite-members"},
	{"space", "slack", "link", "team", "#x", "--runner-box", "devbox", "--new-box"},
	{"space", "slack", "link", "team", "--create", "", "--yes"},
	{"space", "slack", "a", "b", "c", "d", "e"},
	// status
	{"space", "slack", "status", "team"},
	{"space", "slack", "status", "team", "--json"},
	{"space", "slack", "status", "newbox"},
	{"space", "slack", "status", "nobox"},
	{"space", "slack", "status", "solo"},
	{"space", "slack", "status", "half"},
	{"space", "slack", "status", "half", "--json"},
	{"space", "slack", "status", "ghost"},
	{"space", "slack", "status", "ghost", "--json"},
	{"space", "slack", "status", "hot"},
	{"space", "slack", "status", "hot", "--json"},
	{"space", "slack", "status", "full"},
	{"space", "slack", "status", "full", "--json"},
	// channels
	{"space", "slack", "channels"},
	{"space", "slack", "channels", "--json"},
	{"space", "slack", "channels", "general"},
	{"space", "slack", "channels", "e"},
	{"space", "slack", "channels", "zzz"},
	{"space", "slack", "channels", "zzz", "--json"},
	{"space", "slack", "channels", "a b&c"},
	{"space", "slack", "channels", "hot"},
	// link
	{"space", "slack", "link", "solo", "C0RANDOM01"},
	{"space", "slack", "link", "solo", "C0RANDOM01", "--yes"},
	{"space", "slack", "link", "solo", "C0RANDOM01", "--yes", "--json"},
	{"space", "slack", "link", "solo", "#Random", "--yes"},
	{"space", "slack", "link", "solo", "general-old", "--yes", "--runner-box", "devbox"},
	{"space", "slack", "link", "solo", "#general", "--yes", "--new-box"},
	{"space", "slack", "link", "solo", "<#C0ONE00001|one>", "--yes"},
	{"space", "slack", "link", "solo", "<#C0ONE00001>", "--yes"},
	{"space", "slack", "link", "solo", "C0NULL0001", "--yes"},
	{"space", "slack", "link", "solo", "#priv", "--yes"},
	{"space", "slack", "link", "solo", "#priv", "--yes", "--json"},
	{"space", "slack", "link", "team", "#general"},
	{"space", "slack", "link", "team", "C0GENERAL1", "--json"},
	{"space", "slack", "link", "solo", "#elsewhere", "--yes"},
	{"space", "slack", "link", "solo", "#nothing", "--yes"},
	{"space", "slack", "link", "solo", "#many", "--yes"},
	{"space", "slack", "link", "solo", "#many", "--yes", "--json"},
	{"space", "slack", "link", "solo", "--create", "#launch", "--yes"},
	{"space", "slack", "link", "solo", "--create", "launch", "--private", "--invite-members", "--yes"},
	{"space", "slack", "link", "solo", "--create", "launch", "--private", "--invite-members", "--yes", "--json"},
	{"space", "slack", "link", "solo", "--create", "launch"},
	{"space", "slack", "link", "ghost", "C0RANDOM01", "--yes"},
	{"space", "slack", "link", "hot", "C0RANDOM01", "--yes"},
	{"space", "slack", "link", "full", "--create", "x", "--yes", "--json"},
	{"space", "slack", "link", "solo", "#hot", "--yes"},
	// unlink
	{"space", "slack", "unlink", "team", "#general"},
	{"space", "slack", "unlink", "team", "#General", "--yes"},
	{"space", "slack", "unlink", "team", "C0GENERAL1", "--yes", "--json"},
	{"space", "slack", "unlink", "team", "general", "--yes", "--archive"},
	{"space", "slack", "unlink", "team", "#secret", "--yes", "--archive"},
	{"space", "slack", "unlink", "team", "G0SECRET01", "--yes", "--archive", "--json"},
	{"space", "slack", "unlink", "team", "#random", "--yes"},
	{"space", "slack", "unlink", "team", "#nothing", "--yes"},
	{"space", "slack", "unlink", "team", "C0ODD00001", "--yes"},
	{"space", "slack", "unlink", "ghost", "#general", "--yes"},
	{"space", "slack", "unlink", "hot", "#general", "--yes", "--json"},
	// pause, resume, disable
	{"space", "slack", "pause", "team"},
	{"space", "slack", "pause", "team", "--json"},
	{"space", "slack", "resume", "team"},
	{"space", "slack", "resume", "ghost"},
	{"space", "slack", "pause", "full"},
	{"space", "slack", "pause"},
	{"space", "slack", "disable", "team"},
	{"space", "slack", "disable", "team", "--yes"},
	{"space", "slack", "disable", "team", "--yes", "--json"},
	{"space", "slack", "disable", "half", "--yes"},
	{"space", "slack", "disable", "half", "--yes", "--json"},
	{"space", "slack", "disable", "newbox", "--yes"},
	{"space", "slack", "disable", "nobox", "--yes"},
	{"space", "slack", "disable", "nobox", "--yes", "--json"},
	{"space", "slack", "disable", "solo", "--yes"},
	{"space", "slack", "disable", "ghost", "--yes"},
	{"space", "slack", "disable", "hot", "--yes"},
	// runner
	{"space", "slack", "runner", "team", "offer", "kai@b.c"},
	{"space", "slack", "runner", "team", "offer", "kai@b.c", "--json"},
	{"space", "slack", "runner", "team", "accept"},
	{"space", "slack", "runner", "team", "accept", "--runner-box", "devbox"},
	{"space", "slack", "runner", "team", "accept", "--new-box", "--json"},
	{"space", "slack", "runner", "team", "cancel"},
	{"space", "slack", "runner", "solo", "cancel"},
	{"space", "slack", "runner", "hot", "cancel"},
}

// Node and Go print the same, byte for byte, exit the same and send the same requests, for each line.
func TestSpaceSlackMatchesNode(t *testing.T) {
	for _, argv := range slackLines {
		t.Run(strings.Join(argv[2:], " "), func(t *testing.T) {
			t.Parallel()
			var mu sync.Mutex
			var fakes []*slackFake
			node, goOut := parityRun(t, func() http.Handler {
				f := &slackFake{}
				mu.Lock()
				fakes = append(fakes, f)
				mu.Unlock()
				return f
			}, argv...)
			if os.Getenv("PARITY_DEBUG") != "" {
				t.Logf("Node:\n%s\nrequests %q", node, fakes[0].requests)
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

// Pinned in-process, so they hold without Node: the lines and the requests each sends.
func TestSpaceSlackCommands(t *testing.T) {
	cases := []struct {
		argv     []string
		code     int
		out, err string
		requests string
	}{
		{[]string{"status", "team"}, 0, "team: Slack active, runner a@b.c on devbox.\n2 of 5 channels linked.\n" +
			"CHANNEL                     LINKED BY  VIA    LINKED      ID\n" +
			"#general                    a@b.c      cli    2026-11-20  C0GENERAL1\n" +
			"#secret (private) (paused)  U2         slack  2026-11-21  G0SECRET01\n", "", "GET /spaces/team/slack"},
		{[]string{"status", "newbox"}, 0, "newbox: Slack null, runner U9 on a new small box; offered to kai@b.c.\n0 of 5 channels linked (fake Slack workspace).\n", "", ""},
		{[]string{"link", "solo", "#general", "--yes", "--new-box"}, 0, "Linked #c0general1 to solo. Mention @termag there to talk to the space.\n",
			"Link #c0general1 to solo?\n  3 people in it are not members of solo, and will see what termag answers there.\n  This is solo's first channel: it turns Slack on for the space, with you as its runner.\n",
			"GET /spaces/slack/channels?query=general\nGET /spaces/slack/channels?query=general&cursor=p2\n" +
				"POST /spaces/solo/slack/channels/preview {\"channelId\":\"C0GENERAL1\",\"runner\":{\"box\":{\"new\":{\"size\":\"small\"}}}}\n" +
				"POST /spaces/solo/slack/channels {\"channelId\":\"C0GENERAL1\",\"runner\":{\"box\":{\"new\":{\"size\":\"small\"}}}}"},
		{[]string{"link", "team", "#general"}, 0, "#general was already linked to team.\n", "",
			"GET /spaces/slack/channels?query=general\nGET /spaces/slack/channels?query=general&cursor=p2\nPOST /spaces/team/slack/channels/preview {\"channelId\":\"C0GENERAL1\"}\nPOST /spaces/team/slack/channels {\"channelId\":\"C0GENERAL1\",\"onlyIfLinked\":true}"},
		{[]string{"link", "solo", "#priv", "--yes"}, 1, "", "Link #priv to solo?\n  termag isn't in this private channel: run `/invite @termag` there first.\n  termag can't see who is in the channel yet.\ntermag: termag isn't in #priv: run `/invite @termag` in the channel, then link it again\n", ""},
		{[]string{"link", "solo", "C0RANDOM01"}, 2, "", "Link #c0random01 to solo?\n  3 people in it are not members of solo, and will see what termag answers there.\n  This is solo's first channel: it turns Slack on for the space, with you as its runner.\n" +
			"termag: Link #c0random01 to solo: pass --yes to confirm when no terminal is attached\n", ""},
		{[]string{"unlink", "team", "#secret", "--yes", "--archive"}, 0, "Unlinked #secret from team, and archived it.\n",
			"Unlink #secret from team and archive it?\n  termag stops answering for team in #secret.\n  1 termag thread there will stop answering.\n",
			"GET /spaces/team/slack\nGET /spaces/team/slack/channels/G0SECRET01\nDELETE /spaces/team/slack/channels/G0SECRET01?archive=true"},
		{[]string{"disable", "half", "--yes"}, 1, "Slack is off for half; 0 channel(s) unlinked.\n", "termag: 1 channel(s) are still linked; run `termag space slack disable half` again\n", ""},
		{[]string{"runner", "team", "take"}, 2, "", "termag: Unknown runner action \"take\": offer <email>, accept or cancel\n", ""},
		{[]string{"status", "hot"}, 8, "", "termag: Too many requests; slow down\n" +
			"termag: rate-limited; retry only with backoff (error: rate_limited, retry: backoff) — wait at least 30 s (the server's Retry-After), then retry with exponential backoff and jitter, never in a tight loop\n", ""},
		{[]string{}, 2, "", "termag: Say what to do. Usage:\n  " + strings.Join(slackUsage, "\n  ") + "\n", ""},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := &slackFake{}
			srv := httptest.NewServer(f)
			t.Cleanup(srv.Close)
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			if code := Run(append([]string{"space", "slack"}, tc.argv...), c); code != tc.code {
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

// link, unlink and disable ask on a terminal, after the preview: a no sends nothing more.
func TestSpaceSlackConfirms(t *testing.T) {
	for _, tc := range []struct {
		argv     []string
		question string
		requests string
	}{
		{[]string{"link", "solo", "C0RANDOM01"}, "Link #c0random01 to solo? [y/N] ", "POST /spaces/solo/slack/channels/preview {\"channelId\":\"C0RANDOM01\"}"},
		{[]string{"unlink", "team", "#general"}, "Unlink #general from team? [y/N] ", "GET /spaces/team/slack\nGET /spaces/team/slack/channels/C0GENERAL1"},
		{[]string{"disable", "team"}, "Turn Slack off for team, unlinking every channel? [y/N] ", ""},
	} {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := &slackFake{}
			srv := httptest.NewServer(f)
			t.Cleanup(srv.Close)
			c, _, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			var asked string
			c.Interactive, c.Confirm = true, func(q string) bool { asked = q; return false }
			if code := Run(append([]string{"space", "slack"}, tc.argv...), c); code != 1 || !strings.HasSuffix(errb.String(), "termag: Cancelled\n") {
				t.Errorf("exit %d, stderr %q", code, errb.String())
			}
			if asked != tc.question || strings.Join(f.requests, "\n") != tc.requests {
				t.Errorf("asked %q, requests %q", asked, f.requests)
			}
		})
	}
}
