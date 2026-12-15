package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// `termag automation list/create/show/edit/pause/resume/run/stop/rm` (cli/src/automation.ts): the web UI's scheduled
// automations over /api/cli/v1/automations. An automation is printed as the orchestrator sent it
// (key order included), so it is read as an *Object and its fields as JS values (atVal), which
// keep undefined, null, a string and a number apart the way the Node templates print them.

const (
	autoTimeout   = 60 * time.Second
	autoShownRuns = 10
	autoSchedule  = `(--every <15m|30m|1h|6h|1d|1w> [--at <HH:MM>] | --at <HH:MM> [--weekdays] | --cron "<m h dom mon dow>") [--tz <zone>]`
)

func init() {
	register("automation list", cmdAutomationList)
	register("automation create", cmdAutomationCreate)
	register("automation show", cmdAutomationShow)
	register("automation edit", cmdAutomationEdit)
	register("automation run", cmdAutomationRun)
	register("automation pause", cmdAutomationPause)
	register("automation resume", cmdAutomationResume)
	register("automation stop", cmdAutomationStop)
	register("automation rm", cmdAutomationRm)
}

var (
	autoHHMM       = regexp.MustCompile(`^([01]?[0-9]|2[0-3]):([0-5][0-9])$`)
	autoEvery      = regexp.MustCompile(`^([0-9]+)` + jsSpaceClass + `*([mM]|[mM][iI][nN]|[hH]|[dD]|[wW])$`)
	autoFireworks  = regexp.MustCompile(`^fireworks(?::[A-Za-z0-9._/-]{1,200})?$`)
	autoChannel    = regexp.MustCompile(`^[CG][A-Z0-9]{8,20}$`)
	autoSpaceName  = regexp.MustCompile(`^[a-z0-9-]{2,40}$`)
	autoUnderscore = regexp.MustCompile(`_`)
)

// atVal is one value of an orchestrator object, as JS sees it: nil raw is undefined.
type atVal struct{ raw json.RawMessage }

func atField(o *Object, k string) atVal {
	if o == nil {
		return atVal{}
	}
	v, ok := o.Get(k)
	if !ok {
		return atVal{}
	}
	switch r := v.(type) {
	case json.RawMessage:
		return atVal{r}
	default:
		b, _ := json.Marshal(r)
		return atVal{b}
	}
}

func (v atVal) undef() bool   { return v.raw == nil }
func (v atVal) null() bool    { return string(v.raw) == "null" }
func (v atVal) nullish() bool { return v.undef() || v.null() }

func (v atVal) str() (string, bool) {
	if len(v.raw) == 0 || v.raw[0] != '"' {
		return "", false
	}
	var s string
	if json.Unmarshal(v.raw, &s) != nil {
		return "", false
	}
	return s, true
}

func (v atVal) num() (float64, bool) {
	if len(v.raw) == 0 {
		return 0, false
	}
	if c := v.raw[0]; c != '-' && (c < '0' || c > '9') {
		return 0, false
	}
	f, err := strconv.ParseFloat(string(v.raw), 64)
	return f, err == nil
}

func (v atVal) obj() *Object {
	if len(v.raw) == 0 || v.raw[0] != '{' {
		return nil
	}
	o := newObject()
	if o.UnmarshalJSON(v.raw) != nil {
		return nil
	}
	return o
}

func (v atVal) arr() []atVal {
	var items []json.RawMessage
	if len(v.raw) == 0 || v.raw[0] != '[' || json.Unmarshal(v.raw, &items) != nil {
		return nil
	}
	out := make([]atVal, len(items))
	for i, it := range items {
		out[i] = atVal{it}
	}
	return out
}

// truthy is JS truthiness.
func (v atVal) truthy() bool {
	switch {
	case v.nullish(), string(v.raw) == "false", string(v.raw) == `""`:
		return false
	}
	if n, ok := v.num(); ok {
		return n != 0
	}
	return true
}

// text is the value in a template literal.
func (v atVal) text() string {
	if v.undef() {
		return "undefined"
	}
	if v.null() {
		return "null"
	}
	if s, ok := v.str(); ok {
		return s
	}
	if n, ok := v.num(); ok {
		return jsNumber(n)
	}
	if items := v.arr(); items != nil || string(v.raw) == "[]" {
		parts := make([]string, len(items))
		for i, it := range items {
			if !it.nullish() {
				parts[i] = it.text()
			}
		}
		return strings.Join(parts, ",")
	}
	if v.obj() != nil {
		return "[object Object]"
	}
	return string(v.raw)
}

// is is === against a string.
func (v atVal) is(s string) bool { t, ok := v.str(); return ok && t == s }

func autoDate(v atVal) string {
	if !v.truthy() {
		return "-"
	}
	s, ok := v.str()
	if !ok {
		return "-"
	}
	return FormatDate(s)
}

func autoDates(list []atVal) string {
	parts := make([]string, len(list))
	for i, d := range list {
		parts[i] = autoDate(d)
	}
	return strings.Join(parts, ", ")
}

type autoBox struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func autoAPI(c *Ctx, a *ParsedArgs) (*Api, error) {
	s, err := newSession(c, a)
	if err != nil {
		return nil, err
	}
	return authedApi(c, s, autoTimeout)
}

func autoArg(a *ParsedArgs, i int, what, command string) (string, error) {
	if i >= len(a.Args) || a.Args[i] == "" {
		return "", usageError(fmt.Sprintf("Missing %s. Usage: %s", what, specByName[command].Usage))
	}
	return a.Args[i], nil
}

// autoStr is automation.ts's str(): a string option's value, or nil.
func autoStr(a *ParsedArgs, name string) *string {
	if s, ok := a.Str(name); ok {
		return &s
	}
	return nil
}

func autoAtTime(at string) (h, m string, err error) {
	mm := autoHHMM.FindStringSubmatch(at)
	if mm == nil {
		return "", "", usageError(fmt.Sprintf("--at takes a time of day as HH:MM, e.g. 07:30 (got \"%s\")", at))
	}
	hn, _ := strconv.Atoi(mm[1])
	mn, _ := strconv.Atoi(mm[2])
	return strconv.Itoa(hn), strconv.Itoa(mn), nil
}

