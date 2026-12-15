package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
	"golang.org/x/text/transform"
)

// `termag project create` (cli/src/lifecycle.ts cmdProjectCreate): a project on an existing box,
// or with --new-box on a box made for it (ensureBox, projectOnNewBox), with --model, --effort,
// --from, --environment and --if-not-exists as Node has them. Under --json the box and the project
// are printed as the orchestrator sent them. `box create` (boxcreate.go) shares pcEnsureBox, the
// wait and the disk and setup lines; `ask --new-box` (ask_newbox.go) shares pcOnNewBox, as it
// shares projectOnNewBox in Node.

const (
	pcTimeout     = 60 * time.Second
	pcCreateWaitS = 20 * 60
	pcSetupOff    = "termag delivers no skills, agent config or credentials there: set the box up yourself."
	pcForAsk      = "termag: --for-ask is deprecated: `termag ask --new-box <box>/<project> <prompt|->` makes the box and the project for an ask, and asks, in one command"
)

func init() { register("project create", cmdProjectCreate) }

var (
	pcNameRE      = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	pcEnvRE       = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)
	pcDiskRE      = regexp.MustCompile(`^[0-9]+$`)
	pcFireworksRE = regexp.MustCompile(`^fireworks(?::[A-Za-z0-9._/-]{1,200})?$`)
	pcCodexIDRE   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$`)
	pcNotConnRE   = regexp.MustCompile(`(?i)agent is not connected`)
	pcSizes       = []string{"small", "medium", "large"}
	pcEfforts     = []string{"low", "medium", "high", "xhigh", "max"}
)

// jsLowerCase is String#toLowerCase: Unicode's full lowercasing with its context rules, as
// x/text/cases does for the root locale. İ lowers to i plus a combining dot, and a word-final Σ
// to ς (Final_Sigma), where Go's strings.ToLower gives σ. A Caser holds state, so one per call.
// Caser.String feeds the transform in ~128-byte chunks and Final_Sigma needs the rune after the
// sigma: a word-final Σ at a chunk edge came out σ. One Transform call with the whole string and
// room to spare keeps the context whole.
func jsLowerCase(s string) string {
	for n := len(s) + len(s)/2 + 16; ; n *= 2 {
		c := cases.Lower(language.Und)
		dst := make([]byte, n)
		nDst, nSrc, err := c.Transform(dst, []byte(s), true)
		if err == nil && nSrc == len(s) {
			return string(dst[:nDst])
		}
		if err != transform.ErrShortDst {
			// cases.Lower cannot fail on any input; this is unreachable in practice.
			return strings.ToLower(s)
		}
	}
}

// asciiLower lowers A-Z only: a /…/i regex's case folding for an ASCII prefix (fireworks, codex:),
// where JS's non-unicode /i does not fold Kelvin's K to k. A value compared after toLowerCase()
// takes jsLowerCase, which does (HAIKU with U+212A is haiku in Node).
func asciiLower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + 32
		}
	}
	return string(b)
}

func hasPrefixFold(s, prefix string) bool {
	return len(s) >= len(prefix) && asciiLower(s[:len(prefix)]) == prefix
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

// pcBox is a box as the orchestrator sends it: the fields read here, and the object as sent.
type pcBox struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	State          string   `json:"state"`
	AgentConnected bool     `json:"agentConnected"`
	Error          *string  `json:"error"`
	Size           *string  `json:"size"`
	InstanceType   *string  `json:"instanceType"`
	DiskGiB        *float64 `json:"diskGiB"`
	SetupEnabled   *bool    `json:"setupEnabled"`
	Flavor         *string  `json:"flavor"`
	Resize         *struct {
		Phase   *string `json:"phase"`
		Running bool    `json:"running"`
		Error   *string `json:"error"`
	} `json:"resize"`
	raw *Object
}

func (b *pcBox) UnmarshalJSON(data []byte) error {
	type plain pcBox
	var p plain
	if err := json.Unmarshal(data, &p); err != nil {
		return err
	}
	*b = pcBox(p)
	b.raw = newObject()
	return b.raw.UnmarshalJSON(data)
}

func (b pcBox) MarshalJSON() ([]byte, error) {
	if b.raw == nil {
		return []byte("null"), nil
	}
	return b.raw.MarshalJSON()
}

func (b *pcBox) setupOff() bool { return b.SetupEnabled != nil && !*b.SetupEnabled }

// specText is commands.ts's boxSpecText: `large, 200 GB disk`, or "" when neither is known.
func (b *pcBox) specText() string {
	var parts []string
	if b.Size != nil && *b.Size != "" {
		size := *b.Size
		if requirementsRE.MatchString(size) {
			if b.InstanceType != nil {
				size = *b.InstanceType
			} else {
				size = requirementsText(size)
			}
		}
		if size != "" {
			parts = append(parts, size)
		}
	}
	if b.DiskGiB != nil && *b.DiskGiB != 0 {
		parts = append(parts, jsNumber(*b.DiskGiB)+" GB disk")
	}
	return strings.Join(parts, ", ")
}

type pcProject struct {
	ID       string  `json:"id"`
	Name     string  `json:"name"`
	Ref      string  `json:"ref"`
	Provider *string `json:"provider"`
	Box      struct {
		ID string `json:"id"`
	} `json:"box"`
	raw json.RawMessage
}

func (p *pcProject) UnmarshalJSON(data []byte) error {
	type plain pcProject
	var q plain
	if err := json.Unmarshal(data, &q); err != nil {
		return err
	}
	*p = pcProject(q)
	p.raw = append(json.RawMessage(nil), data...)
	return nil
}

func (p pcProject) MarshalJSON() ([]byte, error) {
	if p.raw == nil {
		return []byte("null"), nil
	}
	return p.raw, nil
}

func pcListBoxes(api *Api) ([]pcBox, error) {
	var res struct {
		Boxes []pcBox `json:"boxes"`
	}
	err := api.Request(context.Background(), "GET", "/boxes", nil, &res)
	return res.Boxes, err
}

func pcListProjects(api *Api) ([]pcProject, error) {
	var res struct {
		Projects []pcProject `json:"projects"`
	}
	err := api.Request(context.Background(), "GET", "/projects", nil, &res)
	return res.Projects, err
}

func pcBoxNamed(boxes []pcBox, name string) *pcBox {
	for i := range boxes {
		if boxes[i].Name == name {
			return &boxes[i]
		}
	}
	return nil
}

func pcBoxByID(boxes []pcBox, id string) *pcBox {
	for i := range boxes {
		if boxes[i].ID == id {
			return &boxes[i]
		}
	}
	return nil
}

// pcProjectOn is projectIn: the project of that name on the box, or nil.
func pcProjectOn(api *Api, box *pcBox, name string) (*pcProject, error) {
	projects, err := pcListProjects(api)
	if err != nil {
		return nil, err
	}
	for i := range projects {
		if projects[i].Box.ID == box.ID && projects[i].Name == name {
			return &projects[i], nil
		}
	}
	return nil, nil
}

func pcCheckName(name, kind string) error {
	if !pcNameRE.MatchString(name) {
		return usageError(fmt.Sprintf("\"%s\" is not a valid %s name (letters, digits, - and _ only)", name, kind))
	}
	return nil
}

// pcOptions is project create's options, checked in Node's order.
type pcOptions struct {
	box, project, agent, from, environment, model, effort, size string
	disk                                                        *float64
	setup                                                       *bool
	newBox, ifNotExists, forAsk                                 bool
	timeoutS                                                    float64
	// ask --new-box's (askNewBox): the --setup line it replaces, a box already there and stopped is
	// left for the ask to wake when the project is on it, and the command a refusal says to retry with.
	setupOverride, retry string
	startParked          bool
}

func pcParse(a *ParsedArgs) (*pcOptions, error) {
	o := &pcOptions{}
	usage := specByName["project create"].Usage
	if len(a.Args) == 0 || a.Args[0] == "" {
		return nil, usageError("Missing <box>/<name>. Usage: " + usage)
	}
	ref := a.Args[0]
	parts := strings.Split(ref, "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return nil, usageError(fmt.Sprintf("\"%s\" is not a project; name one as <box>/<project>", ref))
	}
	o.box, o.project = parts[0], parts[1]
	if err := pcCheckName(o.project, "project"); err != nil {
		return nil, err
	}
	agent, ok := a.Str("agent")
	if !ok || agent == "" {
		return nil, usageError("--agent is required. Usage: " + usage)
	}
	o.agent = agent
	if a.Has("from") {
		raw, _ := a.Str("from")
		if o.from = jsTrim(raw); o.from == "" {
			return nil, usageError("--from takes a template name or a GitHub repository URL")
		}
	}
	if a.Has("environment") {
		raw, _ := a.Str("environment")
		o.environment = jsLowerCase(jsTrim(raw))
		if !pcEnvRE.MatchString(o.environment) {
			return nil, usageError("--environment takes an environment's name (lowercase letters, digits and -)")
		}
	}
	if o.environment != "" && o.from != "" {
		return nil, usageError("--environment names the repositories itself; leave out --from")
	}
	o.newBox = a.Bool("new-box")
	if !o.newBox {
		switch {
		case a.Has("timeout"):
			return nil, usageError("--timeout goes with --new-box, which waits for the box")
		case a.Has("size"):
			return nil, usageError("--size goes with --new-box; an existing box keeps its size")
		case a.Has("setup"):
			return nil, usageError("--setup goes with --new-box; an existing box keeps the termag setup it was launched with")
		case a.Has("no-setup"):
			return nil, usageError("--no-setup goes with --new-box; an existing box keeps the termag setup it was launched with")
		case a.Has("disk"):
			return nil, usageError("--disk goes with --new-box; an existing box keeps its disk")
		}
	}
	if a.Has("size") {
		raw, _ := a.Str("size")
		o.size = jsLowerCase(jsTrim(raw))
		if !contains(pcSizes, o.size) {
			return nil, usageError("--size takes small, medium, large")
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
		o.disk = &v
	}
	if a.Bool("setup") && a.Bool("no-setup") {
		return nil, usageError("--setup and --no-setup contradict each other")
	}
	if a.Bool("setup") || a.Bool("no-setup") {
		v := a.Bool("setup")
		o.setup = &v
	}
	if o.newBox {
		if err := pcCheckName(o.box, "box"); err != nil {
			return nil, err
		}
	}
	t, err := timeoutSecondsOf(a, pcCreateWaitS)
	if err != nil {
		return nil, err
	}
	o.timeoutS = t
	o.ifNotExists = a.Bool("if-not-exists")
	o.forAsk = a.Bool("for-ask")
	return o, nil
}

func isFireworksModel(m string) bool {
	return strings.HasPrefix(m, "fireworks") && (len(m) == len("fireworks") || m[len("fireworks")] == ':')
}

// pcModelOption is projectModelOption: a Claude tier, fireworks[:<model>] or codex:<model>.
func pcModelOption(a *ParsedArgs, agent string) (string, error) {
	if !a.Has("model") {
		return "", nil
	}
	raw, _ := a.Str("model")
	value := jsTrim(raw)
	if hasPrefixFold(value, "fireworks") && (len(value) == 9 || value[9] == ':') {
		fw := "fireworks" + value[9:]
		if !pcFireworksRE.MatchString(fw) || fw == "fireworks:" {
			return "", usageError("--model fireworks:<model> names a Fireworks model, e.g. fireworks:kimi-k3 (termag models lists yours)")
		}
		if !contains([]string{"claude", "claude-chat", "pi"}, agent) {
			return "", usageError(fmt.Sprintf("--model %s runs on Fireworks, and %s can't; use --agent claude, claude-chat, pi", fw, agent))
		}
		return fw, nil
	}
	if hasPrefixFold(value, "codex:") {
		id := value[6:]
		if !pcCodexIDRE.MatchString(id) {
			return "", usageError("--model codex:<model> names one of Codex's GPT models, e.g. codex:gpt-6.2-sol (termag models lists them)")
		}
		if !contains([]string{"claude-chat", "codex-chat"}, agent) {
			return "", usageError(fmt.Sprintf("--model codex:%s runs in the chat; use --agent claude-chat or codex-chat", id))
		}
		return "codex:" + id, nil
	}
	lower := jsLowerCase(value)
	if !contains([]string{"opus", "sonnet", "haiku"}, lower) {
		return "", usageError("--model takes opus, sonnet, haiku, fireworks:<model> for a Fireworks model, or codex:<model> for a GPT model (termag models lists yours)")
	}
	if !contains([]string{"claude", "claude-chat"}, agent) {
		return "", usageError(fmt.Sprintf("--model picks a Claude model, and %s is not Claude Code; leave it out, or use --agent claude", agent))
	}
	return lower, nil
}

// pcEffortOption is effort.ts's effortOption.
func pcEffortOption(a *ParsedArgs) (string, error) {
	if !a.Has("effort") {
		return "", nil
	}
	raw, _ := a.Str("effort")
	value := jsLowerCase(jsTrim(raw))
	if contains(pcEfforts, value) || value == "default" {
		return value, nil
	}
	return "", usageError("--effort takes low, medium, high, xhigh, max, or default")
}

type pcCheckout struct {
	Repo   string `json:"repo"`
	Branch string `json:"branch,omitempty"`
}

// pcInput is ProjectInput; envRepos is pinned once, on the first create that makes the project.
type pcInput struct {
	// from is the one --from (or the first); froms every --from when there are two or more, a multi-repo project.
	name, agent, from, environment, model, effort string
	froms                                         []string
	forAsk, minimal                               bool
	envRepos                                      []pcCheckout
	pinned                                        bool
}

type pcCreated struct {
	project  *pcProject
	created  bool
	repoURL  *string
	restored bool
	repos    []struct {
		Name string `json:"name"`
	}
	warnings []string
}

// setFrom is the body's from: a string for one source, the list for a multi-repo project's.
func (in *pcInput) setFrom(body *Object) {
	if len(in.froms) > 1 {
		body.Set("from", in.froms)
	} else if in.from != "" {
		body.Set("from", in.from)
	}
}

// pcPinEnvironment is pinEnvironment: the environment's checkouts now, said on stderr.
func pcPinEnvironment(c *Ctx, api *Api, name string) ([]pcCheckout, error) {
	var res struct {
		Repos []struct {
			Repo   string  `json:"repo"`
			Branch *string `json:"branch"`
		} `json:"repos"`
	}
	if err := api.Request(context.Background(), "GET", "/environments/"+encodeURIComponent(name)+"/resolved", nil, &res); err != nil {
		var ce *CliError
		if errors.As(err, &ce) && ce.Code == "not_found" {
			return nil, newErr("not_found", fmt.Sprintf("There is no environment named \"%s\"", name))
		}
		return nil, err
	}
	out := []pcCheckout{}
	var said []string
	for _, r := range res.Repos {
		co := pcCheckout{Repo: r.Repo}
		if r.Branch != nil && *r.Branch != "" {
			co.Branch = *r.Branch
			said = append(said, r.Repo+" at "+co.Branch)
		} else {
			said = append(said, r.Repo)
		}
		out = append(out, co)
	}
	if len(out) > 0 {
		c.Err(fmt.Sprintf("termag: %s runs %s", name, strings.Join(said, ", ")))
	}
	return out, nil
}

// jsonState reads a field that may be absent (undefined), null or a string.
func jsonState(raw json.RawMessage) (present bool, value *string) {
	if raw == nil {
		return false, nil
	}
	var s *string
	_ = json.Unmarshal(raw, &s)
	return true, s
}

func orDefault(s *string) string {
	if s == nil {
		return "the default"
	}
	return *s
}

// pcEnsureProject is ensureProject: POST /projects, or with --if-not-exists the one there.
func pcEnsureProject(c *Ctx, api *Api, box *pcBox, in *pcInput, ifNotExists bool) (*pcCreated, error) {
	if ifNotExists {
		found, err := pcProjectOn(api, box, in.name)
		if err != nil {
			return nil, err
		}
		if found != nil {
			return &pcCreated{project: found}, nil
		}
	}
	if in.environment != "" && !in.pinned {
		repos, err := pcPinEnvironment(c, api, in.environment)
		if err != nil {
			return nil, err
		}
		in.envRepos, in.pinned = repos, true
	}
	body := newObject().Set("boxId", box.ID).Set("name", in.name).Set("agent", in.agent)
	in.setFrom(body)
	if in.environment != "" {
		body.Set("environment", in.environment)
		if in.pinned {
			body.Set("environmentRepos", in.envRepos)
		}
	}
	if in.forAsk {
		body.Set("createdFor", "ask")
	}
	if in.model != "" {
		body.Set("model", in.model)
	}
	if in.effort != "" {
		body.Set("effort", in.effort)
	}
	var res struct {
		Project  *pcProject `json:"project"`
		RepoURL  *string    `json:"repoUrl"`
		Restored *bool      `json:"restored"`
		Repos    []struct {
			Name string `json:"name"`
		} `json:"repos"`
		Warnings      []string        `json:"warnings"`
		Model         json.RawMessage `json:"model"`
		ModelIgnored  string          `json:"modelIgnored"`
		Effort        json.RawMessage `json:"effort"`
		EffortIgnored string          `json:"effortIgnored"`
	}
	if err := api.Request(context.Background(), "POST", "/projects", body, &res); err != nil {
		var ce *CliError
		if !errors.As(err, &ce) || ce.Code != "conflict" || !ifNotExists {
			return nil, err
		}
		raced, lerr := pcProjectOn(api, box, in.name)
		if lerr != nil {
			return nil, lerr
		}
		if raced == nil {
			return nil, err
		}
		return &pcCreated{project: raced}, nil
	}
	if res.Project == nil {
		// Made, then gone before the orchestrator read it back ({ project: null }). Node throws a
		// TypeError on project.ref there (exit 1; under --new-box --json it prints project: null and
		// exits 0); Go exits 1 on every path, saying so, rather than report a creation it can't name.
		return nil, newErr("failed", fmt.Sprintf("%s/%s was removed while it was being created; run `termag project list`", box.Name, in.name))
	}
	restored := res.Restored != nil && *res.Restored
	ref := res.Project.Ref
	var warnings []string
	warnings = append(warnings, res.Warnings...)
	if in.model != "" {
		hasModel, model := jsonState(res.Model)
		applied := model != nil && *model == in.model ||
			(isFireworksModel(in.model) && model != nil && isFireworksModel(*model) && !restored)
		if !applied {
			switch {
			case restored && hasModel:
				warnings = append(warnings, fmt.Sprintf("%s was restored from the archive and keeps its model (%s); --model %s applies only to a new project", ref, orDefault(model), in.model))
			case res.ModelIgnored != "":
				warnings = append(warnings, fmt.Sprintf("--model %s was ignored: %s; %s starts on its default model", in.model, res.ModelIgnored, ref))
			case !hasModel:
				warnings = append(warnings, fmt.Sprintf("the orchestrator ignored --model %s (it predates it); %s starts on its default model", in.model, ref))
			default:
				warnings = append(warnings, fmt.Sprintf("%s was restored from the archive and keeps its model (%s); --model %s applies only to a new project", ref, orDefault(model), in.model))
			}
		}
	}
	if in.effort != "" {
		hasEffort, effort := jsonState(res.Effort)
		switch {
		case restored && in.effort == "default":
			if effort != nil && *effort != "" {
				warnings = append(warnings, fmt.Sprintf("%s was restored from the archive and keeps its effort (%s); --effort default applies only to a new project", ref, *effort))
			}
		case restored && hasEffort:
			if effort == nil || *effort != in.effort {
				warnings = append(warnings, fmt.Sprintf("%s was restored from the archive and keeps its effort (%s); --effort %s applies only to a new project", ref, orDefault(effort), in.effort))
			}
		case res.EffortIgnored != "":
			warnings = append(warnings, fmt.Sprintf("--effort %s was ignored: %s", in.effort, res.EffortIgnored))
		case !hasEffort && in.effort != "default":
			warnings = append(warnings, fmt.Sprintf("--effort %s was ignored: the orchestrator predates it; it runs at the default effort", in.effort))
		}
	}
	return &pcCreated{project: res.Project, created: true, repoURL: res.RepoURL, restored: restored, repos: res.Repos, warnings: warnings}, nil
}

// pcWarnUnusedFrom is warnUnusedFrom: the create's warnings not said yet, and a --from not taken.
func pcWarnUnusedFrom(c *Ctx, from string, r *pcCreated, printed []string) {
	for _, w := range r.warnings {
		if !contains(printed, w) {
			c.Err("termag: warning: " + w)
		}
	}
	if from == "" || !r.created || truthy(r.repoURL) {
		return
	}
	if r.restored {
		c.Err(fmt.Sprintf("termag: %s was restored from the archive with its old directory; --from applies only to a new project.", r.project.Ref))
	} else {
		c.Err(fmt.Sprintf("termag: the orchestrator ignored --from (it predates it); %s starts empty.", r.project.Ref))
	}
}

func pcCreatedText(r *pcCreated, agent string) string {
	if !r.created {
		return fmt.Sprintf("%s already exists (%s).", r.project.Ref, strOr(r.project.Provider, "-"))
	}
	cloning := ""
	if len(r.repos) > 1 {
		var names []string
		for _, x := range r.repos {
			names = append(names, x.Name)
		}
		cloning = "; it clones " + strings.Join(names, ", ") + " first"
	} else if truthy(r.repoURL) {
		cloning = "; its agent pane clones " + *r.repoURL + " first"
	}
	return fmt.Sprintf("Created %s (%s)%s.", r.project.Ref, strOr(r.project.Provider, agent), cloning)
}

// pcMadeBox is MadeBox.
type pcMadeBox struct {
	box       *pcBox
	created   bool
	claimed   *bool
	pool      string
	warnings  []string
	repoSetup *struct {
		Repos   []string `json:"repos"`
		Applied bool     `json:"applied"`
	}
	disk *struct {
		RequestedGiB *float64 `json:"requestedGiB"`
		DiskGiB      *float64 `json:"diskGiB"`
		FloorKnown   bool     `json:"floorKnown"`
	}
}

var pcFalse = false

// pcEnsureBox is ensureBox: POST /boxes, or with --if-not-exists the box of that name unless it failed.
func pcEnsureBox(api *Api, name string, ifNotExists bool, o *pcOptions, in *pcInput) (*pcMadeBox, error) {
	existing := func() (*pcBox, error) {
		boxes, err := pcListBoxes(api)
		if err != nil {
			return nil, err
		}
		return pcBoxNamed(boxes, name), nil
	}
	if ifNotExists {
		found, err := existing()
		if err != nil {
			return nil, err
		}
		if found != nil && found.State != "failed" {
			return &pcMadeBox{box: found, claimed: &pcFalse}, nil
		}
	}
	body := newObject().Set("name", name)
	if o.size != "" {
		body.Set("size", o.size)
	}
	if o.disk != nil {
		body.Set("diskGiB", *o.disk)
	}
	in.setFrom(body)
	if in.environment != "" {
		body.Set("environment", in.environment)
	}
	if in.forAsk {
		body.Set("createdFor", "ask")
	}
	if o.setup != nil {
		body.Set("setupEnabled", *o.setup)
	}
	if in.from != "" {
		body.Set("useRepoSetup", true)
	}
	// box create --minimal: the lean Component=box-min image, bootstrapped by its owner.
	if in.minimal {
		body.Set("flavor", "minimal")
	}
	var res struct {
		Box       *pcBox   `json:"box"`
		Claimed   *bool    `json:"claimed"`
		Pool      string   `json:"pool"`
		Warnings  []string `json:"warnings"`
		RepoSetup *struct {
			Repos   []string `json:"repos"`
			Applied bool     `json:"applied"`
		} `json:"repoSetup"`
		Disk *struct {
			RequestedGiB *float64 `json:"requestedGiB"`
			DiskGiB      *float64 `json:"diskGiB"`
			FloorKnown   bool     `json:"floorKnown"`
		} `json:"disk"`
	}
	if err := api.Request(context.Background(), "POST", "/boxes", body, &res); err != nil {
		var ce *CliError
		if !errors.As(err, &ce) || ce.Code != "conflict" || !ifNotExists {
			return nil, err
		}
		raced, lerr := existing()
		if lerr != nil {
			return nil, lerr
		}
		if raced == nil {
			return nil, err
		}
		return &pcMadeBox{box: raced, claimed: &pcFalse}, nil
	}
	if res.Box == nil {
		// The box was terminated between the orchestrator accepting the create and reading it back
		// ({ box: null }). Node throws a TypeError on its fields there (exit 1, nothing on stdout);
		// Go exits 1 too, saying so, rather than report a box it can't name, or poll for one with
		// no id. As pcEnsureProject does for a project.
		return nil, newErr("failed", fmt.Sprintf("%s was removed while it was being created; run `termag box list`", name))
	}
	return &pcMadeBox{box: res.Box, created: true, claimed: res.Claimed, pool: res.Pool, warnings: res.Warnings, repoSetup: res.RepoSetup, disk: res.Disk}, nil
}

// pcStateDisk is stateDisk once the box launched: a disk under the image's floor is said.
func pcStateDisk(c *Ctx, made *pcMadeBox, box *pcBox, asked *float64) {
	pcStateDiskAt(c, made, box, asked, true)
}

// pcStateDiskAt is stateDisk: before the box launched (box create without --wait), a floor the
// orchestrator doesn't know yet is said as one the launch may still raise.
func pcStateDiskAt(c *Ctx, made *pcMadeBox, box *pcBox, asked *float64, launched bool) {
	if !made.created {
		return
	}
	var requested *float64
	if made.disk != nil && made.disk.RequestedGiB != nil {
		requested = made.disk.RequestedGiB
	} else {
		requested = asked
	}
	if requested == nil {
		return
	}
	got := *requested
	if made.disk != nil && made.disk.DiskGiB != nil {
		got = *made.disk.DiskGiB
	}
	if launched && box.DiskGiB != nil && *box.DiskGiB != 0 && *box.DiskGiB > got {
		got = *box.DiskGiB
	}
	what := "a " + jsNumber(*requested) + " GB disk"
	if asked != nil {
		what = "--disk " + jsNumber(*requested)
	}
	if got > *requested {
		c.Err(fmt.Sprintf("termag: %s is below the image's %s GB minimum; using %s GB", what, jsNumber(got), jsNumber(got)))
	} else if made.disk != nil && !made.disk.FloorKnown && !launched {
		c.Err(fmt.Sprintf("termag: %s may be raised to the image's minimum when the box launches; `termag box list` shows the disk it got", what))
	}
}

// pcStateSetup is stateSetup: a repository's setupEnabled is never applied silently. override
// replaces the --setup line, for a caller that turned it on itself (an ask).
func pcStateSetup(c *Ctx, made *pcMadeBox, asked *bool, override string) {
	rs := made.repoSetup
	if !made.created || rs == nil {
		return
	}
	verb := "says"
	if len(rs.Repos) > 1 {
		verb = "say"
	}
	where := fmt.Sprintf("%s's .termag/environment.json %s \"setupEnabled\": false", strings.Join(rs.Repos, ", "), verb)
	if rs.Applied {
		c.Err(fmt.Sprintf("termag: %s has termag setup off: %s; `--setup` turns it on. %s", made.box.Name, where, pcSetupOff))
	} else if override != "" {
		c.Err(fmt.Sprintf("termag: %s, but %s", where, override))
	} else if asked != nil && *asked {
		c.Err(fmt.Sprintf("termag: %s has termag setup on (--setup), though %s.", made.box.Name, where))
	}
}

// pcWaitForRunning is waitForRunning, keeping the box as sent for --json.
func pcWaitForRunning(c *Ctx, api *Api, box *pcBox, timeoutS float64, quiet bool) (*pcBox, error) {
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

// pcStartAndWait is startAndWait (box start --wait): let a box on its way down get there, start it,
// and wait for its agent, timeoutS for each of the two waits.
func pcStartAndWait(c *Ctx, api *Api, box *pcBox, timeoutS float64, quiet bool) (*pcBox, error) {
	var lb lifeBox
	if err := json.Unmarshal([]byte(CompactJSON(box)), &lb); err != nil {
		return nil, err
	}
	parked, err := lifeWaitUntilParked(c, api, &lb, c.now().Add(time.Duration(timeoutS*float64(time.Second))), quiet)
	if err != nil {
		return nil, err
	}
	started, _, err := lifeSendStart(api, parked)
	if err != nil {
		return nil, err
	}
	running, err := lifeWaitForRunning(c, api, started, timeoutS, quiet)
	if err != nil {
		return nil, err
	}
	var out pcBox
	if err := json.Unmarshal([]byte(CompactJSON(running)), &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// pcRelaunchFailed is relaunchFailed: a failed box a project waits on is relaunched by its Retry.
func pcRelaunchFailed(c *Ctx, api *Api, made *pcMadeBox, o *pcOptions, quiet bool) (*pcMadeBox, error) {
	waiting, err := pcProjectOn(api, made.box, o.project)
	if err != nil || waiting == nil {
		return made, err
	}
	if !quiet {
		c.Err(fmt.Sprintf("Box %s failed to launch; relaunching it with %s/%s.", made.box.Name, o.box, o.project))
	}
	body := newObject()
	if o.setup != nil {
		body.Set("setupEnabled", *o.setup)
	}
	var res struct {
		Project struct {
			Box struct {
				ID string `json:"id"`
			} `json:"box"`
		} `json:"project"`
	}
	if err := api.Request(context.Background(), "POST", "/projects/"+encodeURIComponent(waiting.ID)+"/clone/retry", body, &res); err != nil {
		return nil, err
	}
	boxes, err := pcListBoxes(api)
	if err != nil {
		return nil, err
	}
	fresh := pcBoxByID(boxes, res.Project.Box.ID)
	if fresh == nil {
		return nil, newErr("not_found", fmt.Sprintf("Box %s was relaunched, but the new box is not listed yet; run the command again", made.box.Name))
	}
	return &pcMadeBox{box: fresh, created: true, claimed: &pcFalse}, nil
}

// pcOnNewBox is projectOnNewBox for project create: the box, and the project once it can be made.
func pcOnNewBox(c *Ctx, api *Api, o *pcOptions, in *pcInput, quiet bool) (*pcMadeBox, *pcBox, *pcCreated, error) {
	made, err := pcEnsureBox(api, o.box, o.ifNotExists, o, in)
	if err != nil {
		return nil, nil, nil, err
	}
	for _, w := range made.warnings {
		c.Err("termag: warning: " + w)
	}
	pcStateSetup(c, made, o.setup, o.setupOverride)
	if made.box.State == "failed" && o.ifNotExists {
		if made, err = pcRelaunchFailed(c, api, made, o, quiet); err != nil {
			return nil, nil, nil, err
		}
	}
	if !quiet {
		if made.created {
			sized := ""
			if t := made.box.specText(); t != "" {
				sized = " (" + t + ")"
			}
			off := ""
			if made.box.setupOff() {
				off = " with termag setup off"
			}
			claim := ""
			if made.claimed != nil && *made.claimed {
				claim = " (a warm box, ready now)"
				if made.pool == "environment" {
					claim = fmt.Sprintf(" (from %s's pool: its setup already ran, starting now)", in.environment)
				}
			}
			c.Err(fmt.Sprintf("Created box %s%s%s%s; %s/%s is set up on it once it is running.", made.box.Name, sized, off, claim, o.box, o.project))
		} else {
			c.Err(fmt.Sprintf("Using the existing box %s (%s).", made.box.Name, made.box.State))
		}
	}
	refused := func(err error, boxName, state string) error {
		var ce *CliError
		if !errors.As(err, &ce) {
			return err
		}
		retry := o.retry
		if retry == "" {
			retry = fmt.Sprintf("termag project create %s/%s --agent %s", boxName, o.project, o.agent)
			if len(in.froms) > 1 {
				retry += " --from " + strings.Join(in.froms, " --from ")
			} else if in.from != "" {
				retry += " --from " + in.from
			}
			if in.environment != "" {
				retry += " --environment " + in.environment
			}
		}
		// Status and body go along, so the usage report keeps the API's error code and status.
		return &CliError{Code: ce.Code, Message: fmt.Sprintf("Box %s is %s, but the project was not created: %s. Retry with `%s`", boxName, state, strings.TrimSuffix(ce.Message, "."), retry), Status: ce.Status, Body: ce.Body, RawBody: ce.RawBody}
	}
	var result *pcCreated
	if made.box.State == "provisioning" {
		r, err := pcEnsureProject(c, api, made.box, in, o.ifNotExists)
		if err != nil {
			var ce *CliError
			if !errors.As(err, &ce) || !pcNotConnRE.MatchString(ce.Message) {
				return nil, nil, nil, refused(err, made.box.Name, "still being created")
			}
		}
		result = r
	}
	var box *pcBox
	if o.startParked && lcParked[made.box.State] {
		// Already there: the ask starts the box itself (the orchestrator holds it until the box is up).
		if o.ifNotExists {
			there, err := pcProjectOn(api, made.box, in.name)
			if err != nil {
				return nil, nil, nil, err
			}
			if there != nil {
				return made, made.box, &pcCreated{project: there}, nil
			}
		}
		if box, err = pcStartAndWait(c, api, made.box, o.timeoutS, quiet); err != nil {
			return nil, nil, nil, err
		}
	} else if box, err = pcWaitForRunning(c, api, made.box, o.timeoutS, quiet); err != nil {
		var ce *CliError
		if result != nil && errors.As(err, &ce) && ce.Code == "failed" {
			return nil, nil, nil, newErr(ce.Code, fmt.Sprintf("%s. %s waits on it: Retry on the project in the web UI launches a new box.", strings.TrimSuffix(ce.Message, "."), result.project.Ref))
		}
		return nil, nil, nil, err
	}
	pcStateDisk(c, made, box, o.disk)
	if result == nil {
		r, err := pcEnsureProject(c, api, box, in, o.ifNotExists)
		if err != nil {
			return nil, nil, nil, refused(err, box.Name, "running")
		}
		result = r
	}
	pcWarnUnusedFrom(c, in.from, result, made.warnings)
	return made, box, result, nil
}

func cmdProjectCreate(c *Ctx, a *ParsedArgs) (int, error) {
	o, err := pcParse(a)
	if err != nil {
		return 0, err
	}
	s, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	api, err := authedApi(c, s, pcTimeout)
	if err != nil {
		return 0, err
	}
	// After the sign-in, as in Node: a bad --model or --effort is reported only to someone signed in.
	model, err := pcModelOption(a, o.agent)
	if err != nil {
		return 0, err
	}
	effort, err := pcEffortOption(a)
	if err != nil {
		return 0, err
	}
	in := &pcInput{name: o.project, agent: o.agent, from: o.from, environment: o.environment, forAsk: o.forAsk, model: model, effort: effort}
	if in.forAsk {
		c.Err(pcForAsk)
	}
	if !o.newBox {
		boxes, err := pcListBoxes(api)
		if err != nil {
			return 0, err
		}
		box := pcBoxNamed(boxes, o.box)
		if box == nil {
			box = pcBoxByID(boxes, o.box)
		}
		if box == nil {
			return 0, newErr("not_found", fmt.Sprintf("No box named \"%s\". Run `termag box list`.", o.box))
		}
		r, err := pcEnsureProject(c, api, box, in, o.ifNotExists)
		if err != nil {
			return 0, err
		}
		pcWarnUnusedFrom(c, in.from, r, nil)
		if a.JSON {
			c.Out(JSONText(newObject().Set("project", r.project).Set("created", r.created).Set("repoUrl", r.repoURL)))
		} else {
			c.Out(pcCreatedText(r, o.agent))
		}
		return ExitOK, nil
	}
	made, box, r, err := pcOnNewBox(c, api, o, in, a.JSON)
	if err != nil {
		return 0, err
	}
	if a.JSON {
		out := newObject().Set("box", box).Set("boxCreated", made.created)
		if made.claimed != nil {
			out.Set("claimed", *made.claimed) // JSON.stringify drops an undefined claimed
		}
		c.Out(JSONText(out.Set("project", r.project).Set("created", r.created).Set("repoUrl", r.repoURL)))
		return ExitOK, nil
	}
	boxText := ""
	if made.created {
		off := ""
		if box.setupOff() {
			off = " (termag setup off)"
		}
		boxText = fmt.Sprintf("Created box %s%s. ", box.Name, off)
	}
	c.Out(boxText + pcCreatedText(r, o.agent))
	return ExitOK, nil
}
