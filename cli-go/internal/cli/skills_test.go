package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeSkills is an orchestrator for send, feedback, models and handoff, with answers chosen by
// name to cover each command's paths (an old orchestrator, refusals, a handoff already open).
type fakeSkills struct {
	mu       sync.Mutex
	requests []string // every request but /usage, GET /boxes and GET /projects
	polls    map[string]int
	sendFail int // 503s before /send answers (the retry)
}

func newFakeSkills() *fakeSkills { return &fakeSkills{polls: map[string]int{}} }

var skillsBoxes = []any{
	map[string]any{"id": "b1", "name": "devbox", "state": "running"},
	map[string]any{"id": "b2", "name": "plain", "state": "running"},
	map[string]any{"id": "b3", "name": "ancient", "state": "running"},
}

var skillsProjects = []any{
	map[string]any{"id": "p1", "name": "app", "ref": "devbox/app", "box": map[string]any{"id": "b1", "name": "devbox"}, "workstreams": []any{"main", "feat"}},
	map[string]any{"id": "p2", "name": "busy", "ref": "devbox/busy", "box": map[string]any{"id": "b1", "name": "devbox"}, "workstreams": []any{"main"}},
	map[string]any{"id": "p3", "name": "doomed", "ref": "devbox/doomed", "box": map[string]any{"id": "b1", "name": "devbox"}, "workstreams": []any{"main"}},
	map[string]any{"id": "p4", "name": "slow", "ref": "devbox/slow", "box": map[string]any{"id": "b1", "name": "devbox"}, "workstreams": []any{"main"}},
}

var skillsModels = map[string]any{
	"providers": map[string]any{
		"claude": []any{map[string]any{"id": nil, "label": "Anthropic", "models": []any{
			map[string]any{"id": "opus", "label": "Opus 5.5", "arg": "opus", "context": 1048576, "efforts": []any{"low", "medium", "high", "xhigh", "max"}},
			map[string]any{"id": "haiku", "label": "Haiku 5.5", "arg": "haiku", "context": 200000, "efforts": []any{"low", "high"}},
		}}},
		"claude-chat": []any{
			map[string]any{"id": nil, "label": "Anthropic", "models": []any{map[string]any{"id": "sonnet", "label": "Sonnet 5.5", "arg": "sonnet", "context": 2000000}}},
			map[string]any{"id": "fireworks", "label": "Fireworks", "models": []any{map[string]any{"id": "kimi", "label": "Kimi K3", "arg": "fireworks:kimi-k3", "context": 262144, "efforts": []any{}}}},
		},
		"newharness": []any{map[string]any{"id": nil, "label": "Somewhere", "models": []any{map[string]any{"id": "x", "label": "X", "arg": "x"}}}},
	},
}

