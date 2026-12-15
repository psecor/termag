package cli

import (
	"bufio"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeAgent is a box agent's local socket for preview run (agent/preview-runs.js): one JSON line
// in, one answer out, then the connection closes. What it does is chosen by the command's first
// word; every request is logged.
type fakeAgent struct {
	mu       sync.Mutex
	ln       net.Listener
	at       string
	logPath  string
	requests []string
	statuses int
	stops    int
	scenario string
}

func (a *fakeAgent) log() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return strings.Join(a.requests, "\n")
}

func newFakeAgent(t *testing.T, runtime, home string) *fakeAgent {
	dir := filepath.Join(runtime, "termag")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	a := &fakeAgent{at: filepath.Join(dir, "agent.sock"), logPath: filepath.Join(home, "run.log")}
	ln, err := net.Listen("unix", a.at)
	if err != nil {
		t.Fatal(err)
	}
	a.ln = ln
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			a.serve(conn)
		}
	}()
	return a
}

func (a *fakeAgent) appendLog(s string) {
	f, _ := os.OpenFile(a.logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	f.WriteString(s)
	f.Close()
}

func (a *fakeAgent) serve(conn net.Conn) {
	defer conn.Close()
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil {
		return
	}
	var in map[string]any
	_ = json.Unmarshal([]byte(line), &in)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.requests = append(a.requests, strings.TrimSpace(line))
	answer := func(v any) { b, _ := json.Marshal(v); conn.Write(b) }
	switch in["op"] {
	case "preview-run":
		cmd, _ := in["command"].([]any)
		a.scenario, _ = cmd[0].(string)
		run := map[string]any{"id": "run-1", "pid": 4242, "checkout": in["checkout"], "logPath": a.logPath}
		switch a.scenario {
		case "launcher":
			answer(map[string]any{"error": "spawn termag-preview ENOENT", "code": "launcher_missing"})
			return
		case "refused":
			answer(map[string]any{"error": "That checkout isn't under ~/termag/projects", "code": "outside_home"})
			return
		case "plain":
			answer(map[string]any{"error": "Something went wrong", "code": "Not-A-Code"})
			return
		case "garbled":
			conn.Write([]byte("not json"))
			return
		case "allow":
			run["allowed"] = in["allow"]
		case "allowone":
			run["allowed"] = []any{3001}
		}
		a.appendLog("starting\nlistening on 5173\n")
		answer(run)
	case "preview-status":
		a.statuses++
		run := map[string]any{"id": in["id"], "state": "running", "diagnosis": []any{}}
		switch a.scenario {
		case "gone":
			a.ln.Close()
			conn.Close()
			os.Remove(a.at)
			return
		case "nullrun":
			answer(map[string]any{"run": nil})
			return
		case "stuck", "stuckhard":
			answer(map[string]any{"error": "The run table is busy"})
			return
		}
		if a.statuses == 1 {
			a.appendLog("GET / 200\npartial")
		} else {
			a.appendLog(" line\n")
			run["state"] = "ended"
			switch a.scenario {
			case "fail", "allow":
				run["exit"] = 2
				run["diagnosis"] = []any{map[string]any{"code": "net", "targets": []any{"10.0.0.1:80"}, "message": "It tried to connect to 10.0.0.1:80; port 80 is never allowed"},
					map[string]any{"code": "fs", "targets": []any{"~/.ssh"}, "message": "It tried to read ~/.ssh, outside the checkout"}}
			case "signal":
				run["exit"] = "SIGTERM"
			case "noexit":
				delete(run, "diagnosis")
			default:
				run["exit"] = 0
			}
		}
		answer(map[string]any{"run": run})
	case "preview-stop":
		a.stops++
		answer(map[string]any{"stopped": a.scenario == "stuck"})
	default:
		answer(map[string]any{"error": "unknown op"})
	}
}

var previewRunCases = []struct {
	env  previewEnv
	argv []string
}{
	{previewEnv{}, []string{"preview", "run"}},
	{previewEnv{}, []string{"preview", "run", "--port", "80a", "--", "ok"}},
	{previewEnv{}, []string{"preview", "run", "--port", "0", "--", "ok"}},
	{previewEnv{}, []string{"preview", "run", "--allow", "3001,,5432", "--", "ok"}},
	{previewEnv{}, []string{"preview", "run", "--allow", "3001,70000", "--", "ok"}},
	{previewEnv{}, []string{"preview", "run", "--allow", "0x10", "--", "ok"}},
	{previewEnv{cwd: "plain"}, []string{"preview", "run", "--", "ok"}},
	{previewEnv{cwd: "multi", repos: []string{"web", "api"}}, []string{"preview", "run", "--", "ok"}},
	{previewEnv{cwd: "multi", repos: []string{"web", "api"}}, []string{"preview", "run", "--repo", "../elsewhere", "--", "ok"}},
	{previewEnv{cwd: "multi", repos: []string{"web", "api"}}, []string{"preview", "run", "--repo", ".", "--", "ok"}},
	{previewEnv{cwd: "multi", repos: []string{"web", "api"}}, []string{"preview", "run", "--repo", "docs", "--", "ok"}},
	// No agent there.
	{previewEnv{cwd: "co", git: true, runtime: true}, []string{"preview", "run", "--", "ok"}},
	{previewEnv{cwd: "co", git: true, runtime: true}, []string{"preview", "run", "--json", "--", "ok"}},
	// The agent runs it.
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--", "ok", "--port", "5173"}},
	// --repo names a repository inside the working directory, here inside a work tree of its own.
	{previewEnv{cwd: "co", git: true, repos: []string{"src"}, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--repo", "src", "--", "ok"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--json", "--port", "5173", "--", "ok"}},
	{previewEnv{cwd: "multi", repos: []string{"web", "api"}, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--repo", "web/", "--", "ok"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--allow", " 3001 , 05432", "--", "allow"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--", "allowone"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--", "fail"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--json", "--", "fail"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--", "signal"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--", "noexit"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--", "nullrun"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--json", "--", "nullrun"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--", "launcher"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--json", "--", "launcher"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--json", "--", "refused"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--", "plain"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--", "garbled"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--", "gone"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--", "stuck"}},
	{previewEnv{cwd: "co", git: true, runtime: true, newAgent: newFakeAgent}, []string{"preview", "run", "--", "stuckhard"}},
}

// Node and Go print the same, exit the same, and ask the agent the same, for each line.
func TestPreviewRunMatchesNode(t *testing.T) {
	for _, tc := range previewRunCases {
		t.Run(tc.env.cwd+": "+strings.Join(tc.argv[2:], " "), func(t *testing.T) {
			t.Parallel()
			node, goOut, agents := previewParityRun(t, func() http.Handler { return newFakePreview() }, tc.env, tc.argv...)
			if node != goOut {
				t.Errorf("Node:\n%s\nGo:\n%s", node, goOut)
			}
			if tc.env.newAgent != nil && agents[0] == "" {
				t.Errorf("Node never reached the agent:\n%s", node)
			}
			if agents[0] != agents[1] {
				t.Errorf("agent requests:\nNode:\n%s\nGo:\n%s", agents[0], agents[1])
			}
		})
	}
}

// Pinned in-process, so they hold without Node: the lines and what the agent is asked.
func TestPreviewRunCommand(t *testing.T) {
	cases := []struct {
		args     []string
		code     int
		out, err string
		agent    []string
	}{
		{[]string{"--port", "5173", "--allow", "3001", "--", "allow", "x"}, 1, "starting\nlistening on 5173\nGET / 200\npartial\n line\n",
			"termag preview run: run-1 started, confined to a copy of <co> (log <log>). Ctrl-C stops it.\ntermag preview run: TCP connects reach only port 3001.\n" +
				"termag preview run: It tried to connect to 10.0.0.1:80; port 80 is never allowed\ntermag preview run: It tried to read ~/.ssh, outside the checkout\ntermag preview run: run-1 ended (2).\n",
			[]string{`{"op":"preview-run","checkout":"<co>","command":["allow","x"],"port":5173,"allow":[3001]}`, `{"op":"preview-status","id":"run-1"}`, `{"op":"preview-status","id":"run-1"}`}},
		{[]string{"--json", "--", "ok"}, 0, `{"run":{"checkout":"<co>","id":"run-1","logPath":"<log>","pid":4242}}` + "\n" + `{"ended":{"id":"run-1","exit":0,"diagnosis":[]}}` + "\n", "", nil},
		{[]string{"--", "launcher"}, 1, "", "termag: " + previewLauncherGone + "\n(termag preview run refused: launcher_missing)\n", nil},
		{[]string{"--json", "--", "launcher"}, 1, "", `{"error":{"code":"failed","message":"` + previewLauncherGone + `\n(termag preview run refused: launcher_missing)","refusal":"launcher_missing"}}` + "\n", nil},
		{[]string{"--", "stuck"}, 1, "starting\nlistening on 5173\n", "termag preview run: run-1 started, confined to a copy of <co> (log <log>). Ctrl-C stops it.\ntermag: Stopped run-1: the agent stopped answering about it (The run table is busy)\n",
			[]string{`{"op":"preview-run","checkout":"<co>","command":["stuck"]}`, `{"op":"preview-status","id":"run-1"}`, `{"op":"preview-status","id":"run-1"}`, `{"op":"preview-status","id":"run-1"}`, `{"op":"preview-stop","id":"run-1"}`}},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.args, " "), func(t *testing.T) {
			c, out, errb := testCtx(t)
			runtime, err := os.MkdirTemp("", "pv")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { os.RemoveAll(runtime) })
			c.Env["XDG_RUNTIME_DIR"] = runtime
			agent := newFakeAgent(t, runtime, c.Home)
			co := filepath.Join(c.Home, "co")
			os.MkdirAll(co, 0o755)
			oldCwd, oldGit, oldInt := previewCwd, previewGit, previewRunUntilInterrupted
			previewCwd = func(*Ctx) string { return co }
			previewGit = func(args ...string) (string, int) { return co + "\n", 0 }
			previewRunUntilInterrupted = func() { select {} }
			t.Cleanup(func() { previewCwd, previewGit, previewRunUntilInterrupted = oldCwd, oldGit, oldInt })
			if code := Run(append([]string{"preview", "run"}, tc.args...), c); code != tc.code {
				t.Errorf("exit %d, want %d (stderr %q)", code, tc.code, errb.String())
			}
			norm := func(s string) string {
				return strings.ReplaceAll(strings.ReplaceAll(s, agent.logPath, "<log>"), co, "<co>")
			}
			if norm(out.String()) != tc.out {
				t.Errorf("stdout %q\n  want %q", norm(out.String()), tc.out)
			}
			if norm(errb.String()) != tc.err {
				t.Errorf("stderr %q\n  want %q", norm(errb.String()), tc.err)
			}
			if tc.agent != nil && norm(agent.log()) != strings.Join(tc.agent, "\n") {
				t.Errorf("agent %q\n want %q", norm(agent.log()), strings.Join(tc.agent, "\n"))
			}
		})
	}
}

