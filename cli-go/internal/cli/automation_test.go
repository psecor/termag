package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeAutomations is an orchestrator for the automation commands: two boxes, a current
// automation with everything set, a paused one on two triggers, and one shared from someone
// else's box in an old orchestrator's shape (no triggers, alerts, model or runs).
type fakeAutomations struct {
	mu    sync.Mutex
	autos []map[string]any
	all   []string // every request but /usage, in order
}

func autoRun(id, state string, extra map[string]any) map[string]any {
	r := map[string]any{"id": id, "trigger": "schedule", "scheduledFor": "2026-11-22T07:00:00.000Z", "state": state, "reason": nil, "reasonLabel": nil,
		"workstream": nil, "summary": nil, "branch": nil, "prUrl": nil, "changesLabel": nil, "startedAt": nil, "finishedAt": nil, "durationSec": nil}
	for k, v := range extra {
		r[k] = v
	}
	return r
}

// now is the fixture's clock: the alert errors happened three days before it, so their age reads
// "3d ago" however long a CLI takes to start (a fixed date rounds differently across noon UTC).
func newFakeAutomations(now time.Time) *fakeAutomations {
	alertAt := isoString(now.Add(-72 * time.Hour))
	full := map[string]any{
		"id": "a1", "projectId": "p1", "projectName": "babysit", "instanceId": "b1", "repoUrl": "https://github.com/acme/web",
		"schedule": "*/15 * * * *", "timezone": "UTC",
		"triggers":      []any{map[string]any{"id": "t1", "kind": "schedule", "spec": "*/15 * * * *", "words": "every 15 minutes"}},
		"triggersLabel": "every 15 minutes",
		"prompt":        "Watch   the build\n\tand say  when it breaks",
		"tier":          "read", "enabled": true, "prOnChange": true, "wakeBox": true, "maxRunMinutes": 30, "pausedReason": nil,
		"boxStartFailures": map[string]any{"count": 6, "since": "2026-10-30T00:00:00.000Z", "lastError": "Insufficient capacity."},
		"nextRunAt":        "2026-11-24T07:00:00.000Z", "next": []any{"2026-11-24T07:00:00.000Z", "2026-11-24T07:15:00.000Z"},
		"lastRun": autoRun("r3", "failed", map[string]any{"reasonLabel": "timed out"}),
		"owner":   true, "alertPrefix": "BLOCKER:", "alertRegex": "fail", "alertTarget": "dm", "healthAlerts": true,
		"webhook":         map[string]any{"host": "hooks.example.com"},
		"lastAlertErrors": map[string]any{"slack": map[string]any{"error": "not_in_channel", "at": alertAt}, "webhook": nil},
		"spaceName":       "notes", "spaceFolder": ".termag/automations/a1",
		"chatProvider": "claude", "backend": nil, "model": "opus", "effort": "high",
		"runs": []any{
			autoRun("r3", "failed", map[string]any{"reasonLabel": "timed out", "durationSec": 3725, "summary": "It   broke\nagain, in the very same place as yesterday, and the day before that, too"}),
			autoRun("r2", "done", map[string]any{"durationSec": 45, "prUrl": "https://github.com/acme/web/pull/7"}),
			autoRun("r1", "done", map[string]any{"durationSec": 60, "changesLabel": "no changes", "trigger": "manual"}),
		},
	}
	paused := map[string]any{
		"id": "a2", "projectId": "p2", "projectName": "nightly", "instanceId": "b1", "repoUrl": nil,
		"schedule": nil, "timezone": nil,
		"triggers":      []any{map[string]any{"id": "t2", "kind": "pr", "spec": "opened", "words": "on a PR opened"}, map[string]any{"id": "t3", "kind": "schedule", "spec": "0 7 * * *", "words": "at 07:00"}},
		"triggersLabel": "",
		"prompt":        "Nightly", "tier": "full", "enabled": false, "prOnChange": false, "wakeBox": false, "maxRunMinutes": 60,
		"pausedReason": "too_many_failures", "boxStartFailures": nil, "nextRunAt": nil, "next": []any{}, "lastRun": nil, "owner": true,
		"alertPrefix": nil, "alertRegex": nil, "alertTarget": "C0123ABCD45", "healthAlerts": false, "webhook": nil,
		"lastAlertError": map[string]any{"error": "channel_not_found", "at": alertAt},
		"spaceName":      nil, "spaceFolder": nil, "backend": "fireworks", "model": "accounts/fireworks/models/kimi-k3", "effort": nil, "runs": []any{},
	}
	shared := map[string]any{
		"id": "a3", "projectId": "p3", "projectName": "theirs", "instanceId": "b9", "repoUrl": nil,
		"schedule": "0 9 * * 1", "timezone": "Europe/Berlin", "prompt": "Weekly", "tier": "full", "enabled": true,
		"prOnChange": false, "wakeBox": false, "maxRunMinutes": 60, "pausedReason": nil, "nextRunAt": nil, "next": []any{"2026-11-30T08:00:00.000Z"},
		"lastRun": autoRun("r7", "done", nil), "owner": false,
	}
	hooked := map[string]any{
		"id": "a4", "projectId": "p4", "projectName": "hooked", "instanceId": "b1", "repoUrl": nil,
		"schedule": nil, "timezone": nil,
		"triggers": []any{
			map[string]any{"id": "h1", "kind": "webhook", "spec": "webhook", "words": "incoming webhook", "url": "https://termag.example/termag/api/hooks/h1/whin_\u2026", "revokedAt": nil, "lastEventAt": "2026-11-22T07:00:00.000Z"},
			map[string]any{"id": "h2", "kind": "webhook", "spec": "webhook", "words": "incoming webhook", "url": nil, "revokedAt": "2026-11-22T08:00:00.000Z", "lastEventAt": nil},
		},
		"triggersLabel": "incoming webhook · incoming webhook",
		"prompt":        "React to calls", "tier": "full", "enabled": true, "prOnChange": false, "wakeBox": false, "maxRunMinutes": 60,
		"pausedReason": nil, "boxStartFailures": nil, "nextRunAt": nil, "next": []any{}, "lastRun": nil, "owner": true,
		"spaceName": nil, "spaceFolder": nil, "backend": nil, "model": nil, "effort": nil, "runs": []any{},
	}
	return &fakeAutomations{autos: []map[string]any{full, paused, shared, hooked}}
}

