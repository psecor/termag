package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// `termag preview publish`, `preview revoke` and `preview request` (cli/src/preview/command.ts,
// checkout.ts and request.ts): publish a port of a workstream's box as a preview link, revoke one,
// or, as an agent on a box, ask its owner to publish one. `preview run` is in preview_run.go.

func init() {
	register("preview publish", cmdPreviewPublish)
	register("preview revoke", cmdPreviewRevoke)
	register("preview request", cmdPreviewRequest)
}

var (
	previewAudiences = []string{"owner", "people", "link"}
	previewAudience  = map[string]string{
		"owner":  "you and the project's collaborators",
		"people": "the people named, you and the project's collaborators",
		"link":   "anyone signed in to termag with the link",
	}
	previewDigitsRE   = regexp.MustCompile(`^[0-9]+$`)
	previewNotLabelRE = regexp.MustCompile(`[^a-z0-9]+`)
	previewLabelRE    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$`)
)

const previewNotACheckout = "This isn't a termag checkout: run it in a workstream's checkout on its box (~/termag/projects/<project>), or name the project: termag preview publish <box>/<project>[@<workstream>] <port>"

const (
	previewConfirmPoll = 3 * time.Second
	// The confirm lives 10 minutes; a little longer covers the clocks' skew.
	previewConfirmWait = 11 * time.Minute
)

// previewProject is a project from GET /projects: what preview needs of it.
type previewProject struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Ref  string `json:"ref"`
	Box  *struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"box"`
	Workstreams []string `json:"workstreams"`
}

func previewAudienceText(a string) string {
	if t, ok := previewAudience[a]; ok {
		return t
	}
	return a
}

// previewPort is the port checks of publish, request and run: digits only (JS's \d is ASCII), 1 to 65535.
func previewPort(raw string) (float64, error) {
	n, _ := strconv.ParseFloat(raw, 64)
	if !previewDigitsRE.MatchString(raw) || n < 1 || n > 65535 {
		return 0, usageError(fmt.Sprintf("\"%s\" is not a port (1 to 65535)", raw))
	}
	return n, nil
}

// previewSuggestName is suggestName: a hostname label from the project and workstream, "" when nothing usable is left.
func previewSuggestName(project, workstream string) string {
	raw := project + "-" + workstream
	if workstream == "main" {
		raw = project
	}
	label := previewNotLabelRE.ReplaceAllString(jsLowerCase(raw), "-")
	label = strings.TrimLeft(label, "-")
	if len(label) > 40 {
		label = label[:40] // ASCII only by now
	}
	label = strings.TrimRight(label, "-")
	if !previewLabelRE.MatchString(label) {
		return ""
	}
	return label
}

func previewHasWorkstream(p *previewProject, ws string) bool {
	return ws == "main" || contains(p.Workstreams, ws)
}

func previewNoWorkstream(p *previewProject, ws string) error {
	return newErr("not_found", fmt.Sprintf("No workstream \"%s\" in %s (it has %s)", ws, p.Ref, strings.Join(p.Workstreams, ", ")))
}

// previewCwd is process.cwd(): the physical working directory (tests replace it).
var previewCwd = func(c *Ctx) string {
	d, err := attachPhysicalCwd()
	if err != nil {
		return c.Cwd()
	}
	return d
}

// previewRealpath is realpathSync, or the path as given when it can't be resolved.
func previewRealpath(p string) string {
	r, err := filepath.EvalSymlinks(p)
	if err != nil {
		return p
	}
	if !filepath.IsAbs(r) {
		if abs, err := filepath.Abs(r); err == nil {
			return abs
		}
	}
	return r
}

// previewRelative is path.relative: "" for the same directory.
func previewRelative(from, to string) string {
	abs := func(p string) string {
		if filepath.IsAbs(p) {
			return filepath.Clean(p)
		}
		cwd, err := attachPhysicalCwd()
		if err != nil {
			return filepath.Clean(p)
		}
		return filepath.Join(cwd, p)
	}
	rel, err := filepath.Rel(abs(from), abs(to))
	if err != nil || rel == "." {
		return ""
	}
	return rel
}

