package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// `termag process …` (Go only): agent processes over
// /api/cli/v1/agent-processes (backend routes/agentProcesses.ts). A process is named by its id or
// as <space>:<slug>. Every command first asks the orchestrator whether agent processes are on for
// the caller (agent-processes-enabled and a configured engine), never a local guess.

const processTimeout = 60 * time.Second

func init() {
	register("process list", cmdProcessList)
	register("process create", cmdProcessCreate)
	register("process show", cmdProcessShow)
	register("process propose", cmdProcessPropose)
	register("process approve", cmdProcessApprove)
	register("process start", cmdProcessStart)
	register("process instances", cmdProcessInstances)
	register("process suspend", cmdProcessSuspend)
	register("process resume", cmdProcessResume)
}

type processView struct {
	ID              string  `json:"id"`
	Space           *string `json:"space"`
	Slug            string  `json:"slug"`
	EngineKey       string  `json:"engineKey"`
	Dir             string  `json:"dir"`
	DeployedVersion *int    `json:"deployedVersion"`
	Suspended       bool    `json:"suspended"`
}

type processVersionView struct {
	Version      int     `json:"version"`
	Source       string  `json:"source"`
	State        string  `json:"state"`
	Summary      string  `json:"summary"`
	ApprovedByID *string `json:"approvedById"`
	ProposalPath string  `json:"proposalPath"`
	Path         *string `json:"path"`
	EngineDefID  *string `json:"engineDefinitionId"`
}

type processDiff struct {
	Added   []string `json:"added"`
	Removed []string `json:"removed"`
	Changed []string `json:"changed"`
}

func (p processView) name() string {
	if p.Space != nil {
		return *p.Space + ":" + p.Slug
	}
	return p.Slug
}

func (p processView) line() string {
	deployed := "not deployed"
	if p.DeployedVersion != nil {
		deployed = fmt.Sprintf("version %d deployed", *p.DeployedVersion)
	}
	state := ""
	if p.Suspended {
		state = ", SUSPENDED"
	}
	return fmt.Sprintf("%s  (%s%s)  id %s", p.name(), deployed, state, p.ID)
}

// processApi is the signed-in API, after the orchestrator said agent processes are on for the caller.
func processApi(c *Ctx, a *ParsedArgs) (*Api, error) {
	s, err := newSession(c, a)
	if err != nil {
		return nil, err
	}
	api, err := authedApi(c, s, processTimeout)
	if err != nil {
		return nil, err
	}
	var st struct {
		Enabled bool `json:"enabled"`
	}
	if err := api.Request(context.Background(), http.MethodGet, "/agent-processes/status", nil, &st); err != nil {
		return nil, err
	}
	if !st.Enabled {
		return nil, newErr("not_found", "Agent processes are not on for you here: agent-processes-enabled is off, or this orchestrator has no process engine")
	}
	return api, nil
}

func processRef(a *ParsedArgs, usage string) (string, error) {
	if len(a.Args) == 0 || strings.TrimSpace(a.Args[0]) == "" {
		return "", usageError("Name the process, as <space>:<slug> or its id. Usage: " + usage)
	}
	return url.PathEscape(a.Args[0]), nil
}

// processCall sends one request; on --json it prints the answer as sent.
func processCall(c *Ctx, a *ParsedArgs, api *Api, method, path string, body any) (json.RawMessage, bool, error) {
	raw, err := api.RequestRaw(context.Background(), method, "/agent-processes"+path, body)
	if err != nil {
		var ce *CliError
		// The checker's report rides on a refusal (422 or 409 checker_failed): show it.
		if errors.As(err, &ce) && ce.Body != nil {
			if text, ok := ce.Body["checkerText"].(string); ok && text != "" && !a.JSON {
				c.Err(text)
			}
		}
		return nil, false, err
	}
	if a.JSON {
		c.Out(string(raw))
		return raw, true, nil
	}
	return raw, false, nil
}

func cmdProcessList(c *Ctx, a *ParsedArgs) (int, error) {
	api, err := processApi(c, a)
	if err != nil {
		return 0, err
	}
	path := ""
	if space, ok := a.Str("space"); ok {
		path = "?space=" + url.QueryEscape(space)
	}
	raw, done, err := processCall(c, a, api, http.MethodGet, path, nil)
	if err != nil || done {
		return 0, err
	}
	var r struct {
		Processes []processView `json:"processes"`
	}
	_ = json.Unmarshal(raw, &r)
	if len(r.Processes) == 0 {
		c.Out("No agent processes in your spaces.")
	}
	for _, p := range r.Processes {
		c.Out(p.line())
	}
	return ExitOK, nil
}