// autoScheduleFrom is scheduleFrom: the cron the schedule options stand for, or "" for none.
func autoScheduleFrom(every, at, cron *string, weekdays bool) (string, error) {
	if cron != nil && (every != nil || at != nil || weekdays) {
		return "", usageError("--cron is the whole schedule; leave out --every, --at and --weekdays")
	}
	if cron != nil {
		if jsTrim(*cron) == "" {
			return "", usageError(`--cron takes a cron expression, e.g. "0 7 * * 1-5"`)
		}
		return jsTrim(*cron), nil
	}
	if weekdays && at == nil {
		return "", usageError("--weekdays needs --at <HH:MM>")
	}
	if every == nil {
		if at == nil {
			return "", nil
		}
		h, m, err := autoAtTime(*at)
		if err != nil {
			return "", err
		}
		dow := "*"
		if weekdays {
			dow = "1-5"
		}
		return fmt.Sprintf("%s %s * * %s", m, h, dow), nil
	}
	if weekdays {
		return "", usageError("--weekdays goes with --at alone; use --cron for anything else")
	}
	mm := autoEvery.FindStringSubmatch(jsTrim(*every))
	if mm == nil {
		return "", usageError(fmt.Sprintf("--every takes an interval such as 15m, 1h, 1d or 1w (got \"%s\")", *every))
	}
	n, _ := strconv.ParseFloat(mm[1], 64)
	unit := asciiLower(mm[2])
	evenly := func(what string) error {
		return usageError(fmt.Sprintf("--every %s does not divide %s evenly; use --cron for that schedule", *every, what))
	}
	if at != nil && unit != "d" && unit != "w" {
		return "", usageError("--at goes with --every 1d or 1w, or on its own for daily")
	}
	switch unit {
	case "m", "min":
		if n == 60 {
			return "0 * * * *", nil
		}
		if n < 1 || n > 60 || math.Mod(60, n) != 0 {
			return "", evenly("an hour")
		}
		if n == 1 {
			return "* * * * *", nil
		}
		return "*/" + jsNumber(n) + " * * * *", nil
	case "h":
		if n == 24 {
			return "0 0 * * *", nil
		}
		if n < 1 || n > 24 || math.Mod(24, n) != 0 {
			return "", evenly("a day")
		}
		if n == 1 {
			return "0 * * * *", nil
		}
		return "0 */" + jsNumber(n) + " * * *", nil
	}
	if n != 1 {
		return "", usageError(fmt.Sprintf("--every %s: only 1d and 1w; use --cron for longer gaps", *every))
	}
	h, m := "0", "0"
	if at != nil {
		var err error
		if h, m, err = autoAtTime(*at); err != nil {
			return "", err
		}
	}
	if unit == "d" {
		return fmt.Sprintf("%s %s * * *", m, h), nil
	}
	return fmt.Sprintf("%s %s * * 1", m, h), nil
}

func autoScheduleOptions(a *ParsedArgs) (string, error) {
	return autoScheduleFrom(autoStr(a, "every"), autoStr(a, "at"), autoStr(a, "cron"), a.Bool("weekdays"))
}

// autoLocalTimezone is localTimezone(): Intl's zone, which ICU takes from TZ, else /etc/localtime.
// ICU's own alias table is not reproduced: a zone it renames (Asia/Kolkata, which it calls
// Asia/Calcutta) goes as the system names it; UTC's names are all UTC, as in Node.
func autoLocalTimezone(env map[string]string) string {
	name := ""
	fromTzdataDir := false
	if tz, ok := env["TZ"]; ok {
		if tz == "" {
			return "Etc/Unknown"
		}
		name, fromTzdataDir = stripTZDir(strings.TrimPrefix(tz, ":"))
		if _, err := time.LoadLocation(name); err != nil || name == "" || name == "Local" {
			return "UTC"
		}
	} else if target, err := os.Readlink("/etc/localtime"); err == nil {
		if i := strings.LastIndex(target, "zoneinfo/"); i >= 0 {
			name, fromTzdataDir = stripTZDir(target[i+len("zoneinfo/"):])
		}
	}
	switch name {
	case "", "Etc/UTC", "Etc/UCT", "Etc/Universal", "Etc/Zulu", "Etc/GMT", "Etc/GMT0", "Etc/GMT+0", "Etc/GMT-0", "Etc/Greenwich",
		"UTC", "UCT", "Universal", "Zulu", "GMT", "GMT0", "GMT+0", "GMT-0", "Greenwich":
		return "UTC"
	}
	// The POSIX-style zones through a tzdata directory (posix/EST5EDT, or /etc/localtime under
	// zoneinfo/right/): ICU cannot resolve them there and Node's Intl answers UTC. Bare
	// TZ=EST5EDT Node keeps as the name itself (measured on Node 24, Linux).
	if fromTzdataDir && contains([]string{"EST5EDT", "CST6CDT", "MST7MDT", "PST8PDT"}, name) {
		return "UTC"
	}
	// The single legacy names ICU canonicalizes to a territory's default (measured on Node 24,
	// Linux): the schedule must carry the name Node would have sent.
	switch name {
	case "EST":
		return "America/Panama"
	case "MST":
		return "America/Phoenix"
	case "HST":
		return "Pacific/Honolulu"
	case "CET", "MET":
		return "Europe/Brussels"
	case "WET":
		return "Europe/Lisbon"
	case "EET":
		return "Europe/Athens"
	case "W-SU":
		return "Europe/Moscow"
	}
	return name
}

// stripTZDir drops tzdata's posix/ and right/ trees (TZ=posix/Europe/Berlin, or /etc/localtime
// pointing into zoneinfo/right/): ICU, and so Node, names those zones without them (Europe/Berlin),
// and the orchestrator's parseTimezone refuses the prefixed name.
func stripTZDir(name string) (string, bool) {
	for _, dir := range []string{"posix/", "right/"} {
		if strings.HasPrefix(name, dir) {
			return name[len(dir):], true
		}
	}
	return name, false
}

// autoModelArg validates the model selector sent to the orchestrator.
func autoModelArg(raw string) (string, error) {
	value := jsTrim(raw)
	lower := jsLowerCase(value)
	if contains([]string{"opus", "sonnet", "haiku", "default"}, lower) {
		return lower, nil
	}
	fw := value
	if hasPrefixFold(value, "fireworks") && (len(value) == len("fireworks") || value[len("fireworks")] == ':') {
		fw = "fireworks" + value[len("fireworks"):]
	}
	if autoFireworks.MatchString(fw) && fw != "fireworks:" {
		return fw, nil
	}
	if hasPrefixFold(value, "vercel:") {
		vercel := "vercel:" + value[len("vercel:"):]
		if vercelModelRE.MatchString(vercel) {
			return vercel, nil
		}
	}
	return "", usageError("--model takes opus, sonnet, haiku, fireworks:<model>, or vercel:<provider/model>. On an edit, it also takes default.")
}