// previewCheckoutOf is checkout.ts's checkoutOf: the project and workstream dir is in, under
// home's ~/termag/projects; ok false when it is in no checkout. Resolved paths first, then the
// paths as given (symlinked homes and checkouts).
func previewCheckoutOf(dir, home string) (project, workstream string, ok bool) {
	for _, pair := range [][2]string{{previewRealpath(dir), previewRealpath(home)}, {dir, home}} {
		rel := previewRelative(pair[1]+"/termag/projects", pair[0])
		if rel == "" || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
			continue
		}
		parts := strings.Split(rel, "/")
		project := parts[0]
		if project == "" || strings.HasPrefix(project, ".") {
			continue
		}
		if len(parts) > 1 && parts[1] == ".worktrees" {
			if len(parts) < 3 || parts[2] == "" {
				continue
			}
			return project, parts[2], true
		}
		return project, "main", true
	}
	return "", "", false
}

func previewListProjects(api *Api) ([]previewProject, error) {
	var res struct {
		Projects []previewProject `json:"projects"`
	}
	if err := api.Request(context.Background(), "GET", "/projects", nil, &res); err != nil {
		return nil, err
	}
	return res.Projects, nil
}

// previewProjectOfCwd is projectOfCwd: the working directory's project and workstream on the box this runs on.
func previewProjectOfCwd(c *Ctx, s *Session, api *Api) (*previewProject, string, error) {
	project, ws, ok := previewCheckoutOf(previewCwd(c), c.Home)
	box := s.Target.Box
	if !ok || box == nil {
		return nil, "", newErr("usage", previewNotACheckout)
	}
	// Which box this is: its own credential says, whoever is signed in.
	var who struct {
		Credential struct {
			Kind  string  `json:"kind"`
			BoxID *string `json:"boxId"`
		} `json:"credential"`
	}
	if err := (&Api{Host: s.Target.Host, Token: box.Token, Client: c.HTTP}).Request(context.Background(), "GET", "/whoami", nil, &who); err != nil {
		return nil, "", err
	}
	if who.Credential.Kind != "box" || !truthy(who.Credential.BoxID) {
		return nil, "", newErr("usage", previewNotACheckout)
	}
	projects, err := previewListProjects(api)
	if err != nil {
		return nil, "", err
	}
	for i := range projects {
		p := &projects[i]
		if p.Box != nil && p.Box.ID == *who.Credential.BoxID && p.Name == project {
			if !previewHasWorkstream(p, ws) {
				return nil, "", previewNoWorkstream(p, ws)
			}
			return p, ws, nil
		}
	}
	return nil, "", newErr("not_found", fmt.Sprintf("No project \"%s\" on this box. Run `termag project list`.", project))
}

func previewNamedProject(api *Api, ref string) (*previewProject, string, error) {
	parts := strings.Split(ref, "@")
	ws := "main"
	if len(parts) > 1 {
		ws = parts[1]
	}
	p, err := previewResolveProject(api, parts[0])
	if err != nil {
		return nil, "", err
	}
	if !previewHasWorkstream(p, ws) {
		return nil, "", previewNoWorkstream(p, ws)
	}
	return p, ws, nil
}

// previewPublished is the fields of a publish's answer (or a confirm's status) the lines read.
type previewPublished struct {
	Link *struct {
		Name      string   `json:"name"`
		Port      *float64 `json:"port"`
		Audience  string   `json:"audience"`
		ExpiresAt string   `json:"expiresAt"`
		URL       string   `json:"url"`
		Host      *string  `json:"host"`
	} `json:"link"`
	Renewed  bool    `json:"renewed"`
	ShareURL *string `json:"shareUrl"`
	Note     *string `json:"note"`
	// A confirm (a sign-in made on a box sharing beyond you).
	Confirm *struct {
		URL    string `json:"url"`
		Status string `json:"status"`
	} `json:"confirm"`
	Audience string   `json:"audience"`
	Emails   []string `json:"emails"`
	// A confirm's status.
	State   string  `json:"state"`
	Failure *string `json:"failure"`
}

