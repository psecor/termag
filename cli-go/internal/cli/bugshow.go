package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

// `termag bug show` and `termag bug triage` (cli/src/bug.ts): an admin's read of one termag bug
// report with its history, and its triage, on their own box with the box's own credential
// (bugAdminApi). Under --json the report is printed as the orchestrator sent it.

func init() {
	register("bug show", cmdBugShow)
	register("bug triage", cmdBugTriage)
}

var bugIDRE = regexp.MustCompile(`^[A-Za-z0-9_-]{1,80}$`)

// bugReportID is bug.ts's reportId: the first positional, trimmed, checked before any request.
func bugReportID(a *ParsedArgs, command string) (string, error) {
	id := ""
	if len(a.Args) > 0 {
		id = jsTrim(a.Args[0])
	}
	if id == "" {
		return "", usageError(fmt.Sprintf("Missing <id>. Usage: %s", specByName[command].Usage))
	}
	if !bugIDRE.MatchString(id) {
		return "", usageError("Not a bug report id: " + id)
	}
	return id, nil
}

// bugDetail is the fields printDetail reads of GET /bug-reports/:id.
type bugDetail struct {
	Report struct {
		ID                   string   `json:"id"`
		Title                string   `json:"title"`
		Body                 string   `json:"body"`
		Status               string   `json:"status"`
		Severity             string   `json:"severity"`
		Area                 string   `json:"area"`
		CreatedAt            string   `json:"createdAt"`
		Command              *string  `json:"command"`
		ErrorOutput          *string  `json:"errorOutput"`
		LinkURL              *string  `json:"linkUrl"`
		DuplicateOfID        *string  `json:"duplicateOfId"`
		Workstream           *string  `json:"workstream"`
		Credential           string   `json:"credential"`
		AgentProvider        *string  `json:"agentProvider"`
		AgentModel           *string  `json:"agentModel"`
		AgentVersion         *string  `json:"agentVersion"`
		CliVersion           *string  `json:"cliVersion"`
		BoxAgentCommit       *string  `json:"boxAgentCommit"`
		BoxAgentCapabilities []string `json:"boxAgentCapabilities"`
		BoxImage             *string  `json:"boxImage"`
		Redacted             []string `json:"redacted"`
	} `json:"report"`
	Reporter struct {
		User    string  `json:"user"`
		Box     *string `json:"box"`
		Project *string `json:"project"`
	} `json:"reporter"`
	Events []struct {
		Actor         string  `json:"actor"`
		CreatedAt     string  `json:"createdAt"`
		Status        *string `json:"status"`
		DuplicateOfID *string `json:"duplicateOfId"`
		LinkURL       *string `json:"linkUrl"`
		Note          *string `json:"note"`
	} `json:"events"`
	DuplicateOf *struct {
		ID    string `json:"id"`
		Title string `json:"title"`
	} `json:"duplicateOf"`
	Duplicates []struct {
		ID string `json:"id"`
	} `json:"duplicates"`
}

// orDash is `v ?? '-'`: only null (or absent) is a dash; an empty string stays empty.
func orDash(p *string) string {
	if p == nil {
		return "-"
	}
	return *p
}

func jsTrimEnd(s string) string { return strings.TrimRightFunc(s, isJSWhitespace) }

