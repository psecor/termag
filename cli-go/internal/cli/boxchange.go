package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// box update, box rename, box resize, project rename and project archive (cli/src/lifecycle.ts): each resolves the
// box or project by name (or id) and acts on it by id, as lifecycle.go's commands do. Under --json
// a box is printed as the orchestrator sent it.

const resizeWaitS = 30 * 60

func init() {
	register("box update", cmdBoxUpdate)
	register("box rename", cmdBoxRename)
	register("box resize", cmdBoxResize)
	register("project rename", cmdProjectRename)
	register("project archive", cmdProjectArchive)
}

// boxUpdateText is UPDATE_TEXT (backend services/boxUpdate.ts OwnerUpdateStatus).
var boxUpdateText = map[string]string{
	"asked":   "termag-box-update is running there now; its tmux panes keep running, and the box reports the version it reaches",
	"current": "already runs what a current box runs; nothing to do",
}

// jsTemplateText is a JSON value as a JS template literal prints it: a string as itself, null as
// "null", a missing one as "undefined"; anything else as its JSON. (null unmarshals into a string
// without an error, as "", so it is checked first.)
func jsTemplateText(raw json.RawMessage) string {
	if raw == nil {
		return "undefined"
	}
	if t := strings.TrimSpace(string(raw)); t == "null" {
		return "null"
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var f float64
	if json.Unmarshal(raw, &f) == nil {
		return jsNumber(f)
	}
	return string(raw)
}

func cmdBoxUpdate(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := lifecycleArg(a, 0, "the box", "box update")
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
	var r struct {
		Status  json.RawMessage `json:"status"`
		Detail  json.RawMessage `json:"detail"`
		Warning json.RawMessage `json:"warning"`
	}
	if err := api.Request(context.Background(), "POST", "/boxes/"+enc(box.ID)+"/update", nil, &r); err != nil {
		return 0, err
	}
	// A full box whose agent predates the low-disk fixes: the run likely fails. Under the line on
	// stderr, as `box list` says its full disks.
	var warning string
	_ = json.Unmarshal(r.Warning, &warning)
	if warning != "" && !a.JSON {
		for _, line := range strings.Split(warning, "\n") {
			c.Err("termag: " + line)
		}
	}
	extra := newObject()
	if r.Status != nil {
		extra.Set("update", r.Status)
	}
	if warning != "" {
		extra.Set("warning", warning)
	}
	var status string
	text, known := "", false
	if json.Unmarshal(r.Status, &status) == nil {
		text, known = boxUpdateText[status]
	}
	if !known {
		text = jsTemplateText(r.Detail)
	}
	return emitBox(c, a, box, extra, box.Name+": "+text)
}

func cmdBoxRename(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := lifecycleArg(a, 0, "the box", "box rename")
	if err != nil {
		return 0, err
	}
	newName, err := lifecycleArg(a, 1, "the new name", "box rename")
	if err != nil {
		return 0, err
	}
	if err := boxNameCheck(newName); err != nil {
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
	if found.Name == newName {
		return emitBox(c, a, found, newObject().Set("renamedFrom", found.Name), found.Name+" already has that name.")
	}
	box, err := boxRequest(api, "POST", "/boxes/"+enc(found.ID)+"/rename", map[string]string{"name": newName}, found.Name, "being renamed")
	if err != nil {
		return 0, err
	}
	if !a.JSON {
		c.Err(fmt.Sprintf("ssh reaches it as termag-%s now; re-run `termag ssh-config --install` if your ssh config names termag-%s.", box.Name, found.Name))
	}
	return emitBox(c, a, box, newObject().Set("renamedFrom", found.Name), fmt.Sprintf("Renamed %s to %s.", found.Name, box.Name))
}

// resolvePcBox is resolveBox, keeping the box as sent (resize reads its size, disk and resize).
func resolvePcBox(api *Api, ref string) (*pcBox, error) {
	if err := boxRefCheck(ref); err != nil {
		return nil, err
	}
	boxes, err := pcListBoxes(api)
	if err != nil {
		return nil, err
	}
	if b := pcBoxNamed(boxes, ref); b != nil {
		return b, nil
	}
	if b := pcBoxByID(boxes, ref); b != nil {
		return b, nil
	}
	return nil, newErr("not_found", fmt.Sprintf("No box named \"%s\". Run `termag box list`.", ref))
}

// diskChange is "from 120 GB to 200 GB", or "to 200 GB" when the box's disk isn't recorded.
func diskChange(box *pcBox, toGb float64) string {
	if box.DiskGiB != nil && *box.DiskGiB != 0 {
		return fmt.Sprintf("from %s GB to %s GB", jsNumber(*box.DiskGiB), jsNumber(toGb))
	}
	return fmt.Sprintf("to %s GB", jsNumber(toGb))
}

// grownDisk is POST /boxes/:id/disk's answer: alreadyGb when the disk already had that size.
type grownDisk struct {
	Box       *pcBox          `json:"box"`
	Grow      json.RawMessage `json:"grow"`
	AlreadyGb json.RawMessage `json:"alreadyGb"`
}

func growDisk(api *Api, box *pcBox, sizeGb float64) (*grownDisk, error) {
	var g grownDisk
	err := api.Request(context.Background(), "POST", "/boxes/"+enc(box.ID)+"/disk", map[string]float64{"sizeGb": sizeGb}, &g)
	return &g, err
}

// resizePhaseText is RESIZE_PHASE_TEXT (backend services/boxResizePolicy.ts ResizePhase).
var resizePhaseText = map[string]string{
	"disk":     "waiting for its disk to grow",
	"resuming": "resuming it from hibernation, so it can be stopped plainly",
	"stopping": "stopping",
	"resizing": "changing its instance type",
	"starting": "starting, waiting for its agent",
}

// waitForResize polls the box list until its resize is no longer running; one stderr line per phase.
func waitForResize(c *Ctx, api *Api, box *pcBox, timeoutS float64, quiet bool) (*pcBox, error) {
	started := c.now()
	deadline := started.Add(time.Duration(timeoutS * float64(time.Second)))
	last := ""
	current := box
	for {
		r := current.Resize
		if r == nil || !r.Running {
			return current, nil
		}
		// (r.phase && TEXT[r.phase]) ?? r.phase ?? 'resizing'
		label := "resizing"
		if r.Phase != nil {
			label = *r.Phase
			if t, ok := resizePhaseText[*r.Phase]; ok {
				label = t
			}
		}
		if !quiet && label != last {
			c.Err(fmt.Sprintf("%s: %s (%s)", current.Name, label, lcFormatDuration(c.now().Sub(started))))
		}
		last = label
		if !c.now().Before(deadline) {
			return nil, newErr("timeout", fmt.Sprintf("Timed out after %s; %s is still being resized (%s)", lcFormatDuration(time.Duration(timeoutS*float64(time.Second))), current.Name, label))
		}
		lcSleepUntil(c, deadline)
		boxes, err := pcListBoxes(api)
		if err != nil {
			return nil, err
		}
		next := pcBoxByID(boxes, box.ID)
		if next == nil {
			return nil, newErr("not_found", fmt.Sprintf("Box %s is gone", box.Name))
		}
		current = next
	}
}

func orBox(b, fallback *pcBox) *pcBox {
	if b != nil {
		return b
	}
	return fallback
}

func cmdBoxResize(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := lifecycleArg(a, 0, "the box", "box resize")
	if err != nil {
		return 0, err
	}
	diskGb, err := diskOptionOf(a)
	if err != nil {
		return 0, err
	}
	given := len(a.Args) > 1
	if !given && diskGb == nil {
		return 0, usageError("Give the size, --disk <GB>, or both. Usage: " + specByName["box resize"].Usage)
	}
	raw := ""
	if given {
		raw = jsLowerCase(jsTrim(a.Args[1]))
		if !contains(pcSizes, raw) {
			return 0, usageError(fmt.Sprintf("The size is one of small, medium, large, not \"%s\" (sizes only, never an instance type)", raw))
		}
	}
	timeoutS, err := timeoutSecondsOf(a, resizeWaitS)
	if err != nil {
		return 0, err
	}
	api, err := lifecycleApi(c, a)
	if err != nil {
		return 0, err
	}
	found, err := resolvePcBox(api, ref)
	if err != nil {
		return 0, err
	}
	sameSize := found.Size != nil && *found.Size == raw
	// Only the disk: the box stays up, so there is nothing to wait for or force.
	if !given || (sameSize && diskGb != nil) {
		if err := confirmOrRefuse(c, a, fmt.Sprintf("Grow %s's disk %s? It stays up; a disk never shrinks, and EBS allows one change to it every six hours.", found.Name, diskChange(found, *diskGb))); err != nil {
			return 0, err
		}
		grown, err := growDisk(api, found, *diskGb)
		if err != nil {
			return 0, err
		}
		if grown.AlreadyGb != nil {
			return emitBox(c, a, orBox(grown.Box, found), newObject().Set("grow", nil).Set("alreadyGb", grown.AlreadyGb),
				fmt.Sprintf("%s's disk is already %s GB; nothing to grow.", found.Name, jsTemplateText(grown.AlreadyGb)))
		}
		extra := newObject()
		if grown.Grow != nil {
			extra.Set("grow", grown.Grow)
		}
		return emitBox(c, a, orBox(grown.Box, found), extra,
			fmt.Sprintf("Growing %s's disk %s; it stays up, and `termag box list` shows the new size once it has grown.", found.Name, diskChange(found, *diskGb)))
	}
	if sameSize {
		return emitBox(c, a, found, newObject().Set("resized", false), fmt.Sprintf("%s is already %s.", found.Name, raw))
	}
	diskFirst := ""
	if diskGb != nil {
		diskFirst = fmt.Sprintf(" Its disk grows %s first (never smaller again, and once every six hours).", diskChange(found, *diskGb))
	}
	question := fmt.Sprintf("Resize %s to %s? It stops for two to three minutes, and anything running on it stops.%s", found.Name, raw, diskFirst)
	if found.State == "stopped" || found.State == "hibernated" {
		question = fmt.Sprintf("Resize %s to %s? It is %s, and stays stopped.%s", found.Name, raw, found.State, diskFirst)
	}
	if err := confirmOrRefuse(c, a, question); err != nil {
		return 0, err
	}
	// The disk first, with the box up: a refusal (EBS's six hours, say) stops here, before anything
	// stops. The resize waits for the grow before it stops the box.
	var grow json.RawMessage
	diskGrows := diskGb != nil
	if diskGb != nil {
		grown, err := growDisk(api, found, *diskGb)
		if err != nil {
			return 0, err
		}
		grow = grown.Grow
		if grown.AlreadyGb != nil {
			diskGrows = false
		}
	}
	type resized struct {
		Box    *pcBox          `json:"box"`
		Resize json.RawMessage `json:"resize"`
	}
	send := func(force bool) (*resized, error) {
		body := newObject().Set("size", raw)
		if force {
			body.Set("force", true)
		}
		var res resized
		err := api.Request(context.Background(), "POST", "/boxes/"+enc(found.ID)+"/resize", body, &res)
		return &res, err
	}
	res, err := send(a.Bool("force"))
	if err != nil {
		// Something is running on it: say what, and resize anyway only when told to.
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
					c.Err(fmt.Sprintf("  %s: %s", found.Name, reason))
				}
			}
			if !c.Confirm(fmt.Sprintf("Resize %s anyway? [y/N] ", found.Name)) {
				return 0, newErr("failed", "Cancelled")
			}
		} else {
			return 0, &CliError{Code: "conflict", Message: ce.Message + " Pass --force to resize anyway.", Status: ce.Status, Body: ce.Body, RawBody: ce.RawBody}
		}
		if res, err = send(true); err != nil {
			return 0, err
		}
	}
	box := orBox(res.Box, found)
	withGrow := func(o *Object) *Object {
		if diskGb != nil && grow != nil {
			o.Set("grow", grow)
		}
		return o
	}
	if !a.Bool("wait") {
		what := fmt.Sprintf("Resizing %s to %s", box.Name, raw)
		if diskGrows {
			what = fmt.Sprintf("Growing %s's disk %s, then resizing it to %s", found.Name, diskChange(found, *diskGb), raw)
		}
		extra := newObject()
		if res.Resize != nil {
			extra.Set("resize", res.Resize)
		}
		return emitBox(c, a, box, withGrow(extra), what+"; `termag box list` shows when it is done, or run with --wait.")
	}
	if box, err = waitForResize(c, api, box, timeoutS, a.JSON); err != nil {
		return 0, err
	}
	extra := newObject()
	if r, ok := box.raw.Get("resize"); ok {
		extra.Set("resize", r)
	}
	r := box.Resize
	if r != nil && r.Phase != nil && *r.Phase == "failed" {
		if a.JSON {
			o := newObject().Set("box", box)
			if v, ok := extra.Get("resize"); ok {
				o.Set("resize", v)
			}
			c.Out(JSONText(o))
		}
		why := "no reason given"
		if r.Error != nil {
			why = *r.Error
		}
		return 0, newErr("failed", fmt.Sprintf("Resizing %s failed: %s", box.Name, why))
	}
	size := raw
	if box.Size != nil {
		size = *box.Size
	}
	itype := "type unknown"
	if box.InstanceType != nil {
		itype = *box.InstanceType
	}
	text := fmt.Sprintf("%s is now %s (%s) and running.", box.Name, size, itype)
	if r != nil && r.Phase != nil && *r.Phase == "stopped" {
		text = fmt.Sprintf("%s is now %s (%s) and stopped; `termag box start %s` starts it.", box.Name, size, itype, box.Name)
	}
	return emitBox(c, a, box, withGrow(extra), text)
}