func cmdPreviewPublish(c *Ctx, a *ParsedArgs) (int, error) {
	// `<port>` alone: the project and workstream are the working directory's checkout (P6).
	var ref *string
	portRaw := ""
	switch {
	case len(a.Args) == 1:
		portRaw = a.Args[0]
	case len(a.Args) >= 2:
		ref, portRaw = &a.Args[0], a.Args[1]
	}
	if portRaw == "" {
		return 0, usageError("Name a port. Usage: " + specByName["preview publish"].Usage)
	}
	if ref != nil && !previewRefRE.MatchString(*ref) {
		return 0, usageError(fmt.Sprintf("\"%s\" is not <box>/<project> or <box>/<project>@<workstream>", *ref))
	}
	port, err := previewPort(portRaw)
	if err != nil {
		return 0, err
	}
	audience := "owner"
	if v, ok := a.Str("audience"); ok {
		audience = v
	}
	if !contains(previewAudiences, audience) {
		return 0, usageError("--audience takes " + strings.Join(previewAudiences, ", "))
	}
	emails := a.Lists["email"]
	if len(emails) == 0 {
		if v, ok := a.Str("email"); ok {
			emails = []string{v}
		}
	}
	if audience == "people" && len(emails) == 0 {
		return 0, usageError("--audience people needs at least one --email")
	}
	if audience == "owner" && len(emails) > 0 {
		return 0, usageError("--email names people for --audience people or link")
	}
	var ttl *float64
	if raw, ok := a.Str("ttl"); ok {
		n := jsNumberOf(raw)
		if math.IsNaN(n) || math.IsInf(n, 0) || n != math.Trunc(n) || n < 1 || n > 168 {
			return 0, usageError("--ttl takes a whole number of hours, 1 to 168")
		}
		ttl = &n
	}

	s, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	api, err := authedApi(c, s, 0)
	if err != nil {
		return 0, err
	}
	var project *previewProject
	var ws string
	if ref == nil {
		project, ws, err = previewProjectOfCwd(c, s, api)
	} else {
		project, ws, err = previewNamedProject(api, *ref)
	}
	if err != nil {
		return 0, err
	}
	name, named := a.Str("name")
	if !named {
		name = previewSuggestName(project.Name, ws)
	}
	if name == "" {
		return 0, usageError("Name the link with --name (3 to 40 of a-z, 0-9 and -)")
	}

	body := newObject().Set("project", project.ID).Set("workstream", ws).Set("port", port).Set("name", name).Set("audience", audience)
	if len(emails) > 0 {
		body.Set("emails", emails)
	}
	if ttl != nil {
		body.Set("ttlHours", *ttl)
	}
	if a.Bool("public-host") {
		body.Set("hostMode", "public")
	}
	raw, err := api.RequestRaw(context.Background(), "POST", "/preview-links", body)
	if err != nil {
		return 0, previewsOff(err, project.Ref)
	}
	var pub previewPublished
	_ = json.Unmarshal(raw, &pub)
	where := project.Ref
	if ws != "main" {
		where = project.Ref + "@" + ws
	}
	asSent := func(raw json.RawMessage) string {
		o := newObject()
		if err := o.UnmarshalJSON(raw); err != nil {
			return JSONText(json.RawMessage(raw))
		}
		return JSONText(o)
	}
	if pub.Confirm != nil {
		// A sign-in made on a box: sharing beyond "only me" waits for the person's click.
		statusRaw, status, err := previewWaitForConfirm(c, api, &pub, a.JSON)
		if err != nil {
			return 0, err
		}
		if a.JSON {
			c.Out(asSent(statusRaw))
			return ExitOK, nil
		}
		if status.Link == nil {
			return 0, newErr("failed", "The confirm finished with no link")
		}
		l := status.Link
		c.Out(fmt.Sprintf("Published port %s of %s as %s, for %s, until %s.", previewNum(l.Port), where, l.Name, previewAudienceText(l.Audience), FormatDate(l.ExpiresAt)))
		if truthy(status.ShareURL) {
			c.Out("Share this link; it carries the link's token and is shown only now:\n  " + *status.ShareURL)
		} else {
			c.Out("Share: " + l.URL)
		}
		return ExitOK, nil
	}
	if a.JSON {
		c.Out(asSent(raw))
		return ExitOK, nil
	}
	l := pub.Link
	if l == nil {
		return 0, newErr("failed", "The orchestrator answered the publish with no link")
	}
	verb := "Published"
	if pub.Renewed {
		verb = "Renewed"
	}
	c.Out(fmt.Sprintf("%s port %s of %s as %s, for %s, until %s.", verb, previewNum(l.Port), where, l.Name, previewAudienceText(l.Audience), FormatDate(l.ExpiresAt)))
	if truthy(pub.ShareURL) {
		if l.Audience == "link" && *pub.ShareURL != l.URL {
			c.Out("Share this link; it carries the link's token and is shown only now:\n  " + *pub.ShareURL)
		} else {
			c.Out("Share: " + *pub.ShareURL)
		}
	} else if truthy(pub.Note) {
		c.Out(*pub.Note)
	}
	if truthy(l.Host) {
		c.Out("The app is served at https://" + *l.Host + "/")
	}
	return ExitOK, nil
}

