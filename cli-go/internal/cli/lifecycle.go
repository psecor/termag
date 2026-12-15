package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// The box lifecycle commands of cli/src/lifecycle.ts that the Go CLI runs itself: box start, stop,
// keep, set and rm. Each resolves the box by name (or id) against GET /boxes and acts on it by id,
// with lifecycle.ts's 60 s request timeout. Under --json a box is printed as the orchestrator sent
// it (key order included), as Node's json({ box, ...extra }) does.

const lifecycleTimeout = 60 * time.Second

func init() {
	register("box start", cmdBoxStart)
	register("box stop", cmdBoxStop)
	register("box keep", cmdBoxKeep)
	register("box set", cmdBoxSet)
	register("box rm", cmdBoxRm)
}

// lifeBox is a box from the orchestrator: the fields the commands read, and the object as sent.
type lifeBox struct {
	lcBox
	raw *Object
}

func (b *lifeBox) UnmarshalJSON(data []byte) error {
	if err := json.Unmarshal(data, &b.lcBox); err != nil {
		return err
	}
	b.raw = newObject()
	return b.raw.UnmarshalJSON(data)
}

func (b lifeBox) MarshalJSON() ([]byte, error) {
	if b.raw == nil {
		return []byte("null"), nil
	}
	return b.raw.MarshalJSON()
}

func lifecycleApi(c *Ctx, a *ParsedArgs) (*Api, error) {
	s, err := newSession(c, a)
	if err != nil {
		return nil, err
	}
	return authedApi(c, s, lifecycleTimeout)
}

// lifecycleArg is lifecycle.ts's arg(): a missing (or empty) positional is a usage error.
func lifecycleArg(a *ParsedArgs, i int, what, command string) (string, error) {
	if i >= len(a.Args) || a.Args[i] == "" {
		return "", usageError(fmt.Sprintf("Missing %s. Usage: %s", what, specByName[command].Usage))
	}
	return a.Args[i], nil
}

func lifeListBoxes(api *Api) ([]lifeBox, error) {
	var res struct {
		Boxes []lifeBox `json:"boxes"`
	}
	if err := api.Request(context.Background(), "GET", "/boxes", nil, &res); err != nil {
		return nil, err
	}
	return res.Boxes, nil
}

// resolveLifeBox is lifecycle.ts's resolveBox: by name, else by id; a slash names a project.
func resolveLifeBox(api *Api, ref string) (*lifeBox, error) {
	if strings.Contains(ref, "/") {
		return nil, usageError(fmt.Sprintf("\"%s\" names a project; a box is named without a slash", ref))
	}
	boxes, err := lifeListBoxes(api)
	if err != nil {
		return nil, err
	}
	for i := range boxes {
		if boxes[i].Name == ref {
			return &boxes[i], nil
		}
	}
	for i := range boxes {
		if boxes[i].ID == ref {
			return &boxes[i], nil
		}
	}
	return nil, newErr("not_found", fmt.Sprintf("No box named \"%s\". Run `termag box list`.", ref))
}

func lifeRefresh(api *Api, box *lifeBox) (*lifeBox, error) {
	boxes, err := lifeListBoxes(api)
	if err != nil {
		return nil, err
	}
	for i := range boxes {
		if boxes[i].ID == box.ID {
			return &boxes[i], nil
		}
	}
	return nil, newErr("not_found", fmt.Sprintf("Box %s is gone", box.Name))
}

// boxRequest sends a power request whose answer is { box }. The orchestrator reads the box again
// after accepting the action, so a box terminated in between comes back as { box: null }. Node's
// handlers then throw a TypeError on box.name (exit 1, under --json too); Go fails the same way,
// exit 1, but says what happened instead of printing a line for a box that isn't there.
func boxRequest(api *Api, method, path string, body any, name, doing string) (*lifeBox, error) {
	var res struct {
		Box *lifeBox `json:"box"`
	}
	if err := api.Request(context.Background(), method, path, body, &res); err != nil {
		return nil, err
	}
	if res.Box == nil {
		return nil, newErr("failed", fmt.Sprintf("%s was removed while it was %s; run `termag box list`", name, doing))
	}
	return res.Box, nil
}

