package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"
)

// `termag handoff <box>/<project>[@<workstream>]` (cli/src/handoff.ts): the agent writes a
// handoff, then its context is cleared or compacted or the pane restarts; --wait follows it to the
// end. Under --json the handoff is printed as the orchestrator sent it.

func init() { register("handoff", cmdHandoff) }

const (
	handoffTimeout = 30 * time.Second
	handoffWaitS   = 60 * 60
)

var (
	handoffModes = []string{"clear", "compact", "restart"}
	handoffOpen  = map[string]bool{"requested": true, "writing": true, "written": true, "resetting": true}
	// REF_RE, with JS's \s (which takes in U+00A0 and the other Unicode spaces).
	handoffRefRE = regexp.MustCompile(`^[^/@` + jsSpaceInner + `]+/[^/@` + jsSpaceInner + `]+(@[A-Za-z0-9_-]+)?$`)
	handoffLabel = map[string]string{
		"requested": "waiting for the agent to finish its turn",
		"writing":   "the agent is writing its handoff",
		"written":   "handoff saved; waiting for the agent to be at its prompt",
		"resetting": "resetting the pane",
		"done":      "done: the next agent is starting on the handoff",
		"failed":    "failed",
		"aborted":   "aborted",
	}
)

// jsSpaceInner is jsSpaceClass without its brackets, to go inside another class.
var jsSpaceInner = strings.TrimSuffix(strings.TrimPrefix(jsSpaceClass, "["), "]")

type handoffView struct {
	ID         string  `json:"id"`
	Mode       string  `json:"mode"`
	ToProvider *string `json:"toProvider"`
	State      string  `json:"state"`
	Reason     *string `json:"reason"`
	raw        *Object
}

func (h *handoffView) UnmarshalJSON(data []byte) error {
	type plain handoffView
	var p plain
	if err := json.Unmarshal(data, &p); err != nil {
		return err
	}
	*h = handoffView(p)
	h.raw = newObject()
	return h.raw.UnmarshalJSON(data)
}

func (h handoffView) MarshalJSON() ([]byte, error) {
	if h.raw == nil {
		return []byte("null"), nil
	}
	return h.raw.MarshalJSON()
}

type handoffProject struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Ref         string   `json:"ref"`
	Workstreams []string `json:"workstreams"`
	Box         struct {
		ID string `json:"id"`
	} `json:"box"`
}

// handoffResolveProject is lifecycle.ts's resolveProject, keeping the project's workstreams.
func handoffResolveProject(api *Api, ref string) (*handoffProject, error) {
	parts := strings.Split(ref, "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return nil, usageError(fmt.Sprintf("\"%s\" is not a project; name one as <box>/<project>", ref))
	}
	var boxes struct {
		Boxes []ConnectBox `json:"boxes"`
	}
	var projects struct {
		Projects []handoffProject `json:"projects"`
	}
	if err := api.Request(context.Background(), "GET", "/boxes", nil, &boxes); err != nil {
		return nil, err
	}
	if err := api.Request(context.Background(), "GET", "/projects", nil, &projects); err != nil {
		return nil, err
	}
	var box *ConnectBox
	for i := range boxes.Boxes {
		if boxes.Boxes[i].Name == parts[0] {
			box = &boxes.Boxes[i]
			break
		}
	}
	if box == nil {
		for i := range boxes.Boxes {
			if boxes.Boxes[i].ID == parts[0] {
				box = &boxes.Boxes[i]
				break
			}
		}
	}
	if box == nil {
		return nil, newErr("not_found", fmt.Sprintf("No box named \"%s\". Run `termag box list`.", parts[0]))
	}
	for i := range projects.Projects {
		if p := &projects.Projects[i]; p.Box.ID == box.ID && p.Name == parts[1] {
			return p, nil
		}
	}
	return nil, newErr("not_found", fmt.Sprintf("No project \"%s\" on %s. Run `termag project list`.", parts[1], box.Name))
}

func handoffWhatHappens(h *handoffView) string {
	if h.Mode == "restart" {
		if truthy(h.ToProvider) {
			return "restart on " + *h.ToProvider
		}
		return "restart"
	}
	return h.Mode
}

func handoffGet(api *Api, id string) (*handoffView, error) {
	var h handoffView
	if err := api.Request(context.Background(), "GET", "/handoffs/"+enc(id), nil, &h); err != nil {
		return nil, err
	}
	return &h, nil
}

// handoffFollow is handoff.ts's follow: one stderr line per state, until it is no longer open.
func handoffFollow(c *Ctx, api *Api, h *handoffView, timeoutS float64, quiet bool) (*handoffView, error) {
	deadline := c.now().Add(time.Duration(timeoutS * float64(time.Second)))
	current := h
	last := ""
	for {
		if !quiet && current.State != last {
			label, ok := handoffLabel[current.State]
			if !ok {
				label = current.State
			}
			if truthy(current.Reason) && !handoffOpen[current.State] {
				label += ": " + *current.Reason
			}
			c.Err(label)
		}
		last = current.State
		if !handoffOpen[current.State] {
			return current, nil
		}
		if !c.now().Before(deadline) {
			return nil, newErr("timeout", fmt.Sprintf("Timed out waiting for handoff %s (it is %s); it carries on without you", h.ID, current.State))
		}
		lcSleepUntil(c, deadline)
		next, err := handoffGet(api, h.ID)
		if err != nil {
			return nil, err
		}
		current = next
	}
}