func (f *fakeAutomations) find(id string) map[string]any {
	for _, a := range f.autos {
		if a["id"] == id || a["projectId"] == id {
			return a
		}
	}
	return nil
}

// requests is f.all with each run of adjacent GETs sorted: Node sends some with Promise.all.
func (f *fakeAutomations) requests() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := append([]string(nil), f.all...)
	for i := 0; i < len(out); {
		j := i
		for j < len(out) && strings.HasPrefix(out[j], "GET ") {
			j++
		}
		if j > i {
			sort.Strings(out[i:j])
			i = j
		} else {
			i++
		}
	}
	return strings.Join(out, "\n")
}

func (f *fakeAutomations) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	path := strings.TrimPrefix(r.URL.Path, "/termag/api/cli/v1")
	raw, _ := io.ReadAll(r.Body)
	reply := func(status int, v any) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}
	refuse := func(status int, code, msg string) { reply(status, map[string]any{"error": msg, "code": code}) }
	if path == "/usage" {
		w.WriteHeader(204)
		return
	}
	f.all = append(f.all, strings.TrimSpace(r.Method+" "+path+" "+string(raw)))
	var in map[string]any
	_ = json.Unmarshal(raw, &in)
	model := func(a map[string]any) {
		m, ok := in["modelArg"].(string)
		if !ok {
			return
		}
		switch {
		case m == "default":
			a["backend"], a["model"] = nil, nil
		case strings.HasPrefix(m, "fireworks"):
			a["backend"], a["model"] = "fireworks", "accounts/fireworks/models/kimi-k3"
		case strings.HasPrefix(m, "vercel:"):
			a["backend"], a["model"] = "vercel", strings.TrimPrefix(m, "vercel:")
		default:
			a["backend"], a["model"] = nil, m
		}
	}
	switch {
	case r.Method == "GET" && path == "/boxes":
		reply(200, map[string]any{"boxes": []any{map[string]any{"id": "b1", "name": "devbox", "state": "running"}, map[string]any{"id": "b2", "name": "other", "state": "stopped"}}})
	case r.Method == "GET" && path == "/automations":
		var list []any
		for _, a := range f.autos {
			c := map[string]any{}
			for k, v := range a {
				if k != "runs" {
					c[k] = v
				}
			}
			list = append(list, c)
		}
		reply(200, list)
	case r.Method == "POST" && path == "/automations/preview":
		res := map[string]any{"normalised": in["schedule"], "timezone": in["timezone"], "next": []any{"2026-11-24T07:00:00.000Z", "2026-11-24T07:15:00.000Z"}, "minGapMinutes": 15, "tooFrequent": nil}
		switch in["schedule"] {
		case "*/5 * * * *":
			res["minGapMinutes"], res["tooFrequent"] = 5, 15
		case "0 7 * * *":
			res["minGapMinutes"], res["next"] = nil, []any{}
		}
		reply(200, res)
	case r.Method == "POST" && path == "/automations":
		name, _ := in["name"].(string)
		if in["spaceName"] == "locked" {
			refuse(400, "space_forbidden", "Not an editor")
			return
		}
		if in["spaceName"] == "frozen" {
			refuse(400, "space_read_only", "Read-only")
			return
		}
		if name == "taken" {
			refuse(409, "conflict", "A project named \"taken\" already exists on devbox.")
			return
		}
		a := map[string]any{"id": "a9", "projectId": "p9", "projectName": name, "instanceId": in["instanceId"], "repoUrl": nil,
			"schedule": in["schedule"], "timezone": in["timezone"], "triggers": []any{map[string]any{"id": "t9", "kind": "schedule", "spec": in["schedule"], "words": "w"}},
			"triggersLabel": "w", "prompt": in["prompt"], "tier": "full", "enabled": in["enabled"] != false, "prOnChange": true, "wakeBox": false,
			"maxRunMinutes": 60, "pausedReason": nil, "next": []any{"2026-11-24T07:00:00.000Z"}, "lastRun": nil, "owner": true,
			"alertTarget": "dm", "healthAlerts": true, "webhook": nil, "spaceName": nil, "spaceFolder": nil, "backend": nil, "model": nil, "effort": nil}
		for _, k := range []string{"tier", "maxRunMinutes", "prOnChange", "wakeBox", "alertPrefix", "alertRegex", "alertTarget", "healthAlerts"} {
			if v, ok := in[k]; ok {
				a[k] = v
			}
		}
		var minted []any
		if specs, ok := in["triggers"].([]any); ok {
			// A trigger list: the schedule[...] entry is the schedule, each webhook entry mints a URL.
			a["schedule"], a["timezone"], a["next"] = nil, nil, []any{}
			var words []string
			var hooks []any
			for _, sp := range specs {
				spec := fmt.Sprint(sp)
				if strings.HasPrefix(spec, "schedule[") {
					end := strings.Index(spec, "]")
					a["schedule"], a["timezone"], a["next"] = spec[len("schedule["):end], strings.TrimPrefix(spec[end+1:], " tz="), []any{"2026-11-24T07:00:00.000Z"}
					words = append(words, fmt.Sprintf("%s (%s)", a["schedule"], a["timezone"]))
				} else if strings.HasPrefix(spec, "webhook") {
					id := fmt.Sprintf("%s-hook%d", name, len(hooks)+1)
					hooks = append(hooks, map[string]any{"id": id, "kind": "webhook", "spec": spec, "words": "incoming webhook", "url": "https://termag.example/termag/api/hooks/" + id + "/whin_…", "revokedAt": nil, "lastEventAt": nil})
					minted = append(minted, map[string]any{"triggerId": id, "url": "https://termag.example/termag/api/hooks/" + id + "/whin_secret" + fmt.Sprint(len(hooks))})
					words = append(words, "incoming webhook")
				}
			}
			a["triggers"], a["triggersLabel"] = hooks, strings.Join(words, " · ")
		}
		if s, ok := in["spaceName"].(string); ok {
			a["spaceName"], a["spaceFolder"] = s, ".termag/automations/a9"
		}
		model(a)
		if e, ok := in["effort"].(string); ok && e != "default" {
			a["effort"] = e
		}
		res := map[string]any{"project": map[string]any{"id": "p9", "name": name}, "automation": a, "next": a["next"]}
		if len(minted) > 0 {
			res["incomingWebhooks"] = minted
			if in["wakeBox"] != true {
				res["warning"] = "Wake box is off: a call that arrives while the box is asleep waits."
			}
		}
		if wh, ok := in["webhook"].(map[string]any); ok {
			a["webhook"] = map[string]any{"host": strings.TrimPrefix(fmt.Sprint(wh["url"]), "https://")}
			res["webhookSecret"] = "whsec_123"
		}
		switch name {
		case "old":
			for _, k := range []string{"backend", "model", "effort", "triggers", "triggersLabel", "alertTarget", "healthAlerts", "webhook", "spaceName", "spaceFolder"} {
				delete(a, k)
			}
		case "noeffort":
			a["effort"] = nil
			res["effortIgnored"] = "choosing the effort is not on for you yet"
		}
		reply(201, res)
	case strings.HasPrefix(path, "/projects/") && strings.HasSuffix(path, "/rename"):
		a := f.find(strings.TrimSuffix(strings.TrimPrefix(path, "/projects/"), "/rename"))
		if a == nil {
			refuse(404, "not_found", "No such project")
			return
		}
		if in["name"] == "bad name" {
			refuse(400, "failed", "That is not a valid name")
			return
		}
		a["projectName"] = in["name"]
		reply(200, map[string]any{"project": map[string]any{"id": a["projectId"], "name": in["name"]}})
	case strings.HasPrefix(path, "/automations/"):
		rest := strings.Split(strings.TrimPrefix(path, "/automations/"), "/")
		// "full" and "hot", as an automation or a run, are a 413 quota_exceeded (exit 7) and a
		// 429 rate_limited with a Retry-After (exit 8).
		if rest[0] == "full" || (len(rest) == 4 && rest[2] == "full") {
			refuse(413, "quota_exceeded", "This account is over its automation quota")
			return
		}
		if rest[0] == "hot" || (len(rest) == 4 && rest[2] == "hot") {
			w.Header().Set("Retry-After", "30")
			refuse(429, "rate_limited", "Too many requests; slow down")
			return
		}
		a := f.find(rest[0])
		if a == nil {
			refuse(404, "not_found", "No such automation")
			return
		}
		switch {
		case r.Method == "GET" && len(rest) == 1:
			reply(200, a)
		case r.Method == "PATCH" && len(rest) == 1:
			if in["spaceName"] == "nope" {
				refuse(404, "space_not_found", "No such space")
				return
			}
			if in["spaceName"] == nil && a["owner"] == false {
				if _, ok := in["spaceName"]; ok {
					refuse(403, "shared_outside_space", "Only its owner can detach it.")
					return
				}
			}
			for k, v := range in {
				switch k {
				case "modelArg":
				case "webhook":
					if v == nil {
						a["webhook"] = nil
					} else {
						a["webhook"] = map[string]any{"host": "new.example.com"}
					}
				case "spaceName":
					a["spaceName"] = v
					if v == nil {
						a["spaceFolder"] = nil
					} else {
						a["spaceFolder"] = ".termag/automations/" + fmt.Sprint(a["id"])
					}
				default:
					a[k] = v
				}
			}
			model(a)
			// Any change clears a pause; pause and resume send enabled itself.
			if _, ok := in["enabled"]; !ok {
				a["enabled"] = true
			}
			a["pausedReason"] = nil
			out := map[string]any{}
			for k, v := range a {
				out[k] = v
			}
			if _, ok := in["webhook"].(map[string]any); ok {
				out["webhookSecret"] = "whsec_456"
			}
			if in["effort"] == "max" {
				out["effortIgnored"] = "choosing the effort is not on for you yet"
				a["effort"] = nil
				out["effort"] = nil
			}
			reply(200, out)
		case r.Method == "POST" && len(rest) == 2 && rest[1] == "run":
			switch a["id"] {
			case "a1":
				reply(200, map[string]any{"run": autoRun("r9", "running", map[string]any{"workstream": "auto-r9"}), "decision": map[string]any{"kind": "started"}})
			case "a2":
				reply(200, map[string]any{"run": autoRun("r10", "pending", nil), "decision": map[string]any{"kind": "pending", "wake": true}})
			default:
				reply(200, map[string]any{"run": nil, "decision": map[string]any{"kind": "pending"}})
			}
		case r.Method == "POST" && len(rest) == 4 && rest[1] == "runs" && rest[3] == "stop":
			switch rest[2] {
			case "r9", "r10":
				reply(200, map[string]any{"ok": true})
			case "r2":
				refuse(409, "conflict", "Run r2 is not live")
			default:
				refuse(404, "not_found", "No such run")
			}
		case r.Method == "DELETE" && len(rest) == 1:
			if a["owner"] == false {
				refuse(403, "forbidden", "Only its owner deletes an automation")
				return
			}
			reply(200, map[string]any{"ok": true})
		default:
			refuse(404, "not_found", "No such CLI endpoint")
		}
	default:
		refuse(404, "not_found", "No such CLI endpoint")
	}
}