func cmdProcessCreate(c *Ctx, a *ParsedArgs) (int, error) {
	usage := specByName["process create"].Usage
	if len(a.Args) == 0 || !strings.Contains(a.Args[0], ":") {
		return 0, usageError("Give the project files space and the new process's slug as <space>:<slug>. Usage: " + usage)
	}
	at := strings.LastIndex(a.Args[0], ":")
	api, err := processApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, done, err := processCall(c, a, api, http.MethodPost, "", map[string]string{"space": a.Args[0][:at], "slug": a.Args[0][at+1:]})
	if err != nil || done {
		return 0, err
	}
	var r struct {
		Process processView `json:"process"`
	}
	_ = json.Unmarshal(raw, &r)
	c.Out(fmt.Sprintf("Created %s (engine key %s).", r.Process.name(), r.Process.EngineKey))
	c.Out(fmt.Sprintf("Its documents go in %s: roles in %sroles/<role>.md.", r.Process.Dir, r.Process.Dir))
	c.Out(fmt.Sprintf("Next: termag process propose %s <path to a .bpmn in the space>", r.Process.name()))
	return ExitOK, nil
}

func cmdProcessShow(c *Ctx, a *ParsedArgs) (int, error) {
	// An agent step's view of its instance (process_attempt.go).
	if a.Has("attempt") {
		return cmdProcessAttemptShow(c, a)
	}
	ref, err := processRef(a, specByName["process show"].Usage)
	if err != nil {
		return 0, err
	}
	api, err := processApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, done, err := processCall(c, a, api, http.MethodGet, "/"+ref, nil)
	if err != nil || done {
		return 0, err
	}
	var r struct {
		Process  processView          `json:"process"`
		Versions []processVersionView `json:"versions"`
	}
	_ = json.Unmarshal(raw, &r)
	c.Out(r.Process.line())
	c.Out("Folder: " + r.Process.Dir)
	if len(r.Versions) == 0 {
		c.Out("No versions yet.")
	}
	for _, v := range r.Versions {
		where := v.ProposalPath
		if v.Path != nil {
			where = *v.Path
		}
		summary := ""
		if v.Summary != "" {
			summary = "  " + v.Summary
		}
		c.Out(fmt.Sprintf("  v%d  %-17s %-12s %s%s", v.Version, v.State, v.Source, where, summary))
	}
	return ExitOK, nil
}

func printDiff(c *Ctx, against *int, d processDiff) {
	if against == nil {
		c.Out("Diff: nothing is deployed yet, so every element is new:")
	} else {
		c.Out(fmt.Sprintf("Diff against deployed version %d:", *against))
	}
	for _, x := range []struct {
		label string
		ids   []string
	}{{"added", d.Added}, {"removed", d.Removed}, {"changed", d.Changed}} {
		if len(x.ids) > 0 {
			c.Out(fmt.Sprintf("  %-8s %s", x.label, strings.Join(x.ids, ", ")))
		}
	}
	if len(d.Added)+len(d.Removed)+len(d.Changed) == 0 {
		c.Out("  (no element changed; only layout or text outside the elements)")
	}
}

func cmdProcessPropose(c *Ctx, a *ParsedArgs) (int, error) {
	usage := specByName["process propose"].Usage
	ref, err := processRef(a, usage)
	if err != nil {
		return 0, err
	}
	if len(a.Args) < 2 {
		return 0, usageError("Give the BPMN file's path in the process's space. Usage: " + usage)
	}
	body := map[string]string{"path": a.Args[1]}
	if s, ok := a.Str("summary"); ok {
		body["summary"] = s
	}
	api, err := processApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, done, err := processCall(c, a, api, http.MethodPost, "/"+ref+"/versions", body)
	if err != nil {
		return 0, err
	}
	var r struct {
		Process     processView        `json:"process"`
		Version     processVersionView `json:"version"`
		Diff        processDiff        `json:"diff"`
		Against     *int               `json:"against"`
		CheckerText string             `json:"checkerText"`
	}
	_ = json.Unmarshal(raw, &r)
	if done {
		// --json prints the answer as sent; the exit code still says whether the version can be approved.
		if r.Version.State != "awaiting-approval" {
			return ExitFailed, nil
		}
		return ExitOK, nil
	}
	c.Out(fmt.Sprintf("Proposed version %d of %s from %s (kept as %s).", r.Version.Version, r.Process.name(), a.Args[1], r.Version.ProposalPath))
	c.Out(r.CheckerText)
	printDiff(c, r.Against, r.Diff)
	if r.Version.State != "awaiting-approval" {
		c.Out(fmt.Sprintf("It fails the checker, so it can't be approved (state %s). Fix it and propose again.", r.Version.State))
		return ExitFailed, nil
	}
	c.Out(fmt.Sprintf("Nothing is deployed until you approve it: termag process approve %s %d --approve", r.Process.name(), r.Version.Version))
	return ExitOK, nil
}