// autoSettingsBody is settingsBody, its keys in Node's order.
func autoSettingsBody(a *ParsedArgs, body *Object) error {
	if tier := autoStr(a, "tier"); tier != nil {
		if *tier != "full" && *tier != "read" {
			return usageError("--tier is full or read")
		}
		body.Set("tier", *tier)
	}
	if max := autoStr(a, "max-minutes"); max != nil {
		n := jsNumberOf(*max)
		if math.IsNaN(n) || math.IsInf(n, 0) || n != math.Trunc(n) || n < 1 {
			return usageError("--max-minutes takes a whole number of minutes")
		}
		body.Set("maxRunMinutes", n)
	}
	if a.Bool("pr") && a.Bool("no-pr") {
		return usageError("--pr and --no-pr contradict each other")
	}
	if a.Bool("pr") {
		body.Set("prOnChange", true)
	}
	if a.Bool("no-pr") {
		body.Set("prOnChange", false)
	}
	if a.Bool("wake-box") && a.Bool("no-wake-box") {
		return usageError("--wake-box and --no-wake-box contradict each other")
	}
	if a.Bool("wake-box") {
		body.Set("wakeBox", true)
	}
	if a.Bool("no-wake-box") {
		body.Set("wakeBox", false)
	}
	if model := autoStr(a, "model"); model != nil {
		m, err := autoModelArg(*model)
		if err != nil {
			return err
		}
		body.Set("modelArg", m)
	}
	effort, err := pcEffortOption(a)
	if err != nil {
		return err
	}
	if effort != "" {
		body.Set("effort", effort)
	}
	return nil
}

// autoAlertsBody is alertsBody.
func autoAlertsBody(a *ParsedArgs, body *Object) error {
	prefix, regex := autoStr(a, "alert-prefix"), autoStr(a, "alert-regex")
	if a.Bool("no-alert") {
		if prefix != nil || regex != nil {
			return usageError("--no-alert clears the keyword alert; leave out --alert-prefix and --alert-regex")
		}
		body.Set("alertPrefix", nil)
		body.Set("alertRegex", nil)
	}
	if prefix != nil {
		body.Set("alertPrefix", *prefix)
	}
	if regex != nil {
		body.Set("alertRegex", *regex)
	}
	if to := autoStr(a, "alert-to"); to != nil {
		if *to != "dm" && *to != "project" && !autoChannel.MatchString(*to) {
			return usageError(fmt.Sprintf("--alert-to is dm, project or a Slack channel id such as C0123ABCD45 (got \"%s\"); a channel's id is at the bottom of its details in Slack", *to))
		}
		body.Set("alertTarget", *to)
	}
	if a.Bool("health-alerts") && a.Bool("no-health-alerts") {
		return usageError("--health-alerts and --no-health-alerts contradict each other")
	}
	if a.Bool("health-alerts") {
		body.Set("healthAlerts", true)
	}
	if a.Bool("no-health-alerts") {
		body.Set("healthAlerts", false)
	}
	webhook := autoStr(a, "webhook")
	if a.Bool("no-webhook") {
		if webhook != nil {
			return usageError("--webhook and --no-webhook contradict each other")
		}
		body.Set("webhook", nil)
	}
	if webhook != nil {
		if !hasPrefixFold(*webhook, "https://") {
			return usageError(fmt.Sprintf("--webhook takes an https URL (got \"%s\")", *webhook))
		}
		body.Set("webhook", newObject().Set("url", *webhook))
	}
	return nil
}

// autoSpaceBody is spaceBody: (set, name) where name nil is --no-space's null.
func autoSpaceBody(a *ParsedArgs) (bool, *string, error) {
	name := autoStr(a, "space")
	if a.Bool("no-space") {
		if name != nil {
			return false, nil, usageError("--space and --no-space contradict each other")
		}
		return true, nil, nil
	}
	if name == nil {
		return false, nil, nil
	}
	if !autoSpaceName.MatchString(*name) {
		return false, nil, usageError(fmt.Sprintf("--space takes a space's name: 2 to 40 lowercase letters, digits and dashes (got \"%s\")", *name))
	}
	return true, name, nil
}

// autoSpaceError is spaceError: the orchestrator's space refusals, said with what to do about them.
func autoSpaceError(err error, spaceName *string) error {
	var ce *CliError
	if !errors.As(err, &ce) || ce.Body == nil {
		return err
	}
	code, ok := ce.Body["code"].(string)
	if !ok {
		return err
	}
	space, named := "that space", "<space>"
	if spaceName != nil && *spaceName != "" {
		space, named = `"`+*spaceName+`"`, *spaceName
	}
	refuse := func(c, msg string) error {
		return &CliError{Code: c, Message: msg, Status: ce.Status, Body: ce.Body, RawBody: ce.RawBody}
	}
	switch code {
	case "space_not_found":
		return refuse("not_found", fmt.Sprintf("No space %s that you are a member of. `termag space ls` lists yours.", space))
	case "space_forbidden":
		return refuse("forbidden", fmt.Sprintf("You can't write to space %s: an automation needs editor or owner there. An owner can make you an editor with `termag space members %s add <your email> editor`.", space, named))
	case "space_read_only":
		return refuse("forbidden", fmt.Sprintf("Space %s is read-only, so an automation can't keep its files there. Pick another space.", space))
	case "shared_outside_space":
		return refuse("forbidden", ce.Message)
	}
	return err
}

// autoReadPrompt is readPrompt: - reads stdin, decoded as Node decodes UTF-8.
func autoReadPrompt(c *Ctx, raw string) (string, error) {
	if raw != "-" {
		return raw, nil
	}
	if c.Stdin == nil {
		return "", usageError("reading the prompt from stdin is not available here")
	}
	b, err := io.ReadAll(c.Stdin)
	if err != nil {
		return "", newErr("failed", err.Error())
	}
	return nodeUTF8(b), nil
}

func autoListBoxes(api *Api) ([]autoBox, error) {
	var res struct {
		Boxes []autoBox `json:"boxes"`
	}
	if err := api.Request(context.Background(), "GET", "/boxes", nil, &res); err != nil {
		return nil, err
	}
	return res.Boxes, nil
}

func autoFindBox(boxes []autoBox, ref string) *autoBox {
	for i := range boxes {
		if boxes[i].Name == ref {
			return &boxes[i]
		}
	}
	for i := range boxes {
		if boxes[i].ID == ref {
			return &boxes[i]
		}
	}
	return nil
}

func autoGet(api *Api, method, path string, body any) (*Object, error) {
	var o *Object
	if err := api.Request(context.Background(), method, path, body, &o); err != nil {
		return nil, err
	}
	if o == nil {
		o = newObject()
	}
	return o, nil
}

// autoListAndBoxes is the Promise.all of GET /automations and GET /boxes.
func autoListAndBoxes(api *Api) ([]*Object, []autoBox, error) {
	type res struct {
		all []*Object
		err error
	}
	ch := make(chan res, 1)
	go func() {
		var all []*Object
		err := api.Request(context.Background(), "GET", "/automations", nil, &all)
		ch <- res{all, err}
	}()
	boxes, berr := autoListBoxes(api)
	r := <-ch
	if r.err != nil {
		return nil, nil, r.err
	}
	if berr != nil {
		return nil, nil, berr
	}
	return r.all, boxes, nil
}

// autoRefOf is refOf: <box>/<name> on the caller's box, else the name and that it is shared.
func autoRefOf(a *Object, boxes []autoBox) string {
	inst := atField(a, "instanceId")
	for _, b := range boxes {
		if inst.is(b.ID) {
			return b.Name + "/" + atField(a, "projectName").text()
		}
	}
	return atField(a, "projectName").text() + " (shared)"
}