// projectRefCheck is parseProjectRef: <box>/<project>, both parts non-empty.
func projectRefCheck(ref string) (box, project string, err error) {
	parts := strings.Split(ref, "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return "", "", usageError(fmt.Sprintf("\"%s\" is not a project; name one as <box>/<project>", ref))
	}
	return parts[0], parts[1], nil
}

func cmdProjectRename(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := lifecycleArg(a, 0, "<box>/<project>", "project rename")
	if err != nil {
		return 0, err
	}
	newName, err := lifecycleArg(a, 1, "the new name", "project rename")
	if err != nil {
		return 0, err
	}
	if strings.Contains(newName, "/") {
		box, project, err := projectRefCheck(newName)
		if err != nil {
			return 0, err
		}
		from, _, err := projectRefCheck(ref)
		if err != nil {
			return 0, err
		}
		if box != from {
			return 0, usageError("A project stays on its box; give just the new name")
		}
		newName = project
	}
	if err := pcCheckName(newName, "project"); err != nil {
		return 0, err
	}
	api, err := lifecycleApi(c, a)
	if err != nil {
		return 0, err
	}
	project, err := previewResolveProject(api, ref)
	if err != nil {
		return 0, err
	}
	var res struct {
		Project json.RawMessage `json:"project"`
	}
	if err := api.Request(context.Background(), "POST", "/projects/"+enc(project.ID)+"/rename", map[string]string{"name": newName}, &res); err != nil {
		return 0, err
	}
	// Node reads res.project.ref before it prints either form, so an answer without a project
	// is exit 1 with nothing on stdout (a TypeError there; this line here).
	renamed := atVal{res.Project}.obj()
	if renamed == nil {
		return 0, newErr("failed", fmt.Sprintf("Renamed %s, but the orchestrator's answer has no project; `termag project list` shows it", project.Ref))
	}
	// emitProject: { project, renamedFrom } under --json, the project as sent.
	if a.JSON {
		c.Out(jsJSONText(newObject().Set("project", res.Project).Set("renamedFrom", project.Ref)))
		return ExitOK, nil
	}
	c.Out(fmt.Sprintf("Renamed %s to %s.", project.Ref, atField(renamed, "ref").text()))
	return ExitOK, nil
}

func cmdProjectArchive(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := lifecycleArg(a, 0, "<box>/<project>", "project archive")
	if err != nil {
		return 0, err
	}
	api, err := lifecycleApi(c, a)
	if err != nil {
		return 0, err
	}
	project, err := previewResolveProject(api, ref)
	if err != nil {
		return 0, err
	}
	if err := confirmOrRefuse(c, a, fmt.Sprintf("Archive %s?", project.Ref)); err != nil {
		return 0, err
	}
	if err := api.Request(context.Background(), "POST", "/projects/"+enc(project.ID)+"/archive", nil, nil); err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(JSONText(newObject().Set("project", newObject().Set("id", project.ID).Set("ref", project.Ref)).Set("archived", true)))
	} else {
		c.Out(fmt.Sprintf("Archived %s.", project.Ref))
	}
	return ExitOK, nil
}