func cmdProcessApprove(c *Ctx, a *ParsedArgs) (int, error) {
	usage := specByName["process approve"].Usage
	ref, err := processRef(a, usage)
	if err != nil {
		return 0, err
	}
	if len(a.Args) < 2 {
		return 0, usageError("Give the version number. Usage: " + usage)
	}
	api, err := processApi(c, a)
	if err != nil {
		return 0, err
	}
	confirm := a.Bool("approve")
	raw, done, err := processCall(c, a, api, http.MethodPost, "/"+ref+"/versions/"+url.PathEscape(a.Args[1])+"/approve", map[string]bool{"confirm": confirm})
	if err != nil || done {
		return 0, err
	}
	var r struct {
		Process     processView        `json:"process"`
		Version     processVersionView `json:"version"`
		Diff        processDiff        `json:"diff"`
		Against     *int               `json:"against"`
		CheckerText string             `json:"checkerText"`
		Confirmed   bool               `json:"confirmed"`
		Already     bool               `json:"already"`
	}
	_ = json.Unmarshal(raw, &r)
	if r.Already {
		c.Out(fmt.Sprintf("Version %d of %s is already deployed.", r.Version.Version, r.Process.name()))
		return ExitOK, nil
	}
	if !r.Confirmed {
		c.Out(r.CheckerText)
		printDiff(c, r.Against, r.Diff)
		c.Out(fmt.Sprintf("Not approved yet. To approve and deploy this diff: termag process approve %s %d --approve", r.Process.name(), r.Version.Version))
		return ExitOK, nil
	}
	printDiff(c, r.Against, r.Diff)
	path := ""
	if r.Version.Path != nil {
		path = *r.Version.Path
	}
	c.Out(fmt.Sprintf("Approved and deployed version %d of %s; laid out in %s.", r.Version.Version, r.Process.name(), path))
	c.Out("New instances start on it; running instances stay on their version.")
	return ExitOK, nil
}

func cmdProcessStart(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := processRef(a, specByName["process start"].Usage)
	if err != nil {
		return 0, err
	}
	body := map[string]any{}
	if k, ok := a.Str("key"); ok {
		body["businessKey"] = k
	}
	if v, ok := a.Str("vars"); ok {
		var vars map[string]any
		if err := json.Unmarshal([]byte(v), &vars); err != nil {
			return 0, usageError("--vars takes a JSON object, e.g. --vars '{\"severity\":\"high\"}'")
		}
		body["variables"] = vars
	}
	api, err := processApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, done, err := processCall(c, a, api, http.MethodPost, "/"+ref+"/instances", body)
	if err != nil || done {
		return 0, err
	}
	var r struct {
		Instance struct {
			ID          string  `json:"id"`
			BusinessKey *string `json:"businessKey"`
			Version     int     `json:"version"`
		} `json:"instance"`
		RecordID string `json:"recordId"`
	}
	_ = json.Unmarshal(raw, &r)
	key := ""
	if r.Instance.BusinessKey != nil {
		key = fmt.Sprintf(" (business key %s)", *r.Instance.BusinessKey)
	}
	c.Out(fmt.Sprintf("Started instance %s%s on version %d; record %s.", r.Instance.ID, key, r.Instance.Version, r.RecordID))
	return ExitOK, nil
}

func cmdProcessInstances(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := processRef(a, specByName["process instances"].Usage)
	if err != nil {
		return 0, err
	}
	api, err := processApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, done, err := processCall(c, a, api, http.MethodGet, "/"+ref+"/instances", nil)
	if err != nil || done {
		return 0, err
	}
	var r struct {
		Instances []struct {
			ID          string  `json:"id"`
			BusinessKey *string `json:"businessKey"`
			Version     *int    `json:"version"`
			Suspended   bool    `json:"suspended"`
		} `json:"instances"`
	}
	_ = json.Unmarshal(raw, &r)
	if len(r.Instances) == 0 {
		c.Out("No running instances.")
	}
	for _, i := range r.Instances {
		key, version, state := "-", "?", "active"
		if i.BusinessKey != nil {
			key = *i.BusinessKey
		}
		if i.Version != nil {
			version = fmt.Sprintf("v%d", *i.Version)
		}
		if i.Suspended {
			state = "SUSPENDED"
		}
		c.Out(fmt.Sprintf("%s  %-4s %-9s %s", i.ID, version, state, key))
	}
	return ExitOK, nil
}

func cmdProcessSuspend(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := processRef(a, specByName["process suspend"].Usage)
	if err != nil {
		return 0, err
	}
	body := map[string]string{}
	if r, ok := a.Str("reason"); ok {
		body["reason"] = r
	}
	return processSetSuspended(c, a, ref, "/suspend", body, "Suspended %s: no new instances start, and running ones stop at their next step. A person resumes it: termag process resume %s")
}

func cmdProcessResume(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := processRef(a, specByName["process resume"].Usage)
	if err != nil {
		return 0, err
	}
	return processSetSuspended(c, a, ref, "/resume", map[string]string{}, "Resumed %s: its instances carry on, and new ones can start.%.0s")
}

func processSetSuspended(c *Ctx, a *ParsedArgs, ref, path string, body any, done string) (int, error) {
	api, err := processApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, printed, err := processCall(c, a, api, http.MethodPost, "/"+ref+path, body)
	if err != nil || printed {
		return 0, err
	}
	var r struct {
		Process processView `json:"process"`
	}
	_ = json.Unmarshal(raw, &r)
	c.Out(fmt.Sprintf(done, r.Process.name(), r.Process.name()))
	return ExitOK, nil
}