func bugPrintDetail(c *Ctx, d *bugDetail) {
	r := &d.Report
	var agentParts []string
	for _, p := range []*string{r.AgentProvider, r.AgentVersion, r.AgentModel} {
		if truthy(p) {
			agentParts = append(agentParts, *p)
		}
	}
	agent := strings.Join(agentParts, ", ")
	status := r.Status
	if d.DuplicateOf != nil {
		status += fmt.Sprintf(" of %s (%s)", d.DuplicateOf.ID, bugOneLine(d.DuplicateOf.Title, 60))
	}
	cred := "a sign-in"
	if r.Credential == "box" {
		cred = "a box token"
	}
	project := "-"
	if truthy(d.Reporter.Project) {
		project = *d.Reporter.Project
		if truthy(r.Workstream) {
			project += " (" + *r.Workstream + ")"
		}
	}
	if agent == "" {
		agent = "-"
	}
	caps := "-"
	if len(r.BoxAgentCapabilities) > 0 {
		caps = strings.Join(r.BoxAgentCapabilities, " ")
	}
	rows := [][2]string{
		{"Report", r.ID},
		{"Title", r.Title},
		{"Status", status},
		{"Severity", r.Severity},
		{"Area", r.Area},
		{"Filed", fmt.Sprintf("%s by %s with %s", FormatDate(r.CreatedAt), d.Reporter.User, cred)},
		{"Box", orDash(d.Reporter.Box)},
		{"Project", project},
		{"Agent", agent},
		{"CLI", orDash(r.CliVersion)},
		{"Box agent", orDash(r.BoxAgentCommit)},
		{"Capabilities", caps},
		{"Box image", orDash(r.BoxImage)},
		{"Link", orDash(r.LinkURL)},
	}
	if len(r.Redacted) > 0 {
		rows = append(rows, [2]string{"Redacted", strings.Join(r.Redacted, ", ")})
	}
	if len(d.Duplicates) > 0 {
		ids := make([]string, len(d.Duplicates))
		for i, x := range d.Duplicates {
			ids[i] = x.ID
		}
		rows = append(rows, [2]string{"Duplicates", strings.Join(ids, ", ")})
	}
	width := 0
	for _, row := range rows {
		if len(row[0]) > width {
			width = len(row[0])
		}
	}
	width++
	for _, row := range rows {
		c.Out(fmt.Sprintf("%-*s %s", width, row[0]+":", row[1]))
	}
	if truthy(r.Command) {
		c.Out("")
		c.Out("Command:")
		c.Out("  " + *r.Command)
	}
	if truthy(r.ErrorOutput) {
		c.Out("")
		c.Out("Error output:")
		c.Out(jsTrimEnd(*r.ErrorOutput))
	}
	c.Out("")
	c.Out(jsTrimEnd(r.Body))
	c.Out("")
	if len(d.Events) == 0 {
		c.Out("Not triaged yet.")
		return
	}
	c.Out("History:")
	for _, e := range d.Events {
		var what []string
		if truthy(e.Status) {
			s := "status " + *e.Status
			if *e.Status == "duplicate" && truthy(e.DuplicateOfID) {
				s += " of " + *e.DuplicateOfID
			}
			what = append(what, s)
		}
		// An empty linkUrl is the link cleared; null, the link left as it was.
		if e.LinkURL != nil && *e.LinkURL == "" {
			what = append(what, "cleared the link")
		} else if truthy(e.LinkURL) {
			what = append(what, "link "+*e.LinkURL)
		}
		if truthy(e.Note) {
			what = append(what, `"`+bugOneLine(*e.Note, 120)+`"`)
		}
		line := strings.Join(what, ", ")
		if line == "" {
			line = "changed"
		}
		c.Out(fmt.Sprintf("  %s  %s: %s", FormatDate(e.CreatedAt), e.Actor, line))
	}
}

func cmdBugShow(c *Ctx, a *ParsedArgs) (int, error) {
	id, err := bugReportID(a, "bug show")
	if err != nil {
		return 0, err
	}
	api, err := bugAdminApi(c, a)
	if err != nil {
		return 0, err
	}
	var raw json.RawMessage
	if err := api.Request(context.Background(), "GET", "/bug-reports/"+enc(id), nil, &raw); err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(JSONText(raw))
		return ExitOK, nil
	}
	// An answer with no report (GET /bug-reports/counts, whose route sits before /:id, answers the
	// totals) makes Node's printDetail throw a TypeError on report fields (exit 1, nothing on stdout);
	// Go exits 1 too, saying so, rather than print an empty report. --json prints it as sent, as Node.
	var probe struct {
		Report json.RawMessage `json:"report"`
	}
	if err := json.Unmarshal(raw, &probe); err != nil || probe.Report == nil || string(probe.Report) == "null" {
		return 0, newErr("failed", fmt.Sprintf("%s is not a bug report: the orchestrator answered with no report; `termag bug list` lists them", id))
	}
	var d bugDetail
	if err := json.Unmarshal(raw, &d); err != nil {
		return 0, newErr("failed", err.Error())
	}
	bugPrintDetail(c, &d)
	return ExitOK, nil
}

func cmdBugTriage(c *Ctx, a *ParsedArgs) (int, error) {
	id, err := bugReportID(a, "bug triage")
	if err != nil {
		return 0, err
	}
	// Key order as the Node object's: status, duplicateOf, link, note.
	body := newObject()
	if _, ok := a.Str("status"); ok {
		s, err := bugOneOf(a, "status", bugStatuses)
		if err != nil {
			return 0, err
		}
		body.Set("status", s)
	}
	if dup, ok := a.Str("duplicate-of"); ok {
		body.Set("duplicateOf", jsTrim(dup))
	}
	if link, ok := a.Str("link"); ok {
		body.Set("link", jsTrim(link))
	}
	if note, ok := a.Str("note"); ok {
		body.Set("note", note)
	}
	if body.Len() == 0 {
		return 0, usageError("Nothing to change. Usage: " + specByName["bug triage"].Usage)
	}
	api, err := bugAdminApi(c, a)
	if err != nil {
		return 0, err
	}
	var res struct {
		Report json.RawMessage `json:"report"`
	}
	if err := api.Request(context.Background(), "PATCH", "/bug-reports/"+enc(id), body, &res); err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(JSONText(res.Report))
		return ExitOK, nil
	}
	var r struct {
		ID            string  `json:"id"`
		Status        string  `json:"status"`
		DuplicateOfID *string `json:"duplicateOfId"`
		LinkURL       *string `json:"linkUrl"`
	}
	_ = json.Unmarshal(res.Report, &r)
	parts := []string{"status " + r.Status}
	if truthy(r.DuplicateOfID) {
		parts[0] += " of " + *r.DuplicateOfID
	}
	if truthy(r.LinkURL) {
		parts = append(parts, "link "+*r.LinkURL)
	}
	c.Out(fmt.Sprintf("Triaged %s: %s.", r.ID, strings.Join(parts, ", ")))
	return ExitOK, nil
}