// autoResolve is resolveAutomation: an id as it is, a <box>/<name> looked up in the list.
func autoResolve(api *Api, ref string) (string, string, error) {
	if !strings.Contains(ref, "/") {
		return ref, ref, nil
	}
	parts := strings.Split(ref, "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return "", "", usageError(fmt.Sprintf("\"%s\" is not a project; name one as <box>/<project>", ref))
	}
	all, boxes, err := autoListAndBoxes(api)
	if err != nil {
		return "", "", err
	}
	box := autoFindBox(boxes, parts[0])
	if box == nil {
		return "", "", newErr("not_found", fmt.Sprintf("No box named \"%s\". Run `termag box list`.", parts[0]))
	}
	for _, a := range all {
		if atField(a, "instanceId").is(box.ID) && atField(a, "projectName").is(parts[1]) {
			id, _ := atField(a, "id").str()
			return id, box.Name + "/" + atField(a, "projectName").text(), nil
		}
	}
	return "", "", newErr("not_found", fmt.Sprintf("No automation \"%s\" on %s. Run `termag automation list`.", parts[1], box.Name))
}

func autoTriggersText(a *Object) string {
	t := atField(a, "triggers").arr()
	sched := atField(a, "schedule")
	if autoOnlyOneSchedule(a) {
		if sched.truthy() {
			return sched.text() + " " + atField(a, "timezone").text()
		}
		return "-"
	}
	if l := atField(a, "triggersLabel"); l.truthy() {
		return l.text()
	}
	words := make([]string, len(t))
	for i, x := range t {
		w := atField(x.obj(), "words")
		if !w.nullish() {
			words[i] = w.text()
		}
	}
	if s := strings.Join(words, " · "); s != "" {
		return s
	}
	return "-"
}

func autoOnlyOneSchedule(a *Object) bool {
	tv := atField(a, "triggers")
	if !tv.truthy() {
		return true
	}
	t := tv.arr()
	return len(t) == 1 && atField(t[0].obj(), "kind").is("schedule") && atField(a, "schedule").truthy()
}

func autoStateOf(a *Object) string {
	if p := atField(a, "pausedReason"); p.truthy() {
		return "paused: " + autoUnderscore.ReplaceAllString(p.text(), " ")
	}
	if atField(a, "enabled").truthy() {
		return "enabled"
	}
	return "paused"
}

func autoRunState(r *Object) string {
	if l := atField(r, "reasonLabel"); l.truthy() {
		return atField(r, "state").text() + ": " + l.text()
	}
	return atField(r, "state").text()
}

func autoTook(v atVal) string {
	if v.null() {
		return "-"
	}
	sec, ok := v.num()
	if !ok {
		return "NaNmNaNs"
	}
	if sec < 60 {
		return jsNumber(sec) + "s"
	}
	rest := jsNumber(math.Mod(sec, 60))
	if jsLen(rest) < 2 {
		rest = strings.Repeat("0", 2-jsLen(rest)) + rest
	}
	return jsNumber(math.Floor(sec/60)) + "m" + rest + "s"
}

// autoOneLine is oneLine: whitespace runs as one space, cut to max UTF-16 units with an ellipsis.
func autoOneLine(text string, max int) string {
	line := jsTrim(jsSpaceRun.ReplaceAllString(text, " "))
	if jsLen(line) > max {
		return jsSliceUnits(line, max-1) + "…"
	}
	return line
}

func autoRunResult(r *Object) string {
	if p := atField(r, "prUrl"); !p.nullish() {
		return p.text()
	}
	if s := atField(r, "summary"); s.truthy() {
		return autoOneLine(s.text(), 60)
	}
	if c := atField(r, "changesLabel"); !c.nullish() {
		return c.text()
	}
	return "-"
}

func autoSpaceOf(a *Object) string {
	name := atField(a, "spaceName")
	if !name.truthy() {
		return "-"
	}
	if f := atField(a, "spaceFolder"); f.truthy() {
		return name.text() + ":" + f.text() + "/"
	}
	return name.text()
}

func autoLastSeg(s string) string { return s[strings.LastIndex(s, "/")+1:] }

// autoModelApplied is modelApplied.
func autoModelApplied(asked string, a *Object) bool {
	backend, model := atField(a, "backend"), atField(a, "model")
	if asked == "default" {
		return backend.nullish() && (model.nullish() || model.is("sonnet"))
	}
	if strings.HasPrefix(asked, "fireworks:") {
		want := strings.TrimPrefix(asked, "fireworks:")
		m := model.text()
		return backend.is("fireworks") && model.truthy() && (m == want || (!strings.Contains(want, "/") && autoLastSeg(m) == want))
	}
	if strings.HasPrefix(asked, "vercel:") {
		return backend.is("vercel") && model.is(strings.TrimPrefix(asked, "vercel:"))
	}
	if asked == "fireworks" {
		return backend.is("fireworks")
	}
	m := "sonnet"
	if !model.nullish() {
		if s, ok := model.str(); ok {
			m = s
		} else {
			return false
		}
	}
	return backend.nullish() && m == asked
}

// autoModelOf is modelOf.
func autoModelOf(a *Object) string {
	model := atField(a, "model")
	if atField(a, "backend").is("fireworks") {
		if model.truthy() {
			m := model.text()
			return fmt.Sprintf("%s on Fireworks (fireworks:%s)", autoLastSeg(m), m)
		}
		return "Fireworks, your default"
	}
	if atField(a, "backend").is("vercel") {
		if model.truthy() {
			return fmt.Sprintf("%s on Vercel AI Gateway (vercel:%s)", model.text(), model.text())
		}
		return "Vercel AI Gateway default"
	}
	if model.nullish() {
		return "sonnet (the default)"
	}
	return model.text()
}

func autoWarnIgnoredModel(c *Ctx, asked string, a *Object) {
	if !autoModelApplied(asked, a) {
		c.Err(fmt.Sprintf("termag: warning: the orchestrator ignored --model %s (it predates it); runs start on %s", asked, autoModelOf(a)))
	}
}

// autoEffortWarning is effort.ts's effortWarning.
func autoEffortWarning(asked string, effort, ignored atVal) string {
	if asked == "" {
		return ""
	}
	if ignored.truthy() {
		return fmt.Sprintf("--effort %s was ignored: %s", asked, ignored.text())
	}
	if effort.undef() && asked != "default" {
		return fmt.Sprintf("--effort %s was ignored: the orchestrator predates it; it runs at the default effort", asked)
	}
	return ""
}