func (f *fakeSkills) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	if r.URL.RawQuery != "" {
		path += "?" + r.URL.RawQuery
	}
	raw, _ := io.ReadAll(r.Body)
	var in map[string]any
	_ = json.Unmarshal(raw, &in)
	reply := func(status int, v any) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}
	refuse := func(status int, code, msg string) { reply(status, map[string]any{"error": msg, "code": code}) }
	switch {
	case path == "/usage":
		w.WriteHeader(204)
		return
	case r.Method == "GET" && path == "/boxes":
		reply(200, map[string]any{"boxes": skillsBoxes})
		return
	case r.Method == "GET" && path == "/projects":
		reply(200, map[string]any{"projects": skillsProjects})
		return
	}
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+path+" "+string(raw)))
	switch {
	case r.Method == "GET" && path == "/models":
		reply(200, skillsModels)
	case r.Method == "GET" && path == "/models?box=b1":
		m := map[string]any{"providers": map[string]any{}, "ask": map[string]any{"box": "devbox", "modelChoice": true,
			"fireworks":    []any{map[string]any{"id": "kimi", "label": "Kimi K3", "arg": "fireworks:kimi-k3"}},
			"codex":        []any{map[string]any{"id": "gpt-6.2-sol", "label": "GPT-6.2 Sol", "arg": "codex:gpt-6.2-sol", "context": 262144, "efforts": []any{"low", "medium", "high", "xhigh"}}},
			"codexDefault": "gpt-6.2-sol", "codexRefusal": nil}}
		reply(200, m)
	case r.Method == "GET" && path == "/models?box=b2":
		reply(200, map[string]any{"providers": skillsModels["providers"], "ask": map[string]any{"box": "plain", "modelChoice": true, "fireworks": []any{}, "fireworksRefusal": "ask-fireworks-enabled is off for you",
			"codex": []any{}, "codexDefault": nil, "codexRefusal": "ask-codex-v1 is not on for you on plain"}})
	case r.Method == "GET" && path == "/models?box=b3":
		refuse(404, "not_found", "No such CLI endpoint")
	case r.Method == "POST" && path == "/feedback":
		body, _ := in["body"].(string)
		red := []any{}
		if strings.Contains(body, "server-side") {
			red = append(red, "private key", "tmag token")
		}
		if strings.Contains(body, "refuse") {
			refuse(400, "failed", "Feedback is off here")
			return
		}
		reply(201, map[string]any{"id": "fb_1", "status": "new", "redacted": red})
	case r.Method == "GET" && path == "/send/targets":
		reply(200, map[string]any{"sessions": []any{
			map[string]any{"address": "ws:aaa", "name": "devbox/app@main", "title": "Fix the login page", "box": map[string]any{"name": "devbox", "status": "running"}, "ask": nil},
			map[string]any{"address": "ws:bbb", "name": "devbox/app@feat", "title": "Login refactor", "box": map[string]any{"name": "devbox", "status": "running"}, "ask": nil},
			map[string]any{"address": "ws:ccc", "name": "plain/web@main", "title": nil, "box": nil, "ask": map[string]any{"thread": "t1"}},
			map[string]any{"address": "ws:ddd", "name": "plain/login@main", "title": "Login", "box": nil, "ask": nil},
			map[string]any{"address": "ws:eee", "name": "plain/greek@main", "title": "ΣΤΌΧΟΣ", "box": nil, "ask": nil},
		}})
	case r.Method == "POST" && path == "/send":
		target, _ := in["target"].(string)
		switch target {
		case "devbox/parked":
			reply(409, map[string]any{"error": "devbox is parked", "code": "box_parked", "id": in["id"]})
			return
		case "missing":
			refuse(404, "not_found", "You have no chat session missing")
			return
		case "gone":
			refuse(404, "not_found", "No such CLI endpoint")
			return
		case "offline":
			// The chat refused it (backend cliSendPrisma.test.ts): a 503 that names the message, which
			// is not a deploy, so nothing sends it again.
			reply(503, map[string]any{"error": "The box's agent is offline", "code": "offline", "id": in["id"]})
			return
		case "flaky":
			if f.sendFail > 0 {
				f.sendFail--
				reply(503, map[string]any{"error": "The orchestrator is restarting"})
				return
			}
		}
		replyKind, replyTo := "expected", any(nil)
		if rt, ok := in["replyTo"].(string); ok {
			replyTo = rt
		} else if s, ok := in["sender"].(map[string]any); ok {
			replyTo = fmt.Sprint("ws:", s["workstream"])
		}
		if in["reply"] == false || replyTo == nil {
			replyKind = "none"
		}
		outcome, title := "sent", any(nil)
		switch target {
		case "ws:bbb":
			outcome, title = "queued", "Login refactor"
		case "devbox/app@feat":
			outcome = "live"
		case "devbox/app":
			if in["wake"] == false {
				outcome = "mystery"
			}
		case "plain/web":
			outcome = "held"
		}
		reply(200, map[string]any{"id": in["id"], "conversation": in["id"], "hop": 0, "re": in["re"],
			"target":  map[string]any{"address": "ws:zzz", "name": target, "title": title},
			"outcome": outcome, "reply": replyKind, "replyTo": replyTo})
	case r.Method == "GET" && strings.HasPrefix(path, "/send/address?"):
		chat := !strings.Contains(path, "pane")
		reply(200, map[string]any{"address": "ws:me", "name": "devbox/app@main", "title": "My session", "chat": chat})
	case r.Method == "POST" && strings.HasPrefix(path, "/projects/") && strings.HasSuffix(path, "/handoff"):
		id := strings.TrimSuffix(strings.TrimPrefix(path, "/projects/"), "/handoff")
		if id == "p2" {
			reply(409, map[string]any{"error": "A handoff of this agent is already under way", "code": "handoff_open", "handoffId": "h9"})
			return
		}
		mode, _ := in["mode"].(string)
		h := map[string]any{"id": "h_" + id, "mode": mode, "requestedMode": mode, "fromProvider": "claude", "toProvider": in["provider"], "state": "requested", "reason": nil}
		if mode == "compact" {
			// Compact isn't possible for this agent; the orchestrator restarts instead.
			h["mode"] = "restart"
		}
		res := map[string]any{"handoff": h}
		if note, ok := in["note"].(string); ok && note != "" {
			res["note"] = "Your note goes into the handoff"
		}
		reply(201, res)
	case r.Method == "GET" && strings.HasPrefix(path, "/handoffs/"):
		id := strings.TrimPrefix(path, "/handoffs/")
		f.polls[id]++
		h := map[string]any{"id": id, "mode": "clear", "requestedMode": "clear", "fromProvider": "claude", "toProvider": nil, "state": "done", "reason": nil}
		switch id {
		case "h9":
			h["state"], h["reason"] = "failed", "the agent never finished its turn"
		case "h_p3":
			h["state"], h["reason"] = "aborted", "the pane was closed"
		case "h_p4":
			if f.polls[id] == 1 {
				h["state"], h["reason"] = "writing", "not shown while open"
			}
		}
		reply(200, h)
	default:
		refuse(404, "not_found", "No such CLI endpoint")
	}
}