var autoPortRE = regexp.MustCompile(`127\.0\.0\.1:[0-9]+`)

var automationLines = [][]string{
	// list
	{"automation", "list"},
	{"automation", "ls", "--json"},
	{"automation", "list", "devbox"},
	{"automation", "list", "b1/nightly"},
	{"automation", "list", "devbox/nope"},
	{"automation", "list", "other"},
	{"automation", "list", "ghost"},
	{"automation", "list", "ghost", "--json"},
	{"automation", "list", "/x"},
	// show
	{"automation", "show"},
	{"automation", "show", "devbox/babysit"},
	{"automation", "show", "a1", "--json"},
	{"automation", "show", "a1", "--runs", "1"},
	{"automation", "show", "a1", "--runs", "0x2", "--json"},
	{"automation", "show", "a1", "--runs", "0"},
	{"automation", "show", "a1", "--runs", "1.5"},
	{"automation", "show", "a1", "--runs", "-1"},
	{"automation", "show", "a1", "--runs", "0o9"},
	{"automation", "show", "p2"},
	{"automation", "show", "a3"},
	{"automation", "show", "a3", "--json"},
	{"automation", "show", "a4"},
	{"automation", "show", "a4", "--json"},
	{"automation", "show", "nope"},
	{"automation", "show", "devbox/nope"},
	{"automation", "show", "ghost/x"},
	{"automation", "show", "a/b/c"},
	// run
	{"automation", "run"},
	{"automation", "run", "devbox/babysit"},
	{"automation", "run", "devbox/nightly"},
	{"automation", "run", "a3"},
	{"automation", "run", "a3", "--json"},
	{"automation", "run", "zzz"},
	// pause and resume
	{"automation", "pause"},
	{"automation", "pause", "devbox/babysit"},
	{"automation", "pause", "a1", "--json"},
	{"automation", "pause", "a3"},
	{"automation", "pause", "nope"},
	{"automation", "pause", "ghost/x"},
	{"automation", "pause", "devbox/nope", "--json"},
	{"automation", "pause", "full"},
	{"automation", "pause", "full", "--json"},
	{"automation", "pause", "hot"},
	{"automation", "pause", "hot", "--json"},
	{"automation", "pause", "a1", "extra"},
	{"automation", "resume"},
	{"automation", "resume", "a2"},
	{"automation", "resume", "devbox/nightly", "--json"},
	{"automation", "resume", "a1"},
	{"automation", "resume", "a3"},
	{"automation", "resume", "nope", "--json"},
	{"automation", "resume", "hot"},
	// stop
	{"automation", "stop"},
	{"automation", "stop", "a1"},
	{"automation", "stop", "a1", "r9"},
	{"automation", "stop", "devbox/babysit", "r9", "--json"},
	{"automation", "stop", "devbox/nightly", "r10"},
	{"automation", "stop", "a1", "r2"},
	{"automation", "stop", "a1", "r2", "--json"},
	{"automation", "stop", "a1", "gone"},
	{"automation", "stop", "nope", "r9"},
	{"automation", "stop", "a1", "full"},
	{"automation", "stop", "a1", "hot", "--json"},
	{"automation", "stop", "a1", "r9", "r10"},
	// rm (and its alias): no terminal, so --yes or a usage error
	{"automation", "rm"},
	{"automation", "rm", "a1"},
	{"automation", "rm", "devbox/babysit", "--json"},
	{"automation", "rm", "a1", "--yes"},
	{"automation", "rm", "devbox/babysit", "--yes", "--json"},
	{"automation", "delete", "a2", "--yes"},
	{"automation", "rm", "a3", "--yes"},
	{"automation", "rm", "a3", "--yes", "--json"},
	{"automation", "rm", "nope", "--yes"},
	{"automation", "rm", "ghost/x", "--yes"},
	{"automation", "rm", "full", "--yes"},
	{"automation", "rm", "hot", "--yes", "--json"},
	// create: usage errors in Node's order
	{"automation", "create"},
	{"automation", "create", "devbox"},
	{"automation", "create", "devbox/x", "do it"},
	{"automation", "create", "devbox/x", "--incoming-webhook", "do it"},
	{"automation", "create", "devbox/x", "--incoming-webhook", "--settle", "2m", "--wake-box", "do it"},
	{"automation", "create", "devbox/x", "--incoming-webhook", "--every", "1h", "--tz", "UTC", "do it", "--json"},
	{"automation", "create", "devbox/x", "--incoming-webhook", "--every", "1h", "--tz", "UTC", "do it"},
	{"automation", "create", "devbox/x", "--every", "1h", "--settle", "2m", "do it"},
	{"automation", "create", "devbox/x", "--incoming-webhook", "--preview"},
	{"automation", "create", "devbox/x", "--every", "7m", "do it"},
	{"automation", "create", "devbox/x", "--every", "5h", "do it"},
	{"automation", "create", "devbox/x", "--every", "2d", "do it"},
	{"automation", "create", "devbox/x", "--every", "ten", "do it"},
	{"automation", "create", "devbox/x", "--every", "15m", "--at", "07:00", "do it"},
	{"automation", "create", "devbox/x", "--every", "15m", "--weekdays", "--at", "07:00", "do it"},
	{"automation", "create", "devbox/x", "--weekdays", "do it"},
	{"automation", "create", "devbox/x", "--at", "25:00", "do it"},
	{"automation", "create", "devbox/x", "--at", "7:5", "do it"},
	{"automation", "create", "devbox/x", "--cron", " ", "do it"},
	{"automation", "create", "devbox/x", "--cron", "0 7 * * *", "--every", "1h", "do it"},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC"},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "   "},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "-"},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "--tier", "write", "do it"},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "--max-minutes", "1.5", "do it"},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "--max-minutes", "0", "do it"},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "--model", "gpt", "do it"},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "--model", "fireworks:", "do it"},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "--effort", "ultra", "do it"},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "--alert-to", "#general", "do it"},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "--webhook", "http://x", "do it"},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "--space", "No_Good", "do it"},
	{"automation", "create", "ghost/x", "--every", "15m", "--tz", "UTC", "do it"},
	// create: --preview
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "--preview"},
	{"automation", "create", "devbox/x", "--every", "15m", "--preview"},
	{"automation", "create", "devbox/x", "--every", "5m", "--tz", "UTC", "--preview"},
	{"automation", "create", "devbox/x", "--every", "5m", "--tz", "UTC", "--preview", "--json"},
	{"automation", "create", "devbox/x", "--at", "07:00", "--tz", "Europe/Berlin", "--preview"},
	// create
	{"automation", "create", "devbox/x", "--every", "15m", "do it"},
	{"automation", "create", "devbox/x", "--every", "1h", "--tz", "America/New_York", "--json", "do it"},
	{"automation", "create", "b1/x", "--every", "15 MIN", "--tz", "UTC", "--tier", "read", "--no-pr", "--max-minutes", "0x1e", "--wake-box", "do it"},
	{"automation", "create", "devbox/x", "--every", "6h", "--tz", "UTC", "--model", " OPUS ", "--effort", "HIGH", "do it"},
	{"automation", "create", "devbox/x", "--every", "1d", "--at", "07:30", "--tz", "UTC", "--model", "Fireworks:kimi-k3", "do it"},
	{"automation", "create", "devbox/x", "--every", "1w", "--tz", "UTC", "--model", "HAIKU", "do it"},
	{"automation", "create", "devbox/x", "--at", "7:05", "--weekdays", "--tz", "UTC", "--paused", "--from", "devbox/webapp-fix", "do it"},
	{"automation", "create", "devbox/x", "--cron", " 0 7 * * 1-5 ", "--tz", "UTC", "--space", "notes", "do it"},
	{"automation", "create", "devbox/x", "--every", "30m", "--tz", "UTC", "--alert-prefix", "BLOCKER:", "--alert-regex", "/fail/i", "--alert-to", "project", "--no-health-alerts", "--webhook", "HTTPS://hooks.example.com/x", "do it"},
	{"automation", "create", "devbox/x", "--every", "30m", "--tz", "UTC", "--webhook", "https://hooks.example.com/x", "--json", "do it"},
	{"automation", "create", "devbox/old", "--every", "15m", "--tz", "UTC", "--model", "sonnet", "--effort", "max", "do it"},
	{"automation", "create", "devbox/old", "--every", "15m", "--tz", "UTC", "--model", "haiku", "--json", "do it"},
	{"automation", "create", "devbox/noeffort", "--every", "15m", "--tz", "UTC", "--effort", "low", "do it"},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "--space", "locked", "do it"},
	{"automation", "create", "devbox/x", "--every", "15m", "--tz", "UTC", "--space", "frozen", "--json", "do it"},
	{"automation", "create", "devbox/taken", "--every", "15m", "--tz", "UTC", "do it"},
	{"automation", "new", "devbox/x", "--every", "60m", "--tz", "UTC", "do it"},
	// edit
	{"automation", "edit", "a1"},
	{"automation", "edit"},
	{"automation", "edit", "a1", "--pr", "--no-pr"},
	{"automation", "edit", "a1", "--no-alert", "--alert-prefix", "X"},
	{"automation", "edit", "a1", "--health-alerts", "--no-health-alerts"},
	{"automation", "edit", "a1", "--webhook", "https://x", "--no-webhook"},
	{"automation", "edit", "a1", "--space", "notes", "--no-space"},
	{"automation", "edit", "a1", "--wake-box", "--no-wake-box"},
	{"automation", "edit", "a1", "--prompt", " "},
	{"automation", "edit", "a1", "--every", "1h"},
	{"automation", "edit", "devbox/babysit", "--every", "1h", "--tz", "Europe/Berlin", "--json"},
	{"automation", "edit", "a1", "--model", "default", "--effort", "default"},
	{"automation", "edit", "a2", "--model", "fireworks", "--effort", "LOW"},
	{"automation", "edit", "a1", "--effort", "max"},
	{"automation", "edit", "a1", "--model", "fireworks:kimi-k3", "--json"},
	{"automation", "edit", "a1", "--no-alert", "--health-alerts", "--alert-to", "G0123ABCD45"},
	{"automation", "edit", "a1", "--webhook", "https://new.example.com/h"},
	{"automation", "edit", "a1", "--no-webhook", "--no-wake-box", "--pr"},
	{"automation", "edit", "a1", "--space", "other-notes"},
	{"automation", "edit", "a1", "--no-space"},
	{"automation", "edit", "a1", "--space", "notes"},
	{"automation", "edit", "a2", "--space", "notes"},
	{"automation", "edit", "a2", "--no-space"},
	{"automation", "edit", "a1", "--space", "nope"},
	{"automation", "edit", "a3", "--no-space"},
	{"automation", "edit", "a1", "--name", "sitter"},
	{"automation", "edit", "devbox/babysit", "--name", "sitter", "--webhook", "https://new.example.com/h", "--effort", "max", "--json"},
	{"automation", "edit", "devbox/babysit", "--name", "bad name"},
	{"automation", "edit", "nope", "--tier", "full"},
	{"automation", "edit", "ghost/x", "--tier", "full"},
}