// previewWaitForConfirm prints the confirm link, then polls its status until the person publishes
// or declines in their browser.
func previewWaitForConfirm(c *Ctx, api *Api, p *previewPublished, quiet bool) (json.RawMessage, *previewPublished, error) {
	who := previewAudienceText(p.Audience)
	if p.Audience == "people" && len(p.Emails) > 0 {
		who = strings.Join(p.Emails, ", ")
	}
	say := c.Out
	if quiet {
		say = c.Err
	}
	say(fmt.Sprintf("Open this link to confirm sharing with %s: %s", who, p.Confirm.URL))
	say("(This sign-in was made on a box, so sharing beyond you needs your click in the browser. Waiting…)")
	deadline := c.now().Add(previewConfirmWait)
	every := previewConfirmPoll
	if c.PollInterval > 0 {
		every = c.PollInterval
	}
	for {
		raw, err := api.RequestRaw(context.Background(), "GET", p.Confirm.Status, nil)
		if err != nil {
			return nil, nil, err
		}
		var s previewPublished
		_ = json.Unmarshal(raw, &s)
		switch s.State {
		case "confirmed":
			return raw, &s, nil
		case "declined":
			return nil, nil, newErr("failed", "Declined in the browser; nothing was published")
		case "expired":
			return nil, nil, newErr("timeout", "The confirm link expired after 10 minutes; nothing was published. Run the command again")
		case "failed":
			return nil, nil, newErr("failed", "Confirmed, but the publish was refused: "+strOr(s.Failure, "no reason given"))
		}
		if !c.now().Before(deadline) {
			return nil, nil, newErr("timeout", "Gave up waiting for the confirm; nothing was published")
		}
		d := every
		if left := deadline.Sub(c.now()); left < d {
			d = left
		}
		if d > 0 {
			c.sleep(d)
		}
	}
}

func cmdPreviewRevoke(c *Ctx, a *ParsedArgs) (int, error) {
	if len(a.Args) == 0 || a.Args[0] == "" {
		return 0, usageError("Name the link. Usage: " + specByName["preview revoke"].Usage)
	}
	name := a.Args[0]
	s, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	api, err := authedApi(c, s, 0)
	if err != nil {
		return 0, err
	}
	var res struct {
		Links []struct {
			ID   json.RawMessage `json:"id"`
			Name string          `json:"name"`
			Port *float64        `json:"port"`
		} `json:"links"`
	}
	if err := api.Request(context.Background(), "GET", "/preview-links", nil, &res); err != nil {
		return 0, err
	}
	found := -1
	for i, l := range res.Links {
		if l.Name == name {
			found = i
			break
		}
	}
	if found < 0 {
		return 0, newErr("not_found", fmt.Sprintf("You have no live preview link named \"%s\". Run `termag preview list`.", name))
	}
	link := res.Links[found]
	if err := confirmOrRefuse(c, a, fmt.Sprintf("Revoke %s (port %s), ending it for everyone using it?", link.Name, previewNum(link.Port))); err != nil {
		return 0, err
	}
	var id string
	if json.Unmarshal(link.ID, &id) != nil {
		id = strings.Trim(string(link.ID), `"`)
	}
	var ended struct {
		Link json.RawMessage `json:"link"`
	}
	if err := api.Request(context.Background(), "DELETE", "/preview-links/"+enc(id), nil, &ended); err != nil {
		return 0, err
	}
	var endedName struct {
		Name string `json:"name"`
	}
	if len(ended.Link) == 0 || string(ended.Link) == "null" || json.Unmarshal(ended.Link, &endedName) != nil {
		// Node throws reading the name of a link that isn't there.
		return 0, newErr("failed", fmt.Sprintf("%s was revoked, but the orchestrator sent no link back; run `termag preview list`", name))
	}
	if a.JSON {
		o := newObject()
		lo := newObject()
		_ = lo.UnmarshalJSON(ended.Link)
		c.Out(JSONText(o.Set("link", lo)))
	} else {
		c.Out(fmt.Sprintf("Revoked %s. The name stays yours for 30 days.", endedName.Name))
	}
	return ExitOK, nil
}