var skillsOutIDRE = regexp.MustCompile(`\b[a-z0-9]{24}\b`)

var skillsIDRE = regexp.MustCompile(`"id":"[a-z0-9]{24}"`)

// skillsRequests is the requests with what differs by runtime replaced: the message id (random)
// and the CLI's version (Go's counts cli-go/ too).
func (f *fakeSkills) skillsRequests() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, r := range f.requests {
		r = cliVersionRE.ReplaceAllString(r, `"cliVersion":"<v>"`)
		out = append(out, skillsIDRE.ReplaceAllString(r, `"id":"<id>"`))
	}
	return strings.Join(out, "\n")
}

var skillsLines = [][]string{
	// models
	{"models"},
	{"models", "--json"},
	{"models", "devbox"},
	{"models", " devbox "},
	{"models", "b2"},
	{"models", "plain", "--json"},
	{"models", "nobox"},
	{"models", "ancient"},
	{"models", "ancient", "--json"},
	{"models", "a", "b"},
	// feedback
	{"feedback"},
	{"feedback", "  "},
	{"feedback", "the sidebar is great"},
	{"feedback", " the sidebar is great ", "--kind", " praise "},
	{"feedback", "x", "--kind", "rant"},
	{"feedback", "x", "--kind="},
	{"feedback", "x", "--kind", "idea", "--agent", "codex", "--model", "gpt-6"},
	{"feedback", "x", "--agent=", "--json"},
	{"feedback", "my key " + fakeBoxToken + " leaked"},
	{"feedback", "my key " + fakeBoxToken + " leaked", "--json"},
	{"feedback", "server-side redaction"},
	{"feedback", "server-side redaction " + fakeBoxToken, "--json"},
	{"feedback", "please refuse"},
	{"feedback", "please refuse", "--json"},
	{"feedback", strings.Repeat("é", 5000)},
	{"feedback", strings.Repeat("😀", 2501)},
	{"feedback", "--", "- the sidebar is confusing"},
	// send
	{"send"},
	{"send", "devbox/app"},
	{"send", "devbox/app", "  "},
	{"send", "devbox/app", "hello"},
	{"send", "devbox/app", "hello", "--json"},
	{"send", "devbox/app", "hello", "--no-reply"},
	{"send", "devbox/app", "hello", "--reply-to", " ws:mine "},
	{"send", "devbox/app", "hello", "--no-wake"},
	{"send", "devbox/app@feat", "hi", "--re", " abcdefgh12 ", "--from", " Ada's laptop "},
	{"send", "plain/web", "hi", "--from", strings.Repeat("ü", 80)},
	{"send", "plain/web", "hi", "--from", strings.Repeat("ü", 81)},
	{"send", "plain/web", "hi", "--from", " "},
	{"send", "plain/web", "hi", "--re", "ABC"},
	{"send", "plain/web", "hi", "--reply-to", ""},
	{"send", "devbox/parked", "hi", "--no-wake"},
	{"send", "devbox/parked", "hi", "--no-wake", "--json"},
	{"send", "missing", "hi"},
	{"send", "gone", "hi"},
	{"send", "gone", "hi", "--json"},
	{"send", "--find", "login", "hi"},
	{"send", "--find", "login", "hi", "--json"},
	{"send", "--find", "devbox/app", "hi"},
	{"send", "--find", "devbox/app", "hi", "--json"},
	{"send", "--find", "page", "hi"},
	{"send", "--find", "LOGIN REFACTOR", "hi"},
	{"send", "--find", " login ", "hi"},
	{"send", "--find", "fix login", "hi"},
	{"send", "--find", "web ws:ccc", "hi"},
	{"send", "--find", "nothing here", "hi"},
	{"send", "--find", "nothing here", "hi", "--json"},
	{"send", "--find", "  ", "hi"},
	{"send", "--find", "login", "a", "b"},
	{"send", "--find", "login"},
	// A final sigma: ΣΤΌΧΟΣ lowers to στόχος in JS, with ς at the end.
	{"send", "--find", "στόχος", "hi"},
	{"send", "--find", "ΣΤΌΧΟΣ", "hi", "--json"},
	{"send", "--find", "στόχοσ", "hi"},
	// The chat's own refusal, a 503 naming the message: refused at once, never retried.
	{"send", "offline", "hi"},
	{"send", "offline", "hi", "--json"},
	{"send", "--address"},
	{"send", "--address", "x"},
	{"send", "--address", "--json"},
	// handoff
	{"handoff"},
	{"handoff", "devbox"},
	{"handoff", "devbox/app@"},
	{"handoff", "devbox/a pp"},
	{"handoff", "devbox/a pp"},
	{"handoff", "devbox/app", "--mode", "nuke"},
	{"handoff", "devbox/app", "--mode="},
	{"handoff", "devbox/app", "--agent", "codex", "--mode", "clear"},
	{"handoff", "devbox/app", "--timeout", "5"},
	{"handoff", "devbox/app", "--wait", "--timeout", "0"},
	{"handoff", "devbox/app", "--wait", "--timeout", "0x"},
	{"handoff", "devbox/app"},
	{"handoff", "devbox/app", "--yes"},
	{"handoff", "devbox/app", "--yes", "--json"},
	{"handoff", "devbox/app@feat", "--yes", "--note", "look at the tests"},
	{"handoff", "devbox/app@nope", "--yes"},
	{"handoff", "devbox/nope", "--yes"},
	{"handoff", "nobox/app", "--yes"},
	{"handoff", "b1/app", "--yes", "--agent", "codex"},
	{"handoff", "devbox/app", "--yes", "--agent=", "--mode", "restart"},
	{"handoff", "devbox/app", "--yes", "--mode", "compact", "--json"},
	{"handoff", "devbox/app", "--yes", "--wait"},
	{"handoff", "devbox/app", "--yes", "--wait", "--json"},
	{"handoff", "devbox/slow", "--yes", "--wait", "--timeout", "0o1750"},
	{"handoff", "devbox/doomed", "--yes", "--wait"},
	{"handoff", "devbox/doomed", "--yes"},
	{"handoff", "devbox/busy", "--yes"},
	{"handoff", "devbox/busy", "--yes", "--json"},
	{"handoff", "devbox/busy", "--yes", "--wait"},
	{"handoff", "devbox/busy", "--yes", "--wait", "--json"},
}

