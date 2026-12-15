package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"
)

// `termag bug list` (cli/src/bug.ts): an admin's list of termag bug reports, on their own box.

func init() { register("bug list", cmdBugList) }

var (
	bugStatuses = []string{"new", "triaged", "duplicate", "fixed", "wontfix"}
	bugOpen     = []string{"new", "triaged"}
	bugLimitRE  = regexp.MustCompile(`^\d+$`)
)

// bugListOption is bug.ts's listOption: a comma list of allowed values (and aliases), checked here so
// a typo is a usage error, not a round trip; "" when absent or empty.
func bugListOption(a *ParsedArgs, name string, allowed []string, aliases map[string][]string, aliasOrder []string) (string, error) {
	raw, ok := a.Str(name)
	if !ok {
		return "", nil
	}
	var out []string
	seen := map[string]bool{}
	add := func(v string) {
		if !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	for _, part := range strings.Split(raw, ",") {
		part = jsTrim(part)
		if part == "" {
			continue
		}
		if al, ok := aliases[part]; ok {
			for _, v := range al {
				add(v)
			}
			continue
		}
		found := false
		for _, x := range allowed {
			if x == part {
				found = true
			}
		}
		if !found {
			return "", usageError(fmt.Sprintf("--%s takes %s (comma-separated)", name, strings.Join(append(append([]string{}, allowed...), aliasOrder...), ", ")))
		}
		add(part)
	}
	return strings.Join(out, ","), nil
}

// bugOneLine is bug.ts's oneLine: whitespace runs to one space, trimmed, cut to max UTF-16 units with an ellipsis.
func bugOneLine(s string, max int) string {
	t := jsTrim(jsSpaceRun.ReplaceAllString(s, " "))
	if len(utf16.Encode([]rune(t))) > max {
		return jsSliceUnits(t, max-1) + "…"
	}
	return t
}

// bugAdminApi: the reads and the triage take a box's own credential only, so on a box its token
// wins even over a `termag login` (which authedApi would prefer); off a box, the sign-in goes and the
// orchestrator says why it is refused.
func bugAdminApi(c *Ctx, a *ParsedArgs) (*Api, error) {
	s, err := newSession(c, a)
	if err != nil {
		return nil, err
	}
	if s.Target.Box != nil {
		return &Api{Host: s.Target.Host, Token: s.Target.Box.Token, Client: c.HTTP}, nil
	}
	return authedApi(c, s, 0)
}

func cmdBugList(c *Ctx, a *ParsedArgs) (int, error) {
	var pairs []string
	status, err := bugListOption(a, "status", bugStatuses, map[string][]string{"open": bugOpen}, []string{"open"})
	if err != nil {
		return 0, err
	}
	area, err := bugListOption(a, "area", bugAreas, nil, nil)
	if err != nil {
		return 0, err
	}
	severity, err := bugListOption(a, "severity", bugSeverities, nil, nil)
	if err != nil {
		return 0, err
	}
	if status != "" {
		pairs = append(pairs, "status", status)
	}
	if area != "" {
		pairs = append(pairs, "area", area)
	}
	if severity != "" {
		pairs = append(pairs, "severity", severity)
	}
	if q, ok := a.Str("q"); ok {
		if q = jsTrim(q); q != "" {
			pairs = append(pairs, "q", q)
		}
	}
	limit, ok := a.Str("limit")
	if !ok {
		limit = "50"
	}
	n, _ := strconv.ParseFloat(limit, 64)
	if !bugLimitRE.MatchString(limit) || n < 1 || n > 500 {
		return 0, usageError("--limit is a whole number from 1 to 500")
	}
	pairs = append(pairs, "limit", limit)

	api, err := bugAdminApi(c, a)
	if err != nil {
		return 0, err
	}
	var res struct {
		Reports []json.RawMessage `json:"reports"`
	}
	if err := api.Request(context.Background(), "GET", "/bug-reports?"+query(pairs...), nil, &res); err != nil {
		return 0, err
	}
	if res.Reports == nil {
		res.Reports = []json.RawMessage{}
	}
	if a.JSON {
		c.Out(JSONText(res.Reports))
		return ExitOK, nil
	}
	if len(res.Reports) == 0 {
		c.Out("No bug reports match.")
		return ExitOK, nil
	}
	rows := make([][]string, 0, len(res.Reports))
	for _, raw := range res.Reports {
		var r struct {
			ID            string  `json:"id"`
			Title         string  `json:"title"`
			Status        string  `json:"status"`
			Severity      string  `json:"severity"`
			Area          string  `json:"area"`
			CreatedAt     string  `json:"createdAt"`
			Reporter      string  `json:"reporter"`
			Box           *string `json:"box"`
			DuplicateOfID *string `json:"duplicateOfId"`
		}
		_ = json.Unmarshal(raw, &r)
		status := r.Status
		if r.Status == "duplicate" && truthy(r.DuplicateOfID) {
			status = "dup of " + *r.DuplicateOfID
		}
		reporter := r.Reporter
		if truthy(r.Box) {
			reporter = fmt.Sprintf("%s (%s)", r.Reporter, *r.Box)
		}
		rows = append(rows, []string{r.ID, status, r.Severity, r.Area, FormatDate(r.CreatedAt), reporter, bugOneLine(r.Title, 80)})
	}
	c.Out(Table([]string{"ID", "STATUS", "SEV", "AREA", "FILED", "REPORTER", "TITLE"}, rows))
	return ExitOK, nil
}