// previewUTC is request.ts's utc: `2026-11-23 10:00 UTC`.
func previewUTC(iso string) string {
	return strings.Replace(jsSlicePrefix(iso, 16), "T", " ", 1) + " UTC"
}

func cmdPreviewRequest(c *Ctx, a *ParsedArgs) (int, error) {
	if len(a.Args) == 0 || a.Args[0] == "" {
		return 0, usageError("Name a port. Usage: " + specByName["preview request"].Usage)
	}
	port, err := previewPort(a.Args[0])
	if err != nil {
		return 0, err
	}
	project, ws, ok := previewCheckoutOf(previewCwd(c), c.Home)
	if !ok {
		return 0, usageError("Run this in a workstream's checkout on its box (~/termag/projects/<project>)")
	}
	s, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	box := s.Target.Box
	if box == nil {
		return 0, newErr("usage", "This isn't a termag box: `termag preview request` asks a box's owner, from the box")
	}
	api := &Api{Host: s.Target.Host, Token: box.Token, Client: c.HTTP}
	body := newObject().Set("project", project).Set("workstream", ws).Set("port", port)
	if note, ok := a.Str("note"); ok {
		body.Set("note", note)
	}
	raw, err := api.RequestRaw(context.Background(), "POST", "/preview-link-requests", body)
	if err != nil {
		var ce *CliError
		if errors.As(err, &ce) && ce.Code == "not_found" && ce.Body != nil && ce.Body["code"] == "not_found" {
			return 0, &CliError{Code: "not_found", Message: fmt.Sprintf("Preview link requests aren't available for %s (they're off, or the project isn't on this box)", project),
				Status: ce.Status, Body: ce.Body, RawBody: ce.RawBody}
		}
		return 0, err
	}
	if a.JSON {
		o := newObject()
		if o.UnmarshalJSON(raw) != nil {
			c.Out(CompactJSON(json.RawMessage(raw)))
		} else {
			c.Out(CompactJSON(o))
		}
		return ExitOK, nil
	}
	var asked struct {
		State         string  `json:"state"`
		Repeated      bool    `json:"repeated"`
		DecidedAt     *string `json:"decidedAt"`
		AskAgainAfter *string `json:"askAgainAfter"`
		Request       struct {
			ID        any    `json:"id"`
			ExpiresAt string `json:"expiresAt"`
		} `json:"request"`
	}
	_ = json.Unmarshal(raw, &asked)
	where := project
	if ws != "main" {
		where = project + "@" + ws
	}
	id := jsTemplate(asked.Request.ID)
	p := jsNumber(port)
	if asked.State != "pending" {
		// Answered lately: say how and when, so the agent stops asking. Never the link: only the owner has it.
		when := ""
		if truthy(asked.DecidedAt) {
			when = " at " + previewUTC(*asked.DecidedAt)
		}
		var how string
		switch asked.State {
		case "approved":
			how = fmt.Sprintf("The owner published port %s of %s%s. Ask them for the link; it isn't shown here.", p, where, when)
		case "declined":
			how = fmt.Sprintf("The owner declined sharing port %s of %s%s.", p, where, when)
		default:
			how = fmt.Sprintf("The request to share port %s of %s expired%s without an answer.", p, where, when)
		}
		c.Out(fmt.Sprintf("%s (request %s)", how, id))
		if truthy(asked.AskAgainAfter) {
			c.Out(fmt.Sprintf("They won't be asked about this port again before %s.", previewUTC(*asked.AskAgainAfter)))
		}
		return ExitOK, nil
	}
	if asked.Repeated {
		c.Out(fmt.Sprintf("Port %s of %s is already waiting for the owner (request %s).", p, where, id))
	} else {
		c.Out(fmt.Sprintf("Asked the box's owner to share port %s of %s (request %s).", p, where, id))
	}
	c.Out(fmt.Sprintf("They decide in termag or on Slack, until %s. Nothing is shared until they do.", previewUTC(asked.Request.ExpiresAt)))
	return ExitOK, nil
}

// jsTemplate is `${v}` for a JSON value: a string as is, a number as JS prints it, null as "null".
func jsTemplate(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case string:
		return x
	case float64:
		return jsNumber(x)
	case bool:
		return strconv.FormatBool(x)
	default:
		return fmt.Sprint(x)
	}
}