// Node and Go print the same, byte for byte, exit the same, and send the same requests.
func TestSkillCommandsMatchNode(t *testing.T) {
	for _, argv := range skillsLines {
		t.Run(strings.Join(argv, " "), func(t *testing.T) {
			t.Parallel()
			var fakes []*fakeSkills
			node, goOut := parityRun(t, func() http.Handler { f := newFakeSkills(); fakes = append(fakes, f); return f }, argv...)
			// A send's message id is random on both sides.
			node, goOut = skillsOutIDRE.ReplaceAllString(node, "<id>"), skillsOutIDRE.ReplaceAllString(goOut, "<id>")
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if len(fakes) == 2 && fakes[0].skillsRequests() != fakes[1].skillsRequests() {
				t.Errorf("requests:\nNode:\n%s\nGo:\n%s", fakes[0].skillsRequests(), fakes[1].skillsRequests())
			}
		})
	}
}

func skillsCtx(t *testing.T, f *fakeSkills) (*Ctx, func() (string, string)) {
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	c, out, errb := testCtx(t)
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	c.NewMessageID = func() string { return "m0000000000000000000000001" }
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	return c, func() (string, string) { return out.String(), errb.String() }
}

// Pinned in-process, so they hold without Node: the lines, the requests, and what parityRun can't
// reach (stdin, a session's environment, a retried send, a terminal's confirm).
func TestSkillCommands(t *testing.T) {
	const id = "m0000000000000000000000001"
	cases := []struct {
		argv     []string
		env      map[string]string
		stdin    string
		code     int
		out, err string
		requests []string
	}{
		{argv: []string{"models", "devbox"}, out: "No model to choose: every agent runs on its default.\n\nAn ask on devbox:\n  --model opus|sonnet|haiku\n  Fireworks: fireworks:kimi-k3 (Kimi K3)\n  Codex: codex:gpt-6.2-sol (GPT-6.2 Sol, --effort low,medium,high,xhigh); codex alone is codex:gpt-6.2-sol\n\n" + modelsFooter + "\n",
			requests: []string{"GET /models?box=b1"}, err: ""},
		{argv: []string{"models", "plain"}, out: "AGENT               INFERENCE  MODEL       --model            CONTEXT  --effort\nclaude (pane)       Anthropic  Opus 5.5    opus               1M       low…max\nclaude (pane)       Anthropic  Haiku 5.5   haiku              195K     low,high\nclaude-chat (chat)  Anthropic  Sonnet 5.5  sonnet             1.9M\nclaude-chat (chat)  Fireworks  Kimi K3     fireworks:kimi-k3  256K     -\nnewharness          Somewhere  X           x\n\nAn ask on plain:\n  --model opus|sonnet|haiku\n  Fireworks: none (ask-fireworks-enabled is off for you)\n  Codex: none (ask-codex-v1 is not on for you on plain)\n\n" + modelsFooter + "\n",
			requests: []string{"GET /models?box=b2"}, err: ""},
		{argv: []string{"models", "ancient"}, code: 3, err: "termag: This orchestrator has no model list for the CLI yet (it predates `termag models`)\n", requests: []string{"GET /models?box=b3"}},
		{argv: []string{"feedback", "-", "--kind", "problem"}, stdin: "  the inbox is slow \n", env: map[string]string{"TERMAG_PROJECT_ID": "p1", "TERMAG_WORKSTREAM": "main", "CLAUDECODE": "1", "ANTHROPIC_MODEL": " opus "},
			out:      "Logged feedback fb_1. Thanks: termag's admins read every piece.\n",
			requests: []string{`POST /feedback {"body":"the inbox is slow","kind":"problem","cliVersion":"` + Version + `","agentProvider":"claude","agentModel":"opus","projectId":"p1","workstream":"main"}`}},
		{argv: []string{"feedback", "-"}, stdin: " \n", code: 2, err: "termag: The feedback is empty: give what the person said about termag\n"},
		{argv: []string{"feedback", "key " + fakeBoxToken}, out: "Logged feedback fb_1. Thanks: termag's admins read every piece.\n", err: "Redacted before logging: termag agent token.\n",
			requests: []string{`POST /feedback {"body":"key [redacted: termag agent token]","cliVersion":"` + Version + `"}`}},
		{argv: []string{"send", "devbox/app", "-"}, stdin: "from stdin\n", env: map[string]string{"TERMAG_PROJECT_ID": "p1", "TERMAG_WORKSTREAM": "feat", "CLAUDE_CODE_SESSION_ID": "abcdefgh-1234"},
			out:      "Sent message " + id + " to devbox/app: it started a turn.\nA reply comes back as a message to ws:feat with --re " + id + ".\n",
			requests: []string{`POST /send {"id":"` + id + `","target":"devbox/app","text":"from stdin\n","sender":{"projectId":"p1","workstream":"feat"}}`}},
		{argv: []string{"send", "flaky", "hi", "--no-reply"}, out: "Sent message " + id + " to flaky: it started a turn.\n",
			err:      "termag: The orchestrator is restarting; sending again (message " + id + ")…\n",
			requests: []string{`POST /send {"id":"` + id + `","target":"flaky","text":"hi","reply":false}`, `POST /send {"id":"` + id + `","target":"flaky","text":"hi","reply":false}`}},
		{argv: []string{"send", "offline", "hi"}, code: 1, err: "termag: The box's agent is offline (offline)\n",
			requests: []string{`POST /send {"id":"` + id + `","target":"offline","text":"hi"}`}},
		{argv: []string{"send", "--find", "στόχος", "hi", "--no-reply"}, out: "Sent message " + id + " to ws:eee: it started a turn.\n",
			requests: []string{"GET /send/targets", `POST /send {"id":"` + id + `","target":"ws:eee","text":"hi","reply":false}`}},
		{argv: []string{"send", "devbox/parked", "hi"}, code: 1, err: "termag: devbox is parked (box_parked)\n",
			requests: []string{`POST /send {"id":"` + id + `","target":"devbox/parked","text":"hi"}`}},
		{argv: []string{"send", "devbox/parked", "hi", "--json"}, code: 1, err: `{"error":{"code":"conflict","message":"devbox is parked (box_parked)","refusal":"box_parked"}}` + "\n",
			requests: []string{`POST /send {"id":"` + id + `","target":"devbox/parked","text":"hi"}`}},
		{argv: []string{"send", "--address"}, env: map[string]string{"TERMAG_PROJECT_ID": "p 1", "TERMAG_WORKSTREAM": "main"},
			out: "ws:me  devbox/app@main  \"My session\"\n", requests: []string{"GET /send/address?projectId=p%201&workstream=main"}},
		{argv: []string{"send", "--find", "DEVBOX/app", "hi"}, code: 3,
			err:      "  ws:aaa  devbox/app@main  \"Fix the login page\"\n  ws:bbb  devbox/app@feat  \"Login refactor\"\ntermag: 2 chat sessions of yours match \"DEVBOX/app\" (ws:aaa, ws:bbb); send to one by its address\n",
			requests: []string{"GET /send/targets"}},
		{argv: []string{"handoff", "devbox/app@feat", "--yes", "--agent", "codex"},
			out:      "Handing off devbox/app@feat (restart on codex, handoff h_p1): when its turn ends the agent writes a handoff, then the pane is reset and the next agent starts on it.\n",
			requests: []string{`POST /projects/p1/handoff {"mode":"restart","workstream":"feat","surface":"cli","provider":"codex"}`}},
		{argv: []string{"handoff", "devbox/slow", "--yes", "--wait"},
			out:      "Handing off devbox/slow (clear, handoff h_p4): when its turn ends the agent writes a handoff, then the pane is reset and the next agent starts on it.\n",
			err:      "waiting for the agent to finish its turn\nthe agent is writing its handoff\ndone: the next agent is starting on the handoff\n",
			requests: []string{`POST /projects/p4/handoff {"mode":"clear","workstream":"main","surface":"cli"}`, "GET /handoffs/h_p4", "GET /handoffs/h_p4"}},
		{argv: []string{"handoff", "devbox/busy", "--yes", "--wait"}, code: 1,
			err:      "A handoff of devbox/busy is already under way (h9); following it.\nfailed: the agent never finished its turn\ntermag: Handoff h9 failed: the agent never finished its turn\n",
			requests: []string{`POST /projects/p2/handoff {"mode":"clear","workstream":"main","surface":"cli"}`, "GET /handoffs/h9"}},
		{argv: []string{"handoff", "devbox/app"}, code: 2, err: "termag: Hand off the agent in devbox/app (clear): pass --yes to confirm when no terminal is attached\n"},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := newFakeSkills()
			f.sendFail = 1
			c, got := skillsCtx(t, f)
			for k, v := range tc.env {
				c.Env[k] = v
			}
			c.Stdin = strings.NewReader(tc.stdin)
			if code := Run(tc.argv, c); code != tc.code {
				_, e := got()
				t.Errorf("exit %d, want %d (stderr %q)", code, tc.code, e)
			}
			out, errOut := got()
			if out != tc.out {
				t.Errorf("stdout %q\n  want %q", out, tc.out)
			}
			if errOut != tc.err {
				t.Errorf("stderr %q\n  want %q", errOut, tc.err)
			}
			if strings.Join(f.requests, "\n") != strings.Join(tc.requests, "\n") {
				t.Errorf("requests %q\n    want %q", f.requests, tc.requests)
			}
		})
	}
}