// A Ctrl-C stops the run: the agent is asked to stop it, the run's end is followed, and the exit is 0.
func TestPreviewRunCtrlCStopsTheRun(t *testing.T) {
	c, out, errb := testCtx(t)
	runtime, _ := os.MkdirTemp("", "pv")
	t.Cleanup(func() { os.RemoveAll(runtime) })
	c.Env["XDG_RUNTIME_DIR"] = runtime
	agent := newFakeAgent(t, runtime, c.Home)
	co := c.Home
	interrupt := make(chan struct{})
	oldCwd, oldGit, oldInt := previewCwd, previewGit, previewRunUntilInterrupted
	previewCwd = func(*Ctx) string { return co }
	previewGit = func(args ...string) (string, int) { return co, 0 }
	previewRunUntilInterrupted = func() { <-interrupt }
	t.Cleanup(func() { previewCwd, previewGit, previewRunUntilInterrupted = oldCwd, oldGit, oldInt })
	c.Sleep = func(time.Duration) {
		select {
		case <-interrupt:
		default:
			close(interrupt)
			time.Sleep(50 * time.Millisecond)
		}
	}
	if code := Run([]string{"preview", "run", "--", "signal"}, c); code != 0 {
		t.Errorf("exit %d (stderr %q)", code, errb.String())
	}
	if !strings.Contains(agent.log(), `"op":"preview-stop"`) || !strings.Contains(errb.String(), "run-1 ended (SIGTERM).") {
		t.Errorf("agent %s\nstdout %q\nstderr %q", agent.log(), out.String(), errb.String())
	}
}