func autoSendErrors(a *Object, now time.Time) string {
	agoOf := func(e *Object) string {
		at := atField(e, "at")
		s, ok := at.str()
		if !ok || !at.truthy() {
			return "-"
		}
		return relAgo(&s, now)
	}
	errs := atField(a, "lastAlertErrors")
	if !errs.truthy() {
		last := atField(a, "lastAlertError")
		if !last.truthy() {
			return ""
		}
		lo := last.obj()
		return fmt.Sprintf("; last send failed: %s (%s)", atField(lo, "error").text(), agoOf(lo))
	}
	eo := errs.obj()
	out := ""
	if s := atField(eo, "slack"); s.truthy() {
		out += fmt.Sprintf("; last Slack send failed: %s (%s)", atField(s.obj(), "error").text(), agoOf(s.obj()))
	}
	if w := atField(eo, "webhook"); w.truthy() {
		out += fmt.Sprintf("; last webhook send failed: %s (%s)", atField(w.obj(), "error").text(), agoOf(w.obj()))
	}
	return out
}

func autoAlertsOf(a *Object) string {
	target := atField(a, "alertTarget")
	if target.undef() {
		return "-"
	}
	to := "channel " + target.text()
	if target.is("dm") {
		to = "your DM"
	} else if target.is("project") {
		to = "the project's channel"
	}
	var when []string
	if p := atField(a, "alertPrefix"); p.truthy() {
		when = append(when, "starts with `"+p.text()+"`")
	}
	if r := atField(a, "alertRegex"); r.truthy() {
		re := r.text()
		if !strings.HasPrefix(re, "/") {
			re = "/" + re + "/"
		}
		when = append(when, "matches "+re)
	}
	var parts []string
	if len(when) > 0 {
		parts = append(parts, "a run whose summary "+strings.Join(when, " or "))
	}
	if atField(a, "healthAlerts").truthy() {
		parts = append(parts, "pauses and box trouble")
	}
	if len(parts) == 0 {
		return "off"
	}
	return strings.Join(parts, "; ") + " → " + to
}

func autoWebhookSecretLines(webhook, secret atVal) []string {
	if !secret.truthy() {
		return nil
	}
	host := "set"
	if h := atField(webhook.obj(), "host"); !h.nullish() {
		host = h.text()
	}
	return []string{
		fmt.Sprintf("Webhook: %s. Its signing secret, shown only now:", host),
		"  " + secret.text(),
		`Check X-Termag-Signature (t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">) with it.`,
	}
}

// autoMintedLines is what a minted incoming webhook prints: the whole URL, once.
func autoMintedLines(m *Object) []string {
	return []string{
		fmt.Sprintf("Incoming webhook %s: %s", atField(m, "triggerId").text(), atField(m, "url").text()),
		"The URL is the secret: anyone who has it can start runs. POST JSON or text to it; `termag automation incoming-url` shows it again.",
	}
}

// autoIncomingLine is one incoming webhook for show: its id, its masked URL or that it is revoked, and when it was last called.
func autoIncomingLine(t *Object) string {
	where := "-"
	if atField(t, "revokedAt").truthy() {
		where = "revoked (rotate it for a new URL)"
	} else if u := atField(t, "url"); u.truthy() {
		where = u.text()
	}
	line := atField(t, "id").text() + " " + where + " · " + atField(t, "words").text()
	if l := atField(t, "lastEventAt"); l.truthy() {
		line += " · last call " + autoDate(l)
	}
	return line
}

func autoSpaceMoveNote(before, after *Object) []string {
	was, now := autoSpaceOf(before), autoSpaceOf(after)
	if was == now {
		if atField(after, "spaceName").truthy() {
			return []string{"Space: " + now + " (unchanged)"}
		}
		return nil
	}
	if !atField(after, "spaceName").truthy() {
		return []string{fmt.Sprintf("Detached from %s. Its files stay in %s.", atField(before, "spaceName").text(), was)}
	}
	if !atField(before, "spaceName").truthy() {
		return []string{"Its files live in " + now}
	}
	return []string{
		fmt.Sprintf("Its files now live in %s.", now),
		fmt.Sprintf("The files in %s stay there: the orchestrator does not copy them. To bring them along:", was),
		fmt.Sprintf("  termag space get -r %s <dir> && termag space put -r <dir> %s", was, now),
	}
}

// withRef is { ref, ...o }: ref first, and o's own ref, if any, wins in that place.
func withRef(ref string, o *Object) *Object {
	out := newObject().Set("ref", ref)
	if o != nil {
		for _, k := range o.Keys() {
			v, _ := o.Get(k)
			out.Set(k, v)
		}
	}
	return out
}

func cmdAutomationList(c *Ctx, a *ParsedArgs) (int, error) {
	api, err := autoAPI(c, a)
	if err != nil {
		return 0, err
	}
	all, boxes, err := autoListAndBoxes(api)
	if err != nil {
		return 0, err
	}
	shown := all
	filter := ""
	if len(a.Args) > 0 {
		filter = a.Args[0]
	}
	if filter != "" {
		parts := strings.Split(filter, "/")
		name := ""
		if len(parts) > 1 {
			name = parts[1]
		}
		box := autoFindBox(boxes, parts[0])
		if box == nil {
			return 0, newErr("not_found", fmt.Sprintf("No box named \"%s\". Run `termag box list`.", parts[0]))
		}
		shown = nil
		for _, x := range all {
			if atField(x, "instanceId").is(box.ID) && (name == "" || atField(x, "projectName").is(name)) {
				shown = append(shown, x)
			}
		}
	}
	if a.JSON {
		list := make([]*Object, len(shown))
		for i, x := range shown {
			list[i] = withRef(autoRefOf(x, boxes), x)
		}
		c.Out(JSONText(newObject().Set("automations", list)))
		return ExitOK, nil
	}
	if len(shown) == 0 {
		if filter != "" {
			c.Out(fmt.Sprintf("No automations match %s.", filter))
		} else {
			c.Out("No automations. Create one with `termag automation create <box>/<name> --every 1h - < prompt.md`.")
		}
		return ExitOK, nil
	}
	rows := make([][]string, len(shown))
	for i, x := range shown {
		next := "-"
		if n := atField(x, "next").arr(); len(n) > 0 && n[0].truthy() {
			next = autoDate(n[0])
		}
		last := "-"
		if lr := atField(x, "lastRun"); lr.truthy() {
			lo := lr.obj()
			last = autoRunState(lo) + " " + autoDate(atField(lo, "scheduledFor"))
		}
		rows[i] = []string{autoRefOf(x, boxes), atField(x, "id").text(), autoTriggersText(x), autoStateOf(x), next, last, autoSpaceOf(x)}
	}
	c.Out(Table([]string{"AUTOMATION", "ID", "SCHEDULE", "STATE", "NEXT", "LAST RUN", "SPACE"}, rows))
	return ExitOK, nil
}