// Node and Go print the same, byte for byte, exit the same and send the same requests, for each line.
func TestAutomationMatchesNode(t *testing.T) {
	for _, argv := range automationLines {
		t.Run(strings.Join(argv[1:], " "), func(t *testing.T) {
			t.Parallel()
			var mu sync.Mutex
			var fakes []*fakeAutomations
			// One fixture clock for both CLIs, taken when the first server starts (as releases_test
			// does): the alert ages are then the same for each, whatever the wall clock does between.
			var now time.Time
			var clockOnce sync.Once
			node, goOut := parityRun(t, func() http.Handler {
				clockOnce.Do(func() { now = time.Now() })
				f := newFakeAutomations(now)
				mu.Lock()
				fakes = append(fakes, f)
				mu.Unlock()
				return f
			}, argv...)
			// Each CLI has its own orchestrator, so show's Web line names another port.
			node, goOut = autoPortRE.ReplaceAllString(node, "127.0.0.1:PORT"), autoPortRE.ReplaceAllString(goOut, "127.0.0.1:PORT")
			if os.Getenv("PARITY_DEBUG") != "" {
				t.Logf("Node:\n%s\nrequests:\n%s", node, fakes[0].requests())
			}
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if strings.Join(argv[1:], " ") == "show devbox/babysit" {
				webRow := regexp.MustCompile(`(?m)^Web:\s+(.*)$`).FindStringSubmatch(goOut)
				want := "http://127.0.0.1:PORT/termag/labs/automations/p1"
				if len(webRow) != 2 || webRow[1] != want {
					t.Fatalf("expected Web URL %q for project p1:\n%s", want, goOut)
				}
				t.Log(webRow[0])
			}
			if len(fakes) == 2 && fakes[0].requests() != fakes[1].requests() {
				t.Errorf("requests:\nNode:\n%s\nGo:\n%s", fakes[0].requests(), fakes[1].requests())
			}
		})
	}
}

