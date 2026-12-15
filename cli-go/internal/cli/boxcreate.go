package cli

import (
	"fmt"
	"math"
	"strconv"
)

// `termag box create` (cli/src/lifecycle.ts cmdBoxCreate): POST /boxes, or with --if-not-exists the
// box of that name, then with --wait the wait for its agent. It shares ensureBox, the wait and the
// size, disk and setup lines with project create --new-box (projectcreate.go). Under --json the box
// is printed as the orchestrator sent it.

func init() { register("box create", cmdBoxCreate) }

// diskOptionOf is lifecycle.ts's diskOption: a whole number of GB from 50 to 300; nil without --disk.
func diskOptionOf(a *ParsedArgs) (*float64, error) {
	if !a.Has("disk") {
		return nil, nil
	}
	raw, _ := a.Str("disk")
	v := math.NaN()
	if t := jsTrim(raw); pcDiskRE.MatchString(t) {
		v, _ = strconv.ParseFloat(t, 64)
	}
	if !(v >= 50 && v <= 300) {
		return nil, usageError("--disk takes a whole number of GB from 50 to 300")
	}
	return &v, nil
}

func cmdBoxCreate(c *Ctx, a *ParsedArgs) (int, error) {
	name, err := lifecycleArg(a, 0, "the box name", "box create")
	if err != nil {
		return 0, err
	}
	o := &pcOptions{}
	if err := boxNameCheck(name); err != nil {
		return 0, err
	}
	if a.Has("size") {
		raw, _ := a.Str("size")
		o.size = jsLowerCase(jsTrim(raw))
		if !contains(pcSizes, o.size) {
			return 0, usageError("--size takes small, medium, large")
		}
	}
	if o.disk, err = diskOptionOf(a); err != nil {
		return 0, err
	}
	if a.Bool("setup") && a.Bool("no-setup") {
		return 0, usageError("--setup and --no-setup contradict each other")
	}
	if a.Bool("setup") || a.Bool("no-setup") {
		v := a.Bool("setup")
		o.setup = &v
	}
	in := &pcInput{forAsk: a.Bool("for-ask"), minimal: a.Bool("minimal")}
	if a.Has("from") {
		raw, _ := a.Str("from")
		if in.from = jsTrim(raw); in.from == "" {
			return 0, usageError("--from takes a GitHub repository URL")
		}
	}
	timeoutS, err := timeoutSecondsOf(a, pcCreateWaitS)
	if err != nil {
		return 0, err
	}
	api, err := lifecycleApi(c, a)
	if err != nil {
		return 0, err
	}
	if in.forAsk {
		c.Err(pcForAsk)
	}
	made, err := pcEnsureBox(api, name, a.Bool("if-not-exists"), o, in)
	if err != nil {
		return 0, err
	}
	for _, w := range made.warnings {
		c.Err("termag: warning: " + w)
	}
	pcStateSetup(c, made, o.setup, "")
	wait := a.Bool("wait")
	box := made.box
	if wait {
		if box, err = pcWaitForRunning(c, api, made.box, timeoutS, a.JSON); err != nil {
			return 0, err
		}
	}
	pcStateDiskAt(c, made, box, o.disk, wait || box.State == "running")
	sizeText := box.specText()
	sized := ""
	if sizeText != "" {
		sized = ", " + sizeText
	}
	flavorWord := ""
	if box.Flavor != nil && *box.Flavor == "minimal" {
		flavorWord = "minimal "
	}
	off := ""
	if box.setupOff() {
		off = ", termag setup off"
	}
	var text string
	switch {
	case !made.created:
		text = fmt.Sprintf("Box %s already exists (%s%s%s).", box.Name, box.State, sized, off)
	case wait:
		inner := ""
		if sizeText != "" {
			inner = " (" + sizeText + off + ")"
		} else if off != "" {
			inner = " (" + off[2:] + ")"
		}
		text = fmt.Sprintf("Created %sbox %s%s; it is running.", flavorWord, box.Name, inner)
	case box.State == "running":
		text = fmt.Sprintf("Created %sbox %s (running%s%s).", flavorWord, box.Name, sized, off)
	default:
		text = fmt.Sprintf("Creating %sbox %s (%s%s%s); `termag box create %s --wait --if-not-exists` waits for it.", flavorWord, box.Name, box.State, sized, off, box.Name)
	}
	if made.created && off != "" && !(made.repoSetup != nil && made.repoSetup.Applied) {
		text += " " + pcSetupOff
	}
	extra := newObject().Set("created", made.created)
	if made.claimed != nil { // JSON.stringify drops an undefined claimed (an orchestrator that doesn't send it)
		extra.Set("claimed", *made.claimed)
	}
	return emitBox(c, a, box, extra, text)
}

// boxNameCheck is box create's boxRef then checkName.
func boxNameCheck(name string) error {
	if err := boxRefCheck(name); err != nil {
		return err
	}
	return pcCheckName(name, "box")
}

// boxRefCheck is lifecycle.ts's boxRef: a slash names a project.
func boxRefCheck(ref string) error {
	for _, r := range ref {
		if r == '/' {
			return usageError(fmt.Sprintf("\"%s\" names a project; a box is named without a slash", ref))
		}
	}
	return nil
}