func cmdAutomationCreate(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := autoArg(a, 0, "<box>/<name>", "automation create")
	if err != nil {
		return 0, err
	}
	parts := strings.Split(ref, "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return 0, usageError(fmt.Sprintf("\"%s\" is not a project; name one as <box>/<project>", ref))
	}
	boxName, name := parts[0], parts[1]
	cron, err := autoScheduleOptions(a)
	if err != nil {
		return 0, err
	}
	incoming := a.Bool("incoming-webhook")
	if cron == "" && !incoming {
		return 0, usageError("An automation needs a trigger: " + autoSchedule + ", or --incoming-webhook")
	}
	settle := autoStr(a, "settle")
	if settle != nil && !incoming {
		return 0, usageError("--settle goes with --incoming-webhook")
	}
	timezone := autoLocalTimezone(c.Env)
	if tz := autoStr(a, "tz"); tz != nil {
		timezone = *tz
	}
	api, err := autoAPI(c, a)
	if err != nil {
		return 0, err
	}
	if a.Bool("preview") {
		if cron == "" {
			return 0, usageError("--preview shows a schedule's next runs; give one")
		}
		p, err := autoGet(api, "POST", "/automations/preview", newObject().Set("schedule", cron).Set("timezone", timezone))
		if err != nil {
			return 0, err
		}
		gap := atField(p, "minGapMinutes")
		if a.JSON {
			c.Out(JSONText(p))
		} else {
			at := ""
			if !gap.null() {
				at = fmt.Sprintf(", at least %s min apart", gap.text())
			}
			c.Out(fmt.Sprintf("Schedule: %s (%s)%s", atField(p, "normalised").text(), atField(p, "timezone").text(), at))
			next := autoDates(atField(p, "next").arr())
			if next == "" {
				next = "none"
			}
			c.Out("Next runs: " + next)
		}
		if tf := atField(p, "tooFrequent"); !tf.null() {
			return 0, usageError(fmt.Sprintf("create would refuse this schedule: it runs every %s minutes; the minimum is %s", gap.text(), tf.text()))
		}
		return ExitOK, nil
	}
	raw, err := autoArg(a, 1, "the prompt (or - to read it from stdin)", "automation create")
	if err != nil {
		return 0, err
	}
	prompt, err := autoReadPrompt(c, raw)
	if err != nil {
		return 0, err
	}
	if jsTrim(prompt) == "" {
		return 0, usageError("The prompt is empty")
	}
	spaceSet, spaceName, err := autoSpaceBody(a)
	if err != nil {
		return 0, err
	}
	boxes, err := autoListBoxes(api)
	if err != nil {
		return 0, err
	}
	box := autoFindBox(boxes, boxName)
	if box == nil {
		return 0, newErr("not_found", fmt.Sprintf("No box named \"%s\". Run `termag box list`.", boxName))
	}
	body := newObject().Set("name", name).Set("instanceId", box.ID)
	if incoming {
		// With an incoming webhook the triggers go as a list; a schedule alone as the fields every orchestrator takes.
		var specs []string
		if cron != "" {
			specs = append(specs, "schedule["+cron+"] tz="+timezone)
		}
		if settle != nil {
			specs = append(specs, "webhook settle="+*settle)
		} else {
			specs = append(specs, "webhook")
		}
		body.Set("triggers", specs)
	} else {
		body.Set("schedule", cron).Set("timezone", timezone)
	}
	body.Set("prompt", prompt)
	if err := autoSettingsBody(a, body); err != nil {
		return 0, err
	}
	if err := autoAlertsBody(a, body); err != nil {
		return 0, err
	}
	if spaceSet {
		body.Set("spaceName", spaceName)
	}
	if from := autoStr(a, "from"); from != nil {
		body.Set("from", *from)
	}
	if a.Bool("paused") {
		body.Set("enabled", false)
	}
	res, err := autoGet(api, "POST", "/automations", body)
	if err != nil {
		return 0, autoSpaceError(err, spaceName)
	}
	at := atField(res, "automation").obj()
	modelArg, hasModel := body.Get("modelArg")
	if hasModel {
		autoWarnIgnoredModel(c, modelArg.(string), at)
	}
	effortV, hasEffort := body.Get("effort")
	effort, _ := effortV.(string)
	said := ""
	if hasEffort {
		said = autoEffortWarning(effort, atField(at, "effort"), atField(res, "effortIgnored"))
	}
	if said != "" {
		c.Err("termag: warning: " + said)
	}
	projectName := atField(at, "projectName").text()
	if a.JSON {
		c.Out(JSONText(withRef(box.Name+"/"+projectName, res)))
		return ExitOK, nil
	}
	paused := ""
	if !atField(at, "enabled").truthy() {
		paused = ", paused"
	}
	c.Out(fmt.Sprintf("Created automation %s/%s (%s): %s, %s tier%s.", box.Name, projectName, atField(at, "id").text(), autoTriggersText(at), atField(at, "tier").text(), paused))
	if hasModel && autoModelApplied(modelArg.(string), at) {
		c.Out("Model: " + autoModelOf(at))
	}
	if hasEffort && said == "" && atField(at, "effort").truthy() {
		c.Out("Effort: " + atField(at, "effort").text())
	}
	if next := atField(res, "next").arr(); atField(at, "enabled").truthy() && len(next) > 0 {
		c.Out("Next runs: " + autoDates(next))
	}
	if atField(at, "spaceName").truthy() {
		c.Out("Its files live in " + autoSpaceOf(at))
	}
	for _, line := range autoWebhookSecretLines(atField(at, "webhook"), atField(res, "webhookSecret")) {
		c.Out(line)
	}
	for _, m := range atField(res, "incomingWebhooks").arr() {
		for _, line := range autoMintedLines(m.obj()) {
			c.Out(line)
		}
	}
	if w := atField(res, "warning"); w.truthy() {
		c.Out("Note: " + w.text())
	}
	c.Out(fmt.Sprintf("Run it now with `termag automation run %s/%s`.", box.Name, projectName))
	return ExitOK, nil
}