// The Go CLI's Web line, in-process so it holds without a built Node CLI: it names the Lab's
// detail page by project id, URL-encoded, not the old /automations/ path.
func TestAutomationShowWebURL(t *testing.T) {
	f := newFakeAutomations(time.Now())
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	c, out, errb := testCtx(t)
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	if code := Run([]string{"automation", "show", "devbox/babysit"}, c); code != 0 {
		t.Fatalf("exit %d, stderr %q", code, errb.String())
	}
	webRow := regexp.MustCompile(`(?m)^Web:\s+(.*)$`).FindStringSubmatch(out.String())
	want := srv.URL + "/termag/labs/automations/p1"
	if len(webRow) != 2 || webRow[1] != want {
		t.Errorf("Web row %q, want %q:\n%s", webRow, want, out.String())
	}
}

// Pinned in-process, so they hold without Node: the lines and the requests each sends.
func TestAutomationCommands(t *testing.T) {
	cases := []struct {
		argv     []string
		stdin    string
		code     int
		out, err string
		requests string
	}{
		{[]string{"list"}, "", 0,
			"AUTOMATION      ID  SCHEDULE              STATE                      NEXT                  LAST RUN                                  SPACE\n" +
				"devbox/babysit  a1  */15 * * * * UTC      enabled                    2026-11-24 07:00 UTC  failed: timed out 2026-11-22 07:00 UTC    notes:.termag/automations/a1/\n" +
				"devbox/nightly  a2  on a PR opened · at 07:00  paused: too many failures  -                     -                                         -\n" +
				"theirs (shared)  a3  0 9 * * 1 Europe/Berlin  enabled  2026-11-30 08:00 UTC  done 2026-11-22 07:00 UTC  -\n" +
				"devbox/hooked  a4  incoming webhook · incoming webhook  enabled  -  -  -\n", "", ""},
		{[]string{"create", "devbox/x", "--incoming-webhook", "--every", "1h", "--tz", "UTC", "--settle", "2m", "do it"}, "", 0,
			"Created automation devbox/x (a9): 0 * * * * (UTC) · incoming webhook, full tier.\nNext runs: 2026-11-24 07:00 UTC\n" +
				"Incoming webhook x-hook1: https://termag.example/termag/api/hooks/x-hook1/whin_secret1\n" +
				"The URL is the secret: anyone who has it can start runs. POST JSON or text to it; `termag automation incoming-url` shows it again.\n" +
				"Note: Wake box is off: a call that arrives while the box is asleep waits.\nRun it now with `termag automation run devbox/x`.\n", "",
			"GET /boxes\nPOST /automations {\"name\":\"x\",\"instanceId\":\"b1\",\"triggers\":[\"schedule[0 * * * *] tz=UTC\",\"webhook settle=2m\"],\"prompt\":\"do it\"}"},
		{[]string{"create", "devbox/x", "--every", "1h", "--settle", "2m", "do it"}, "", 2, "", "termag: --settle goes with --incoming-webhook\n", ""},
		{[]string{"run", "devbox/babysit"}, "", 0,
			"Started run r9 of devbox/babysit in auto-r9.\nFollow it with `termag automation show devbox/babysit`; stop it with `termag automation stop devbox/babysit r9`.\n", "",
			"GET /automations\nGET /boxes\nPOST /automations/a1/run"},
		{[]string{"run", "a3"}, "", 0,
			"Run  of a3 is waiting for its box.\nFollow it with `termag automation show a3`; stop it with `termag automation stop a3 <run>`.\n", "", "POST /automations/a3/run"},
		{[]string{"create", "devbox/x", "--every", "15m", "--tz", "UTC", "-"}, "Check\xffthe build\n", 0,
			"Created automation devbox/x (a9): */15 * * * * UTC, full tier.\nNext runs: 2026-11-24 07:00 UTC\nRun it now with `termag automation run devbox/x`.\n", "",
			"GET /boxes\nPOST /automations {\"name\":\"x\",\"instanceId\":\"b1\",\"schedule\":\"*/15 * * * *\",\"timezone\":\"UTC\",\"prompt\":\"Check�the build\\n\"}"},
		{[]string{"create", "devbox/x", "--every", "2h", "--tz", "UTC", "--max-minutes", "0o17", "--model", "Fireworks:kimi-k3", "--effort", "High", "--alert-prefix", "X", "--paused", "--space", "notes", "do it"}, "", 0,
			"Created automation devbox/x (a9): 0 */2 * * * UTC, full tier, paused.\nModel: kimi-k3 on Fireworks (fireworks:accounts/fireworks/models/kimi-k3)\nEffort: high\nIts files live in notes:.termag/automations/a9/\nRun it now with `termag automation run devbox/x`.\n", "",
			"GET /boxes\nPOST /automations {\"name\":\"x\",\"instanceId\":\"b1\",\"schedule\":\"0 */2 * * *\",\"timezone\":\"UTC\",\"prompt\":\"do it\",\"maxRunMinutes\":15,\"modelArg\":\"fireworks:kimi-k3\",\"effort\":\"high\",\"alertPrefix\":\"X\",\"spaceName\":\"notes\",\"enabled\":false}"},
		{[]string{"create", "devbox/x", "--every", "15m", "--tz", "UTC", "--model", "Vercel:meta/muse-ember", "do it"}, "", 0,
			"Created automation devbox/x (a9): */15 * * * * UTC, full tier.\nModel: meta/muse-ember on Vercel AI Gateway (vercel:meta/muse-ember)\nNext runs: 2026-11-24 07:00 UTC\nRun it now with `termag automation run devbox/x`.\n", "",
			"GET /boxes\nPOST /automations {\"name\":\"x\",\"instanceId\":\"b1\",\"schedule\":\"*/15 * * * *\",\"timezone\":\"UTC\",\"prompt\":\"do it\",\"modelArg\":\"vercel:meta/muse-ember\"}"},
		{[]string{"edit", "a1", "--model", "vercel:meta/muse-ember"}, "", 0,
			"Updated devbox/babysit: */15 * * * * UTC, enabled.\nModel: meta/muse-ember on Vercel AI Gateway (vercel:meta/muse-ember)\nNext runs: 2026-11-24 07:00 UTC, 2026-11-24 07:15 UTC\n", "",
			"PATCH /automations/a1 {\"modelArg\":\"vercel:meta/muse-ember\"}\nGET /boxes"},
		{[]string{"create", "devbox/old", "--at", "7:05", "--tz", "UTC", "--model", "opus", "--effort", "max", "do it"}, "", 0,
			"Created automation devbox/old (a9): 5 7 * * * UTC, full tier.\nNext runs: 2026-11-24 07:00 UTC\nRun it now with `termag automation run devbox/old`.\n",
			"termag: warning: the orchestrator ignored --model opus (it predates it); runs start on sonnet (the default)\ntermag: warning: --effort max was ignored: the orchestrator predates it; it runs at the default effort\n", ""},
		{[]string{"create", "devbox/x", "--every", "5m", "--tz", "UTC", "--preview"}, "", 2,
			"Schedule: */5 * * * * (UTC), at least 5 min apart\nNext runs: 2026-11-24 07:00 UTC, 2026-11-24 07:15 UTC\n",
			"termag: create would refuse this schedule: it runs every 5 minutes; the minimum is 15\n", "POST /automations/preview {\"schedule\":\"*/5 * * * *\",\"timezone\":\"UTC\"}"},
		{[]string{"create", "devbox/x", "--every", "7m", "x"}, "", 2, "", "termag: --every 7m does not divide an hour evenly; use --cron for that schedule\n", ""},
		{[]string{"create", "devbox/x", "--every", "15m", "--tz", "UTC", "--space", "locked", "x"}, "", 1, "",
			"termag: You can't write to space \"locked\": an automation needs editor or owner there. An owner can make you an editor with `termag space members locked add <your email> editor`.\n", ""},
		{[]string{"edit", "a1"}, "", 2, "", "termag: Nothing to change. Usage: " + specByName["automation edit"].Usage + "\n", ""},
		{[]string{"edit", "a1", "--prompt", "-"}, "new prompt", 0,
			"Updated devbox/babysit: */15 * * * * UTC, enabled.\nNext runs: 2026-11-24 07:00 UTC, 2026-11-24 07:15 UTC\n", "", "PATCH /automations/a1 {\"prompt\":\"new prompt\"}\nGET /boxes"},
		{[]string{"edit", "a1", "--space", "other-notes", "--effort", "max"}, "", 0,
			"Updated devbox/babysit: */15 * * * * UTC, enabled.\nNext runs: 2026-11-24 07:00 UTC, 2026-11-24 07:15 UTC\nIts files now live in other-notes:.termag/automations/a1/.\n" +
				"The files in notes:.termag/automations/a1/ stay there: the orchestrator does not copy them. To bring them along:\n" +
				"  termag space get -r notes:.termag/automations/a1/ <dir> && termag space put -r <dir> other-notes:.termag/automations/a1/\n",
			"termag: warning: --effort max was ignored: choosing the effort is not on for you yet\n",
			"GET /automations/a1\nPATCH /automations/a1 {\"effort\":\"max\",\"spaceName\":\"other-notes\"}\nGET /boxes"},
		{[]string{"edit", "devbox/babysit", "--name", "sitter", "--webhook", "https://new.example.com/h"}, "", 0,
			"Updated devbox/sitter (was devbox/babysit): */15 * * * * UTC, enabled.\nNext runs: 2026-11-24 07:00 UTC, 2026-11-24 07:15 UTC\n" +
				"Webhook: new.example.com. Its signing secret, shown only now:\n  whsec_456\nCheck X-Termag-Signature (t=<unix>,v1=<hex HMAC-SHA256 of \"<t>.<body>\">) with it.\n", "",
			"GET /automations\nGET /boxes\nPATCH /automations/a1 {\"webhook\":{\"url\":\"https://new.example.com/h\"}}\nPOST /projects/p1/rename {\"name\":\"sitter\"}\nGET /automations/a1\nGET /boxes"},
		{[]string{"edit", "a1", "--space", "nope"}, "", 3, "", "termag: No space \"nope\" that you are a member of. `termag space ls` lists yours.\n", ""},
		{[]string{"pause", "devbox/babysit"}, "", 0, "Paused devbox/babysit; `termag automation resume devbox/babysit` turns it back on.\n", "",
			"GET /automations\nGET /boxes\nPATCH /automations/a1 {\"enabled\":false}"},
		{[]string{"resume", "a1"}, "", 0, "Resumed a1. Next run 2026-11-24 07:00 UTC.\n", "", "PATCH /automations/a1 {\"enabled\":true}"},
		{[]string{"resume", "a2"}, "", 0, "Resumed a2.\n", "", "PATCH /automations/a2 {\"enabled\":true}"},
		{[]string{"pause", "hot"}, "", 8, "", "termag: Too many requests; slow down\n" +
			"termag: rate-limited; retry only with backoff (error: rate_limited, retry: backoff) — wait at least 30 s (the server's Retry-After), then retry with exponential backoff and jitter, never in a tight loop\n", ""},
		{[]string{"stop", "devbox/babysit", "r9"}, "", 0, "Stopped run r9 of devbox/babysit.\n", "", "GET /automations\nGET /boxes\nPOST /automations/a1/runs/r9/stop"},
		{[]string{"stop", "a1"}, "", 2, "", "termag: Missing the run (its id, from `termag automation show`). Usage: termag automation stop <automation> <run>\n", ""},
		{[]string{"stop", "a1", "r2"}, "", 1, "", "termag: Run r2 is not live\n", "POST /automations/a1/runs/r2/stop"},
		{[]string{"rm", "a1"}, "", 2, "", "termag: Delete automation a1 (its project is archived, and no more runs start): pass --yes to confirm when no terminal is attached\n", ""},
		{[]string{"rm", "devbox/babysit", "--yes"}, "", 0, "Deleted automation devbox/babysit.\n", "", "GET /automations\nGET /boxes\nDELETE /automations/a1"},
		{[]string{"rm", "full", "--yes", "--json"}, "", 7, "", "{\"error\":{\"code\":\"refused\",\"message\":\"This account is over its automation quota\",\"apiCode\":\"quota_exceeded\",\"retry\":\"never\"}}\n", ""},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.argv, " "), func(t *testing.T) {
			f := newFakeAutomations(time.Now())
			srv := httptest.NewServer(f)
			t.Cleanup(srv.Close)
			c, out, errb := testCtx(t)
			c.Env["TERMAG_URL"] = srv.URL + "/termag"
			c.Stdin = strings.NewReader(tc.stdin)
			writeLogin(t, c, srv.URL+"/termag", time.Hour)
			if code := Run(append([]string{"automation"}, tc.argv...), c); code != tc.code {
				t.Errorf("exit %d, want %d (stderr %q)", code, tc.code, errb.String())
			}
			if tc.argv[0] == "list" {
				// The table pads to the widest cell; compare cell by cell.
				want := strings.Fields(tc.out)
				if got := strings.Fields(out.String()); strings.Join(got, " ") != strings.Join(want, " ") {
					t.Errorf("stdout %q\n  want %q", out.String(), tc.out)
				}
			} else if out.String() != tc.out {
				t.Errorf("stdout %q\n  want %q", out.String(), tc.out)
			}
			if errb.String() != tc.err {
				t.Errorf("stderr %q\n  want %q", errb.String(), tc.err)
			}
			if tc.requests != "" && f.requests() != tc.requests {
				t.Errorf("requests %q\n    want %q", f.requests(), tc.requests)
			}
		})
	}
}

