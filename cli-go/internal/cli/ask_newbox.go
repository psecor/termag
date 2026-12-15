package cli

import (
	"fmt"
	"math"
	"strconv"
	"strings"
)

// `termag ask --new-box` (ask.ts newBoxOptions, makeAskBox): the box and the project made for the
// ask, with if-not-exists semantics, before it is sent. The box and the project come from
// pcOnNewBox, project create --new-box's own, with the ask's three differences: termag setup is
// always on (a box with it off answers an ask 409 setup_disabled), a box already there and stopped
// is left for the ask to wake when the project is already on it, and a refusal says to retry the ask.

// askNewBox is --new-box and what goes with it, checked before anything is asked of the orchestrator.
type askNewBox struct {
	box, project, repo string
	size               string
	disk               *float64
	froms              []string
	environment        string
}

// askMadeBox: madeBox when this ask made the box (the thread records it as its own), and a new
// multi-repo project's checkouts, in --from order.
type askMadeBox struct {
	madeBox bool
	repos   []string
}

// askNewBoxOptions is newBoxOptions; nil without --new-box.
func askNewBoxOptions(a *ParsedArgs, target string, hasThread bool) (*askNewBox, error) {
	var rawFroms []string
	if l, ok := a.Lists["from"]; ok {
		rawFroms = l
	} else if v, ok := a.Options["from"]; ok {
		rawFroms = []string{v.Str}
	}
	if !a.Bool("new-box") {
		if a.Has("size") || a.Has("disk") || len(rawFroms) > 0 || a.Has("environment") {
			return nil, usageError("--size, --disk, --from and --environment go with --new-box, which makes the box and the project")
		}
		return nil, nil
	}
	if hasThread {
		return nil, usageError("--new-box starts a thread; a --thread follow-up goes to the box its thread is on")
	}
	if strings.Contains(target, "@") {
		return nil, usageError("--new-box makes a project, <box>/<project>[:<repo>], and asks its main; leave out @<workstream>")
	}
	ref, repo, _ := strings.Cut(target, ":")
	if i := strings.Index(repo, ":"); i >= 0 {
		repo = repo[:i] // target.split(':')[1]
	}
	box, project, _ := strings.Cut(ref, "/")
	if i := strings.Index(project, "/"); i >= 0 {
		project = project[:i]
	}
	l := &askNewBox{box: box, project: project, repo: repo}
	for _, n := range [][2]string{{box, "box"}, {project, "project"}} {
		if err := pcCheckName(n[0], n[1]); err != nil {
			return nil, err
		}
	}
	if a.Has("size") {
		raw, _ := a.Str("size")
		l.size = jsLowerCase(jsTrim(raw))
		if !contains(pcSizes, l.size) {
			return nil, usageError("--size takes " + strings.Join(pcSizes, ", "))
		}
	}
	if a.Has("disk") {
		raw, _ := a.Str("disk")
		v := math.NaN()
		if t := jsTrim(raw); pcDiskRE.MatchString(t) {
			v, _ = strconv.ParseFloat(t, 64)
		}
		if !(v >= 50 && v <= 300) {
			return nil, usageError("--disk takes a whole number of GB from 50 to 300")
		}
		l.disk = &v
	}
	for _, f := range rawFroms {
		t := jsTrim(f)
		if t == "" {
			return nil, usageError("--from takes another project (<box>/<project>), a template name or a GitHub repository URL")
		}
		l.froms = append(l.froms, t)
	}
	if a.Has("environment") {
		raw, _ := a.Str("environment")
		l.environment = jsLowerCase(jsTrim(raw))
		if !pcEnvRE.MatchString(l.environment) {
			return nil, usageError("--environment takes an environment's name (lowercase letters, digits and -)")
		}
	}
	if l.environment != "" && len(l.froms) > 0 {
		return nil, usageError("--environment names the repositories itself; leave out --from")
	}
	return l, nil
}

// makeAskBox is makeAskBox: a project of the one --from, a multi-repo project of every --from,
// or an empty one with none, on a box made with createdFor: 'ask'.
// model is a Claude tier for the project's agent row, or "".
func makeAskBox(c *Ctx, api *Api, target string, l *askNewBox, a *ParsedArgs, model string) (askMadeBox, error) {
	timeoutS, has, err := askTimeoutSeconds(a)
	if err != nil {
		return askMadeBox{}, err
	}
	if !has {
		timeoutS = pcCreateWaitS
	}
	retry := "termag ask --new-box"
	for _, f := range l.froms {
		retry += " --from " + f
	}
	if l.environment != "" {
		retry += " --environment " + l.environment
	}
	retry += " " + target + " -"
	on := true
	o := &pcOptions{
		box: l.box, project: l.project, agent: "claude", environment: l.environment, model: model, size: l.size, disk: l.disk,
		setup: &on, newBox: true, ifNotExists: true, forAsk: true, timeoutS: timeoutS,
		setupOverride: fmt.Sprintf("an ask needs termag setup, so %s has it on", l.box), startParked: true, retry: retry,
	}
	// An ask runs its checkouts without asking: a new project from an environment is pinned to them (pcEnsureProject).
	in := &pcInput{name: l.project, agent: "claude", environment: l.environment, forAsk: true, model: model}
	if len(l.froms) > 0 {
		in.from = l.froms[0]
	}
	if len(l.froms) > 1 {
		in.froms = l.froms
	}
	made, _, r, err := pcOnNewBox(c, api, o, in, a.JSON)
	if err != nil {
		return askMadeBox{}, err
	}
	out := askMadeBox{madeBox: made.created}
	for _, x := range r.repos {
		out.repos = append(out.repos, x.Name)
	}
	return out, nil
}