func cmdAutomationShow(c *Ctx, a *ParsedArgs) (int, error) {
	shownRuns := float64(autoShownRuns)
	if raw := autoStr(a, "runs"); raw != nil {
		shownRuns = jsNumberOf(*raw)
	}
	if math.IsNaN(shownRuns) || math.IsInf(shownRuns, 0) || shownRuns != math.Trunc(shownRuns) || shownRuns < 0 {
		return 0, usageError("--runs takes a number of runs")
	}
	api, err := autoAPI(c, a)
	if err != nil {
		return 0, err
	}
	ref, err := autoArg(a, 0, "<automation>", "automation show")
	if err != nil {
		return 0, err
	}
	id, _, err := autoResolve(api, ref)
	if err != nil {
		return 0, err
	}
	type got struct {
		o   *Object
		err error
	}
	ch := make(chan got, 1)
	go func() {
		o, err := autoGet(api, "GET", "/automations/"+enc(id), nil)
		ch <- got{o, err}
	}()
	boxes, berr := autoListBoxes(api)
	g := <-ch
	if g.err != nil {
		return 0, g.err
	}
	if berr != nil {
		return 0, berr
	}
	at := g.o
	shownRef := autoRefOf(at, boxes)
	runs := atField(at, "runs").arr()
	if shownRuns < float64(len(runs)) {
		runs = runs[:int(shownRuns)]
	}
	if a.JSON {
		list := make([]json.RawMessage, len(runs))
		for i, r := range runs {
			list[i] = r.raw
		}
		c.Out(JSONText(withRef(shownRef, at).Set("runs", list)))
		return ExitOK, nil
	}
	c.Out(fmt.Sprintf("%s (%s)", shownRef, atField(at, "id").text()))
	type row struct{ k, v string }
	var rows []row
	if autoOnlyOneSchedule(at) {
		rows = append(rows, row{"Schedule", fmt.Sprintf("%s (%s)", atField(at, "schedule").text(), atField(at, "timezone").text())})
	} else {
		rows = append(rows, row{"Triggers", autoTriggersText(at)})
	}
	shared := ""
	if !atField(at, "owner").truthy() {
		shared = ", shared with you"
	}
	rows = append(rows, row{"State", autoStateOf(at) + shared})
	if f := atField(at, "boxStartFailures"); f.truthy() {
		fo := f.obj()
		times := atField(fo, "count").text() + " times"
		if n, ok := atField(fo, "count").num(); ok && n == 1 {
			times = "once"
		}
		since, why := "", ""
		if s := atField(fo, "since"); s.truthy() {
			since = " since " + autoDate(s)
		}
		if e := atField(fo, "lastError"); e.truthy() {
			why = " (" + e.text() + ")"
		}
		rows = append(rows, row{"Box", "couldn't start its box " + times + since + why})
	}
	next := autoDates(atField(at, "next").arr())
	if next == "" {
		next = "-"
	}
	rows = append(rows, row{"Next runs", next})
	if !atField(at, "backend").undef() || !atField(at, "model").undef() {
		rows = append(rows, row{"Model", autoModelOf(at)})
	}
	if e := atField(at, "effort"); e.truthy() {
		rows = append(rows, row{"Effort", e.text()})
	}
	tier := fmt.Sprintf("%s, at most %s min a run", atField(at, "tier").text(), atField(at, "maxRunMinutes").text())
	if atField(at, "prOnChange").truthy() {
		tier += ", opens a draft PR when it commits"
	}
	if atField(at, "wakeBox").truthy() {
		tier += ", wakes its box"
	}
	rows = append(rows, row{"Tier", tier})
	repo := "-"
	if r := atField(at, "repoUrl"); !r.nullish() {
		repo = r.text()
	}
	rows = append(rows, row{"Repository", repo}, row{"Space", autoSpaceOf(at)})
	if !atField(at, "alertTarget").undef() {
		rows = append(rows, row{"Alerts", autoAlertsOf(at) + autoSendErrors(at, c.now())})
	}
	if w := atField(at, "webhook"); w.truthy() {
		rows = append(rows, row{"Webhook", atField(w.obj(), "host").text() + " (run.done, run.failed, automation.paused)"})
	}
	for _, t := range atField(at, "triggers").arr() {
		if atField(t.obj(), "kind").is("webhook") {
			rows = append(rows, row{"Incoming", autoIncomingLine(t.obj())})
		}
	}
	rows = append(rows, row{"Prompt", autoOneLine(atField(at, "prompt").text(), 100)}, row{"Web", api.Host + "/labs/automations/" + enc(atField(at, "projectId").text())})
	width := 0
	for _, r := range rows {
		if len(r.k) > width {
			width = len(r.k)
		}
	}
	for _, r := range rows {
		c.Out(padEnd(r.k+":", width+1) + " " + r.v)
	}
	c.Out("")
	if len(runs) == 0 {
		c.Out("No runs yet.")
		return ExitOK, nil
	}
	table := make([][]string, len(runs))
	for i, rv := range runs {
		r := rv.obj()
		table[i] = []string{atField(r, "id").text(), atField(r, "trigger").text(), autoDate(atField(r, "scheduledFor")), autoRunState(r), autoTook(atField(r, "durationSec")), autoRunResult(r)}
	}
	c.Out(Table([]string{"RUN", "TRIGGER", "SCHEDULED", "STATE", "TOOK", "RESULT"}, table))
	return ExitOK, nil
}

func cmdAutomationEdit(c *Ctx, a *ParsedArgs) (int, error) {
	body := newObject()
	if err := autoSettingsBody(a, body); err != nil {
		return 0, err
	}
	if err := autoAlertsBody(a, body); err != nil {
		return 0, err
	}
	cron, err := autoScheduleOptions(a)
	if err != nil {
		return 0, err
	}
	if cron != "" {
		body.Set("schedule", cron)
	}
	if tz := autoStr(a, "tz"); tz != nil {
		body.Set("timezone", *tz)
	}
	if raw := autoStr(a, "prompt"); raw != nil {
		prompt, err := autoReadPrompt(c, *raw)
		if err != nil {
			return 0, err
		}
		if jsTrim(prompt) == "" {
			return 0, usageError("The prompt is empty")
		}
		body.Set("prompt", prompt)
	}
	spaceSet, spaceName, err := autoSpaceBody(a)
	if err != nil {
		return 0, err
	}
	if spaceSet {
		body.Set("spaceName", spaceName)
	}
	newName := autoStr(a, "name")
	if body.Len() == 0 && newName == nil {
		return 0, usageError("Nothing to change. Usage: " + specByName["automation edit"].Usage)
	}
	api, err := autoAPI(c, a)
	if err != nil {
		return 0, err
	}
	ref, err := autoArg(a, 0, "<automation>", "automation edit")
	if err != nil {
		return 0, err
	}
	id, oldRef, err := autoResolve(api, ref)
	if err != nil {
		return 0, err
	}
	path := "/automations/" + enc(id)
	var before *Object
	if spaceSet {
		if before, err = autoGet(api, "GET", path, nil); err != nil {
			return 0, err
		}
	}
	var at *Object
	if body.Len() > 0 {
		at, err = autoGet(api, "PATCH", path, body)
		if err != nil {
			named := spaceName
			if named == nil && before != nil {
				if s, ok := atField(before, "spaceName").str(); ok {
					named = &s
				}
			}
			return 0, autoSpaceError(err, named)
		}
	} else if at, err = autoGet(api, "GET", path, nil); err != nil {
		return 0, err
	}
	if newName != nil {
		if _, err := autoGet(api, "POST", "/projects/"+enc(atField(at, "projectId").text())+"/rename", newObject().Set("name", *newName)); err != nil {
			return 0, err
		}
		secret, ignored := atField(at, "webhookSecret"), atField(at, "effortIgnored")
		fresh, err := autoGet(api, "GET", "/automations/"+enc(atField(at, "id").text()), nil)
		if err != nil {
			return 0, err
		}
		if secret.truthy() {
			fresh.Set("webhookSecret", secret.raw)
		}
		if ignored.truthy() {
			fresh.Set("effortIgnored", ignored.raw)
		}
		at = fresh
	}
	boxes, err := autoListBoxes(api)
	if err != nil {
		return 0, err
	}
	modelArg, hasModel := body.Get("modelArg")
	if hasModel {
		autoWarnIgnoredModel(c, modelArg.(string), at)
	}
	effortV, hasEffort := body.Get("effort")
	effort, _ := effortV.(string)
	said := ""
	if hasEffort {
		said = autoEffortWarning(effort, atField(at, "effort"), atField(at, "effortIgnored"))
	}
	if said != "" {
		c.Err("termag: warning: " + said)
	}
	if a.JSON {
		c.Out(JSONText(withRef(autoRefOf(at, boxes), at)))
		return ExitOK, nil
	}
	was := ""
	if newName != nil {
		was = fmt.Sprintf(" (was %s)", oldRef)
	}
	c.Out(fmt.Sprintf("Updated %s%s: %s, %s.", autoRefOf(at, boxes), was, autoTriggersText(at), autoStateOf(at)))
	if hasModel && autoModelApplied(modelArg.(string), at) {
		c.Out("Model: " + autoModelOf(at))
	}
	if hasEffort && said == "" {
		e := atField(at, "effort")
		if e.nullish() {
			c.Out("Effort: the default")
		} else {
			c.Out("Effort: " + e.text())
		}
	}
	if next := atField(at, "next").arr(); len(next) > 0 {
		c.Out("Next runs: " + autoDates(next))
	}
	if before != nil {
		for _, line := range autoSpaceMoveNote(before, at) {
			c.Out(line)
		}
	}
	for _, line := range autoWebhookSecretLines(atField(at, "webhook"), atField(at, "webhookSecret")) {
		c.Out(line)
	}
	return ExitOK, nil
}