// localTimezone: TZ first (a bad one is UTC, as Intl's undefined is), then /etc/localtime; UTC's
// aliases are UTC.
func TestAutomationLocalTimezone(t *testing.T) {
	for in, want := range map[string]string{"Europe/Berlin": "Europe/Berlin", ":Europe/Paris": "Europe/Paris", "Etc/UTC": "UTC", "Zulu": "UTC", "GMT": "UTC", "EST5EDT": "EST5EDT", "CST6CDT": "CST6CDT", "MST7MDT": "MST7MDT", "PST8PDT": "PST8PDT", "posix/EST5EDT": "UTC", "EST": "America/Panama", "MST": "America/Phoenix", "HST": "Pacific/Honolulu", "CET": "Europe/Brussels", "MET": "Europe/Brussels", "WET": "Europe/Lisbon", "EET": "Europe/Athens", "W-SU": "Europe/Moscow", "Bogus/Zone": "UTC", "": "Etc/Unknown",
		// tzdata's posix/ and right/ trees: Node (ICU) names the zone without them.
		"posix/Europe/Berlin": "Europe/Berlin", "right/Europe/Berlin": "Europe/Berlin", ":posix/Europe/Berlin": "Europe/Berlin",
		"posix/UTC": "UTC", "right/Etc/UTC": "UTC"} {
		if got := autoLocalTimezone(map[string]string{"TZ": in}); got != want {
			t.Errorf("TZ=%q: %q, want %q", in, got, want)
		}
	}
}