const modelsFooter = "Pass the --model value with the agent shown (project create --agent <agent> --model <value>); termag ask takes the Claude tiers, Fireworks and Codex's GPT models (codex:<id>, or codex for its default); termag models <box> lists what an ask there may use. Without --model, the default."

// At a terminal, handoff asks first; a no is "Cancelled" and sends nothing.
func TestHandoffAsksAtATerminal(t *testing.T) {
	for _, answer := range []bool{true, false} {
		f := newFakeSkills()
		c, got := skillsCtx(t, f)
		c.Interactive = true
		var asked string
		c.Confirm = func(q string) bool { asked = q; return answer }
		code := Run([]string{"handoff", "devbox/app", "--agent", "codex"}, c)
		_, errOut := got()
		if asked != "Hand off the agent in devbox/app (restart on codex)? [y/N] " {
			t.Errorf("asked %q", asked)
		}
		if answer && (code != 0 || len(f.requests) != 1) || !answer && (code != 1 || errOut != "termag: Cancelled\n" || len(f.requests) != 0) {
			t.Errorf("answer %v: exit %d stderr %q requests %q", answer, code, errOut, f.requests)
		}
	}
}

// contextLabel and effortsLabel are models.ts's, Math.round's halves included.
func TestModelsLabels(t *testing.T) {
	n := func(f float64) *float64 { return &f }
	for in, want := range map[float64]string{1048576: "1M", 2000000: "1.9M", 200000: "195K", 262144: "256K", 1536: "2K", 512: "1K", 1_000_000: "1M"} {
		if got := contextLabel(n(in)); got != want {
			t.Errorf("contextLabel(%v) = %q, want %q", in, got, want)
		}
	}
	if contextLabel(nil) != "" || contextLabel(n(0)) != "" {
		t.Error("an unknown context is empty")
	}
	all := []string{"low", "medium", "high", "xhigh", "max"}
	none := []string{}
	some := []string{"low", "high"}
	if effortsLabel(nil) != "" || effortsLabel(&none) != "-" || effortsLabel(&all) != "low…max" || effortsLabel(&some) != "low,high" {
		t.Error("effortsLabel")
	}
}