func cmdAutomationRun(c *Ctx, a *ParsedArgs) (int, error) {
	api, err := autoAPI(c, a)
	if err != nil {
		return 0, err
	}
	ref, err := autoArg(a, 0, "<automation>", "automation run")
	if err != nil {
		return 0, err
	}
	id, shownRef, err := autoResolve(api, ref)
	if err != nil {
		return 0, err
	}
	res, err := autoGet(api, "POST", "/automations/"+enc(id)+"/run", nil)
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(JSONText(withRef(shownRef, res)))
		return ExitOK, nil
	}
	run := atField(res, "run").obj()
	runID := ""
	if run != nil {
		if v := atField(run, "id"); !v.nullish() {
			runID = v.text()
		}
	}
	decision := atField(res, "decision").obj()
	if atField(decision, "kind").is("pending") {
		wake := ""
		if atField(decision, "wake").truthy() {
			wake = ", which is starting"
		}
		c.Out(fmt.Sprintf("Run %s of %s is waiting for its box%s.", runID, shownRef, wake))
	} else {
		in := ""
		if run != nil {
			if w := atField(run, "workstream"); w.truthy() {
				in = " in " + w.text()
			}
		}
		c.Out(fmt.Sprintf("Started run %s of %s%s.", runID, shownRef, in))
	}
	stopID := runID
	if run == nil || atField(run, "id").nullish() {
		stopID = "<run>"
	}
	c.Out(fmt.Sprintf("Follow it with `termag automation show %s`; stop it with `termag automation stop %s %s`.", shownRef, shownRef, stopID))
	return ExitOK, nil
}

// autoPatch is automation.ts's patch(): sign in, resolve the automation, PATCH it with body.
func autoPatch(c *Ctx, a *ParsedArgs, command string, body *Object) (string, *Object, error) {
	api, err := autoAPI(c, a)
	if err != nil {
		return "", nil, err
	}
	ref, err := autoArg(a, 0, "<automation>", command)
	if err != nil {
		return "", nil, err
	}
	id, shownRef, err := autoResolve(api, ref)
	if err != nil {
		return "", nil, err
	}
	o, err := autoGet(api, "PATCH", "/automations/"+enc(id), body)
	if err != nil {
		return "", nil, err
	}
	return shownRef, o, nil
}

func cmdAutomationPause(c *Ctx, a *ParsedArgs) (int, error) {
	ref, o, err := autoPatch(c, a, "automation pause", newObject().Set("enabled", false))
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(jsJSONText(withRef(ref, o)))
	} else {
		c.Out(fmt.Sprintf("Paused %s; `termag automation resume %s` turns it back on.", ref, ref))
	}
	return ExitOK, nil
}

func cmdAutomationResume(c *Ctx, a *ParsedArgs) (int, error) {
	ref, o, err := autoPatch(c, a, "automation resume", newObject().Set("enabled", true))
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(jsJSONText(withRef(ref, o)))
		return ExitOK, nil
	}
	next := ""
	if list := atField(o, "next").arr(); len(list) > 0 && list[0].truthy() {
		next = " Next run " + autoDate(list[0]) + "."
	}
	c.Out(fmt.Sprintf("Resumed %s.%s", ref, next))
	return ExitOK, nil
}

func cmdAutomationStop(c *Ctx, a *ParsedArgs) (int, error) {
	api, err := autoAPI(c, a)
	if err != nil {
		return 0, err
	}
	ref, err := autoArg(a, 0, "<automation>", "automation stop")
	if err != nil {
		return 0, err
	}
	id, shownRef, err := autoResolve(api, ref)
	if err != nil {
		return 0, err
	}
	runID, err := autoArg(a, 1, "the run (its id, from `termag automation show`)", "automation stop")
	if err != nil {
		return 0, err
	}
	if err := api.Request(context.Background(), "POST", "/automations/"+enc(id)+"/runs/"+enc(runID)+"/stop", nil, nil); err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(JSONText(newObject().Set("ref", shownRef).Set("run", runID).Set("stopped", true)))
	} else {
		c.Out(fmt.Sprintf("Stopped run %s of %s.", runID, shownRef))
	}
	return ExitOK, nil
}

func cmdAutomationRm(c *Ctx, a *ParsedArgs) (int, error) {
	api, err := autoAPI(c, a)
	if err != nil {
		return 0, err
	}
	ref, err := autoArg(a, 0, "<automation>", "automation rm")
	if err != nil {
		return 0, err
	}
	id, shownRef, err := autoResolve(api, ref)
	if err != nil {
		return 0, err
	}
	if err := confirmOrRefuse(c, a, fmt.Sprintf("Delete automation %s (its project is archived, and no more runs start)?", shownRef)); err != nil {
		return 0, err
	}
	if err := api.Request(context.Background(), "DELETE", "/automations/"+enc(id), nil, nil); err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(JSONText(newObject().Set("ref", shownRef).Set("id", id).Set("deleted", true)))
	} else {
		c.Out(fmt.Sprintf("Deleted automation %s.", shownRef))
	}
	return ExitOK, nil
}