func cmdHandoff(c *Ctx, a *ParsedArgs) (int, error) {
	if len(a.Args) == 0 || a.Args[0] == "" {
		return 0, usageError("Missing <box>/<project>. Usage: " + specByName["handoff"].Usage)
	}
	ref := a.Args[0]
	if !handoffRefRE.MatchString(ref) {
		return 0, usageError(fmt.Sprintf("\"%s\" is not <box>/<project> or <box>/<project>@<workstream>", ref))
	}
	projectRef, workstream := ref, "main"
	if i := strings.Index(ref, "@"); i >= 0 {
		projectRef, workstream = ref[:i], ref[i+1:]
	}
	agent, hasAgent := a.Str("agent")
	mode, hasMode := a.Str("mode")
	if !hasMode {
		mode = "clear"
		if agent != "" {
			mode = "restart"
		}
	}
	if !contains(handoffModes, mode) {
		return 0, usageError("--mode takes " + strings.Join(handoffModes, ", "))
	}
	if hasAgent && mode != "restart" {
		return 0, usageError("--agent starts another agent, which only --mode restart does")
	}
	timeoutRaw, hasTimeout := a.Str("timeout")
	wait := a.Bool("wait")
	if hasTimeout && !wait {
		return 0, usageError("--timeout limits --wait, which was not given")
	}
	timeoutS := float64(handoffWaitS)
	if hasTimeout {
		timeoutS = jsNumberOf(timeoutRaw)
	}
	if math.IsNaN(timeoutS) || math.IsInf(timeoutS, 0) || timeoutS <= 0 {
		return 0, usageError("--timeout takes a number of seconds")
	}

	s, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	api, err := authedApi(c, s, handoffTimeout)
	if err != nil {
		return 0, err
	}
	project, err := handoffResolveProject(api, projectRef)
	if err != nil {
		return 0, err
	}
	if !contains(project.Workstreams, workstream) {
		return 0, newErr("not_found", fmt.Sprintf("No workstream \"%s\" in %s (it has %s)", workstream, project.Ref, strings.Join(project.Workstreams, ", ")))
	}
	where := project.Ref
	if workstream != "main" {
		where = project.Ref + "@" + workstream
	}
	on := ""
	if agent != "" {
		on = " on " + agent
	}
	if err := confirmOrRefuse(c, a, fmt.Sprintf("Hand off the agent in %s (%s%s)?", where, mode, on)); err != nil {
		return 0, err
	}

	body := newObject().Set("mode", mode).Set("workstream", workstream).Set("surface", "cli")
	if hasAgent {
		body.Set("provider", agent)
	}
	if note, ok := a.Str("note"); ok {
		body.Set("note", note)
	}
	var started struct {
		Handoff *handoffView `json:"handoff"`
		Note    *string      `json:"note"`
	}
	if err := api.Request(context.Background(), "POST", "/projects/"+enc(project.ID)+"/handoff", body, &started); err != nil {
		// One is already under way for this agent: with --wait, follow that one.
		var ce *CliError
		openID, isStr := "", false
		if errors.As(err, &ce) && ce.Body != nil && ce.Body["code"] == "handoff_open" {
			openID, isStr = ce.Body["handoffId"].(string)
		}
		if !wait || !isStr {
			return 0, err
		}
		if !a.JSON {
			c.Err(fmt.Sprintf("A handoff of %s is already under way (%s); following it.", where, openID))
		}
		h, err := handoffGet(api, openID)
		if err != nil {
			return 0, err
		}
		started.Handoff, started.Note = h, nil
	}
	h := started.Handoff
	if h == nil {
		return 0, newErr("failed", "The orchestrator answered the handoff without one")
	}
	if !a.JSON && h.State == "requested" {
		c.Out(fmt.Sprintf("Handing off %s (%s, handoff %s): when its turn ends the agent writes a handoff, then the pane is reset and the next agent starts on it.", where, handoffWhatHappens(h), h.ID))
		if truthy(started.Note) {
			c.Out("Note: " + *started.Note)
		}
	}
	if wait {
		if h, err = handoffFollow(c, api, h, timeoutS, a.JSON); err != nil {
			return 0, err
		}
	}
	if a.JSON {
		o := newObject().Set("handoff", h)
		if truthy(started.Note) {
			o.Set("note", *started.Note)
		}
		c.Out(JSONText(o))
	}
	if h.State == "failed" || h.State == "aborted" {
		why := ""
		if truthy(h.Reason) {
			why = ": " + *h.Reason
		}
		return 0, newErr("failed", fmt.Sprintf("Handoff %s %s%s", h.ID, h.State, why))
	}
	return ExitOK, nil
}