// emitBox is lifecycle.ts's: { box, ...extra } under --json, else the line.
func emitBox(c *Ctx, a *ParsedArgs, box any, extra *Object, text string) (int, error) {
	if a.JSON {
		o := newObject().Set("box", box)
		for _, k := range extra.Keys() {
			v, _ := extra.Get(k)
			o.Set(k, v)
		}
		c.Out(JSONText(o))
	} else {
		c.Out(text)
	}
	return ExitOK, nil
}

// lifeSendStart is sendStart: a running or starting box is left alone; a 409 from a start that got
// there first is that start's, not a failure.
func lifeSendStart(api *Api, box *lifeBox) (*lifeBox, bool, error) {
	if box.State == "running" || box.State == "starting" {
		return box, false, nil
	}
	started, err := boxRequest(api, "POST", "/boxes/"+enc(box.ID)+"/start", nil, box.Name, "being started")
	if err == nil {
		return started, true, nil
	}
	var ce *CliError
	if !errors.As(err, &ce) || ce.Code != "conflict" {
		return nil, false, err
	}
	boxes, lerr := lifeListBoxes(api)
	if lerr != nil {
		return nil, false, lerr
	}
	for i := range boxes {
		if boxes[i].ID == box.ID && (boxes[i].State == "starting" || boxes[i].State == "running") {
			return &boxes[i], false, nil
		}
	}
	return nil, false, err
}

func lifeWaitUntilParked(c *Ctx, api *Api, box *lifeBox, deadline time.Time, quiet bool) (*lifeBox, error) {
	current := box
	last := ""
	for lcParking[current.State] {
		if !quiet && current.State != last {
			c.Err(fmt.Sprintf("%s: %s, starting it once that finishes", current.Name, current.State))
		}
		last = current.State
		if !c.now().Before(deadline) {
			return nil, newErr("timeout", fmt.Sprintf("Timed out waiting for %s to finish %s; run `termag box start %s --wait` again", current.Name, current.State, current.Name))
		}
		lcSleepUntil(c, deadline)
		next, err := lifeRefresh(api, box)
		if err != nil {
			return nil, err
		}
		current = next
	}
	return current, nil
}

func lifeWaitForRunning(c *Ctx, api *Api, box *lifeBox, timeoutS float64, quiet bool) (*lifeBox, error) {
	started := c.now()
	deadline := started.Add(time.Duration(timeoutS * float64(time.Second)))
	last := ""
	current := box
	for {
		if current.State == "running" && current.AgentConnected {
			return current, nil
		}
		if current.State == "failed" {
			why := ""
			if truthy(current.Error) {
				why = ": " + *current.Error
			}
			return nil, newErr("failed", fmt.Sprintf("Box %s failed%s", current.Name, why))
		}
		if lcParked[current.State] {
			return nil, newErr("failed", fmt.Sprintf("Box %s is %s; start it with `termag box start %s`", current.Name, current.State, current.Name))
		}
		label := current.State
		if label == "running" {
			label = "running, waiting for its agent"
		}
		if !quiet && label != last {
			c.Err(fmt.Sprintf("%s: %s (%s)", current.Name, label, lcFormatDuration(c.now().Sub(started))))
		}
		last = label
		if !c.now().Before(deadline) {
			return nil, newErr("timeout", fmt.Sprintf("Timed out after %s waiting for %s to be running (it is %s)", lcFormatDuration(time.Duration(timeoutS*float64(time.Second))), current.Name, label))
		}
		lcSleepUntil(c, deadline)
		next, err := lifeRefresh(api, box)
		if err != nil {
			return nil, err
		}
		current = next
	}
}