// show lists each incoming webhook with its masked URL (or that it is revoked) and its last call, which the
// default binary prints too: Go owns show.
func TestAutomationShowListsIncomingWebhooks(t *testing.T) {
	f := newFakeAutomations(time.Now())
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	c, out, errb := testCtx(t)
	c.Env["TERMAG_URL"] = srv.URL + "/termag"
	writeLogin(t, c, srv.URL+"/termag", time.Hour)
	if code := Run([]string{"automation", "show", "a4"}, c); code != 0 {
		t.Fatalf("exit %d (stderr %q)", code, errb.String())
	}
	for _, want := range []string{
		"Incoming:   h1 https://termag.example/termag/api/hooks/h1/whin_\u2026 · incoming webhook · last call 2026-11-22 07:00 UTC\n",
		"Incoming:   h2 revoked (rotate it for a new URL) · incoming webhook\n",
	} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("stdout %q lacks %q", out.String(), want)
		}
	}
}

// rm asks on a terminal: a no deletes nothing, a yes deletes it.
func TestAutomationRmConfirms(t *testing.T) {
	for _, yes := range []bool{false, true} {
		f := newFakeAutomations(time.Now())
		srv := httptest.NewServer(f)
		t.Cleanup(srv.Close)
		c, out, errb := testCtx(t)
		c.Env["TERMAG_URL"] = srv.URL + "/termag"
		writeLogin(t, c, srv.URL+"/termag", time.Hour)
		var asked string
		c.Interactive, c.Confirm = true, func(q string) bool { asked = q; return yes }
		code := Run([]string{"automation", "rm", "devbox/babysit"}, c)
		if asked != "Delete automation devbox/babysit (its project is archived, and no more runs start)? [y/N] " {
			t.Errorf("asked %q", asked)
		}
		want, wantErr, wantReq := 1, "termag: Cancelled\n", "GET /automations\nGET /boxes"
		if yes {
			want, wantErr, wantReq = 0, "", "GET /automations\nGET /boxes\nDELETE /automations/a1"
		}
		if code != want || errb.String() != wantErr || f.requests() != wantReq {
			t.Errorf("yes=%v: exit %d, stderr %q, requests %q (stdout %q)", yes, code, errb.String(), f.requests(), out.String())
		}
	}
}
