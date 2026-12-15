package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// `termag preview list [<box>/<project>]` (cli/src/preview/command.ts's cmdList): your live preview
// links, or one project's links and the agents' pending requests for one. Publish, revoke and request are in
// preview_publish.go, run in preview_run.go.

func init() { register("preview list", cmdPreviewList) }

// previewRefRE is command.ts's REF_RE. Its \s is JS's, Unicode white space and line terminators,
// spelled out: RE2's \s is ASCII only, so a pasted no-break space would pass and be looked up.
const previewJSSpace = `\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

var previewRefRE = regexp.MustCompile(`^[^/@` + previewJSSpace + `]+/[^/@` + previewJSSpace + `]+(@[A-Za-z0-9_-]+)?$`)

const previewNoLinks = "No live preview links. Publish one with `termag preview publish <port>` in a checkout on its box, or `termag preview publish <box>/<project> <port>`."

var previewHeaders = []string{"NAME", "PORT", "WORKSTREAM", "AUDIENCE", "EXPIRES", "VIEWERS", "URL"}

// previewLink is the fields of a PreviewLinkView the table shows.
type previewLink struct {
	Name       string   `json:"name"`
	Port       *float64 `json:"port"`
	Workstream *string  `json:"workstream"`
	Audience   string   `json:"audience"`
	Live       bool     `json:"live"`
	ExpiresAt  string   `json:"expiresAt"`
	EndReason  *string  `json:"endReason"`
	URL        string   `json:"url"`
	Viewers    []struct {
		RevokedAt *string `json:"revokedAt"`
	} `json:"viewers"`
}

func previewRows(links []previewLink) [][]string {
	rows := make([][]string, 0, len(links))
	for _, l := range links {
		expires := FormatDate(l.ExpiresAt)
		if !l.Live {
			expires = strOr(l.EndReason, "ended")
		}
		viewers := 0
		for _, v := range l.Viewers {
			if !truthy(v.RevokedAt) {
				viewers++
			}
		}
		rows = append(rows, []string{l.Name, previewNum(l.Port), strOr(l.Workstream, "-"), l.Audience, expires, strconv.Itoa(viewers), l.URL})
	}
	return rows
}

// previewNum is a number as a JS template literal prints it; null as "null".
func previewNum(p *float64) string {
	if p == nil {
		return "null"
	}
	return jsNumber(*p)
}

// previewResolveProject is lifecycle.ts's resolveProject: the box by name then id, then its project.
func previewResolveProject(api *Api, ref string) (*previewProject, error) {
	parts := strings.Split(ref, "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return nil, usageError(fmt.Sprintf("\"%s\" is not a project; name one as <box>/<project>", ref))
	}
	var boxes struct {
		Boxes []ConnectBox `json:"boxes"`
	}
	var projects struct {
		Projects []previewProject `json:"projects"`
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
		if p := &projects.Projects[i]; p.Box != nil && p.Box.ID == box.ID && p.Name == parts[1] {
			return p, nil
		}
	}
	return nil, newErr("not_found", fmt.Sprintf("No project \"%s\" on %s. Run `termag project list`.", parts[1], box.Name))
}

// previewsOff is command.ts's: the orchestrator's bare 404 for a project it won't list previews of.
func previewsOff(err error, where string) error {
	var ce *CliError
	if errors.As(err, &ce) && ce.Code == "not_found" && ce.Body != nil && ce.Body["code"] == "not_found" && ce.Message == "Not found" {
		return &CliError{Code: "not_found", Message: fmt.Sprintf("Preview links aren't available for %s (they're off, or it isn't your project or shared with you)", where),
			Status: ce.Status, Body: ce.Body, RawBody: ce.RawBody}
	}
	return err
}

func cmdPreviewList(c *Ctx, a *ParsedArgs) (int, error) {
	s, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	api, err := authedApi(c, s, 0)
	if err != nil {
		return 0, err
	}
	if len(a.Args) == 0 {
		var res struct {
			Links json.RawMessage `json:"links"`
		}
		if err := api.Request(context.Background(), "GET", "/preview-links", nil, &res); err != nil {
			return 0, err
		}
		if a.JSON {
			// json({ links }): only the links, whatever else the answer holds.
			o := newObject()
			if res.Links != nil {
				o.Set("links", res.Links)
			}
			c.Out(JSONText(o))
			return ExitOK, nil
		}
		var links []previewLink
		_ = json.Unmarshal(res.Links, &links)
		if len(links) == 0 {
			c.Out(previewNoLinks)
			return ExitOK, nil
		}
		c.Out(Table(previewHeaders, previewRows(links)))
		return ExitOK, nil
	}
	ref := a.Args[0]
	if !previewRefRE.MatchString(ref) || strings.Contains(ref, "@") {
		return 0, usageError(fmt.Sprintf("\"%s\" is not <box>/<project>", ref))
	}
	project, err := previewResolveProject(api, ref)
	if err != nil {
		return 0, err
	}
	raw, err := api.RequestRaw(context.Background(), "GET", "/preview-links?project="+enc(project.ID), nil)
	if err != nil {
		return 0, previewsOff(err, project.Ref)
	}
	if a.JSON {
		// The whole answer, in its own key order.
		o := newObject()
		if err := o.UnmarshalJSON(raw); err != nil {
			return 0, newErr("failed", "Unexpected /preview-links answer")
		}
		c.Out(JSONText(o))
		return ExitOK, nil
	}
	var listed struct {
		Links    []previewLink `json:"links"`
		Requests []struct {
			Port      *float64 `json:"port"`
			Note      *string  `json:"note"`
			CreatedAt string   `json:"createdAt"`
		} `json:"requests"`
	}
	_ = json.Unmarshal(raw, &listed)
	if len(listed.Links) == 0 {
		c.Out(fmt.Sprintf("No preview links in %s.", project.Ref))
	} else {
		c.Out(Table(previewHeaders, previewRows(listed.Links)))
	}
	if len(listed.Requests) > 0 {
		c.Out("")
		c.Out("Pending agent requests (publish one in the web UI):")
		// The agent's note is its own words: shown as given (quoted as JSON), after the port.
		for _, r := range listed.Requests {
			note := ""
			if truthy(r.Note) {
				note = ": " + CompactJSON(*r.Note)
			}
			c.Out(fmt.Sprintf("  port %s%s (%s)", previewNum(r.Port), note, FormatDate(r.CreatedAt)))
		}
	}
	return ExitOK, nil
}