func cmdBoxStart(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := lifecycleArg(a, 0, "the box", "box start")
	if err != nil {
		return 0, err
	}
	timeoutS, err := timeoutSecondsOf(a, lcStartWaitS)
	if err != nil {
		return 0, err
	}
	api, err := lifecycleApi(c, a)
	if err != nil {
		return 0, err
	}
	found, err := resolveLifeBox(api, ref)
	if err != nil {
		return 0, err
	}
	wait := a.Bool("wait")
	var box *lifeBox
	var started bool
	if wait {
		// The two waits get timeoutS each, so a long hibernate leaves the start its full time.
		parked, err := lifeWaitUntilParked(c, api, found, c.now().Add(time.Duration(timeoutS*float64(time.Second))), a.JSON)
		if err != nil {
			return 0, err
		}
		sent, s, err := lifeSendStart(api, parked)
		if err != nil {
			return 0, err
		}
		started = s
		if box, err = lifeWaitForRunning(c, api, sent, timeoutS, a.JSON); err != nil {
			return 0, err
		}
	} else if box, started, err = lifeSendStart(api, found); err != nil {
		return 0, err
	}
	text := fmt.Sprintf("%s is already %s.", box.Name, box.State)
	if started {
		text = fmt.Sprintf("Starting %s (%s).", box.Name, box.State)
	}
	if wait {
		text = box.Name + " is running."
	}
	return emitBox(c, a, box, newObject().Set("started", started), text)
}

func cmdBoxStop(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := lifecycleArg(a, 0, "the box", "box stop")
	if err != nil {
		return 0, err
	}
	api, err := lifecycleApi(c, a)
	if err != nil {
		return 0, err
	}
	found, err := resolveLifeBox(api, ref)
	if err != nil {
		return 0, err
	}
	if lcParked[found.State] {
		return emitBox(c, a, found, newObject().Set("stopped", false), fmt.Sprintf("%s is already %s.", found.Name, found.State))
	}
	send := func(force bool) (*lifeBox, error) {
		var body any
		if force {
			body = map[string]bool{"force": true}
		}
		return boxRequest(api, "POST", "/boxes/"+enc(found.ID)+"/stop", body, found.Name, "being stopped")
	}
	box, err := send(a.Bool("force"))
	if err != nil {
		// Cloud sessions run on it: say so, and stop it anyway only when told to.
		var ce *CliError
		if !errors.As(err, &ce) || ce.Body == nil || ce.Body["code"] != "box_busy" || ce.Body["forceable"] != true {
			return 0, err
		}
		if !a.Yes && c.Interactive && c.Confirm != nil {
			if blockers, ok := ce.Body["blockers"].([]any); ok {
				for _, b := range blockers {
					reason := "undefined"
					if m, ok := b.(map[string]any); ok {
						if r, ok := m["reason"].(string); ok {
							reason = r
						}
					}
					c.Err("  " + reason)
				}
			}
			if !c.Confirm(fmt.Sprintf("Stop %s anyway? [y/N] ", found.Name)) {
				return 0, newErr("failed", "Cancelled")
			}
		} else {
			return 0, &CliError{Code: "conflict", Message: ce.Message + " Pass --force to stop it anyway.", Status: ce.Status, Body: ce.Body, RawBody: ce.RawBody}
		}
		if box, err = send(true); err != nil {
			return 0, err
		}
	}
	return emitBox(c, a, box, newObject().Set("stopped", true), fmt.Sprintf("Stopping %s; its disk and projects are kept.", box.Name))
}

// lifecycleView is the orchestrator's answer to keep-running and PATCH lifecycle, in its key order
// for --json, with the fields the lines read.
type lifecycleView struct {
	raw                     json.RawMessage
	IdleHibernateHours      *float64 `json:"idleHibernateHours"`
	HibernatedTerminateDays *float64 `json:"hibernatedTerminateDays"`
	Warning                 *string  `json:"warning"`
	IdleLimitHours          *float64 `json:"idleLimitHours"`
	IdleLimitSource         *string  `json:"idleLimitSource"`
}

func (v *lifecycleView) UnmarshalJSON(data []byte) error {
	type plain lifecycleView
	var p plain
	if err := json.Unmarshal(data, &p); err != nil {
		return err
	}
	*v = lifecycleView(p)
	v.raw = append(json.RawMessage(nil), data...)
	return nil
}

func (v lifecycleView) MarshalJSON() ([]byte, error) {
	if v.raw == nil {
		return []byte("null"), nil
	}
	return v.raw, nil
}

func lifecycleRequest(api *Api, method, path string, body any) (lifecycleView, error) {
	var res struct {
		Lifecycle lifecycleView `json:"lifecycle"`
	}
	err := api.Request(context.Background(), method, path, body, &res)
	return res.Lifecycle, err
}

func boxIDName(box *lifeBox) *Object {
	return newObject().Set("id", box.ID).Set("name", box.Name)
}

// numText is a number as a JS template literal prints it; null as "null".
func numText(p *float64) string {
	if p == nil {
		return "null"
	}
	return jsNumber(*p)
}

func cmdBoxKeep(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := lifecycleArg(a, 0, "the box", "box keep")
	if err != nil {
		return 0, err
	}
	api, err := lifecycleApi(c, a)
	if err != nil {
		return 0, err
	}
	box, err := resolveLifeBox(api, ref)
	if err != nil {
		return 0, err
	}
	lc, err := lifecycleRequest(api, "POST", "/boxes/"+enc(box.ID)+"/keep-running", nil)
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(JSONText(newObject().Set("box", boxIDName(box)).Set("lifecycle", lc)))
		return ExitOK, nil
	}
	// `hours ? … : …`: an orchestrator from before idleLimitHours, or 0, gets the short line.
	if lc.IdleLimitHours != nil && *lc.IdleLimitHours != 0 {
		c.Out(fmt.Sprintf("Kept %s running: it parks after another %s h with no activity.", box.Name, jsNumber(*lc.IdleLimitHours)))
	} else {
		c.Out(fmt.Sprintf("Kept %s running.", box.Name))
	}
	return ExitOK, nil
}

var (
	settingHoursRE = regexp.MustCompile(`^(\d+)h?$`)
	settingDaysRE  = regexp.MustCompile(`^(\d+)d?$`)
)

// parseSetting is lifecycle.ts's: a whole number with an optional unit letter, or off (nil). The
// server checks the range.
func parseSetting(flag string, unit byte, example, raw string) (*float64, error) {
	value := strings.ToLower(jsTrim(raw))
	if value == "off" {
		return nil, nil
	}
	re, what := settingHoursRE, "hours"
	if unit == 'd' {
		re, what = settingDaysRE, "days"
	}
	m := re.FindStringSubmatch(value)
	if m == nil {
		return nil, usageError(fmt.Sprintf("--%s takes a number of %s (like %s) or off, not \"%s\"", flag, what, example, raw))
	}
	n, _ := strconv.ParseFloat(m[1], 64)
	return &n, nil
}

func autoParkLine(name string, lc lifecycleView) string {
	if lc.IdleLimitSource != nil && *lc.IdleLimitSource == "default" {
		return fmt.Sprintf("%s has no idle setting of its own, so it is stopped after %s h idle.", name, numText(lc.IdleLimitHours))
	}
	if lc.IdleHibernateHours == nil {
		return fmt.Sprintf("Auto-park is off for %s.", name)
	}
	return fmt.Sprintf("%s is stopped after %s h idle.", name, jsNumber(*lc.IdleHibernateHours))
}

func terminateAfterLine(name string, lc lifecycleView) string {
	if lc.HibernatedTerminateDays == nil {
		return fmt.Sprintf("%s is never terminated automatically.", name)
	}
	days := *lc.HibernatedTerminateDays
	span := jsNumber(days) + " days"
	if days == 1 {
		span = "1 day"
	}
	return fmt.Sprintf("%s is terminated %s after auto-park stops it, or 90 days by default while it has work that isn't pushed anywhere.", name, span)
}

func cmdBoxSet(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := lifecycleArg(a, 0, "the box", "box set")
	if err != nil {
		return 0, err
	}
	// Key order as the Node object's: idleHibernateHours, then hibernatedTerminateDays.
	settings := newObject()
	if raw, ok := a.Str("auto-park"); ok {
		v, err := parseSetting("auto-park", 'h', "1h", raw)
		if err != nil {
			return 0, err
		}
		settings.Set("idleHibernateHours", v)
	}
	if raw, ok := a.Str("terminate-after"); ok {
		v, err := parseSetting("terminate-after", 'd', "7d", raw)
		if err != nil {
			return 0, err
		}
		settings.Set("hibernatedTerminateDays", v)
	}
	if settings.Len() == 0 {
		return 0, usageError("Give --auto-park, --terminate-after or both. Usage: " + specByName["box set"].Usage)
	}
	api, err := lifecycleApi(c, a)
	if err != nil {
		return 0, err
	}
	box, err := resolveLifeBox(api, ref)
	if err != nil {
		return 0, err
	}
	lc, err := lifecycleRequest(api, "PATCH", "/boxes/"+enc(box.ID)+"/lifecycle", settings)
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(JSONText(newObject().Set("box", boxIDName(box)).Set("lifecycle", lc)))
		return ExitOK, nil
	}
	if truthy(lc.Warning) {
		c.Err("Warning: " + *lc.Warning)
	}
	if _, ok := settings.Get("idleHibernateHours"); ok {
		c.Out(autoParkLine(box.Name, lc))
	}
	if _, ok := settings.Get("hibernatedTerminateDays"); ok {
		c.Out(terminateAfterLine(box.Name, lc))
	}
	return ExitOK, nil
}

func cmdBoxRm(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := lifecycleArg(a, 0, "the box", "box rm")
	if err != nil {
		return 0, err
	}
	api, err := lifecycleApi(c, a)
	if err != nil {
		return 0, err
	}
	box, err := resolveLifeBox(api, ref)
	if err != nil {
		return 0, err
	}
	// Every project the remove archives, a space orchestrator's named as one.
	var projects []string
	for _, p := range box.Projects {
		if p.Label != "" {
			projects = append(projects, p.Name+" ("+p.Label+")")
		} else {
			projects = append(projects, p.Name)
		}
	}
	question := fmt.Sprintf("Terminate %s?", box.Name)
	if len(projects) > 0 {
		question = fmt.Sprintf("Terminate %s and archive its projects (%s)?", box.Name, strings.Join(projects, ", "))
	}
	if err := confirmOrRefuse(c, a, question); err != nil {
		return 0, err
	}
	var res struct {
		ArchivedProjects json.RawMessage `json:"archivedProjects"`
	}
	if err := api.Request(context.Background(), "DELETE", "/boxes/"+enc(box.ID), map[string]bool{"confirmed": true}, &res); err != nil {
		return 0, err
	}
	if a.JSON {
		o := newObject().Set("box", boxIDName(box)).Set("terminated", true)
		if res.ArchivedProjects != nil {
			o.Set("archivedProjects", res.ArchivedProjects) // JSON.stringify drops an undefined one
		}
		c.Out(JSONText(o))
		return ExitOK, nil
	}
	var n float64
	_ = json.Unmarshal(res.ArchivedProjects, &n)
	if n != 0 {
		c.Out(fmt.Sprintf("Terminated %s and archived %s project(s).", box.Name, jsNumber(n)))
	} else {
		c.Out(fmt.Sprintf("Terminated %s.", box.Name))
	}
	return ExitOK, nil
}
