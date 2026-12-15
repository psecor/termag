package cli

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"unicode"
)

// `termag process needs-you|answer|delegate|forward`: what agent
// processes wait on you for, across your projects, and your answers (backend
// services/agentProcesses/userTasks.ts). An item is named as the list prints it: task:<id> or incident:<id>.

func init() {
	register("process needs-you", cmdProcessNeedsYou)
	register("process answer", cmdProcessAnswer)
	register("process delegate", cmdProcessDelegate)
	register("process forward", cmdProcessForward)
}

type needsYouPerson struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Email string `json:"email"`
}

type needsYouItem struct {
	ID             string `json:"id"`
	Kind           string `json:"kind"`
	Title          string `json:"title"`
	Question       string `json:"question"`
	Evidence       string `json:"evidence"`
	Recommendation string `json:"recommendation"`
	Choices        []struct {
		ID    string `json:"id"`
		Label string `json:"label"`
	} `json:"choices"`
	FreeText bool            `json:"freeText"`
	Due      string          `json:"due"`
	Assignee *needsYouPerson `json:"assignee"`
	Forwards []struct {
		By    needsYouPerson `json:"by"`
		To    needsYouPerson `json:"to"`
		Note  string         `json:"note"`
		ToYou bool           `json:"toYou"`
	} `json:"forwards"`
	ForwardedToYou bool   `json:"forwardedToYou"`
	CanAnswer      bool   `json:"canAnswer"`
	WhyNot         string `json:"whyNot"`
	Process        struct {
		Ref string `json:"ref"`
	} `json:"process"`
	Instance *struct {
		ID          string `json:"id"`
		BusinessKey string `json:"businessKey"`
		Version     *int   `json:"version"`
	} `json:"instance"`
	Project struct {
		Name string `json:"name"`
		Role string `json:"role"`
	} `json:"project"`
}

var needsYouKinds = map[string]string{
	"question": "QUESTION", "needs_person": "ASKS", "failure": "FAILED", "incident": "INCIDENT",
	"creator_unavailable": "CREATOR", "suspended": "SUSPENDED",
}

func (i needsYouItem) print(c *Ctx) {
	kind := needsYouKinds[i.Kind]
	if kind == "" {
		kind = strings.ToUpper(i.Kind)
	}
	// Everything printed comes from the engine or from people, so it goes through needsYouLine, which drops terminal controls.
	where := needsYouLine(i.Project.Name, 120) + " / " + needsYouLine(i.Process.Ref, 120)
	if i.Instance != nil && i.Instance.BusinessKey != "" {
		where += " / " + needsYouLine(i.Instance.BusinessKey, 120)
	}
	c.Out(fmt.Sprintf("%-9s %s", needsYouLine(kind, 40), needsYouLine(i.Title, 200)))
	c.Out("          " + where)
	if i.Evidence != "" && i.Evidence != i.Title {
		c.Out("          " + needsYouLine(i.Evidence, 200))
	}
	if i.Recommendation != "" {
		c.Out("          " + needsYouLine(i.Recommendation, 200))
	}
	if i.Due != "" {
		c.Out("          due " + needsYouLine(i.Due, 60))
	}
	if i.ForwardedToYou {
		for _, f := range i.Forwards {
			if !f.ToYou {
				continue
			}
			note := ""
			if f.Note != "" {
				note = ": " + needsYouLine(f.Note, 160)
			}
			c.Out(fmt.Sprintf("          forwarded to you by %s%s", needsYouLine(f.By.Name, 120), note))
		}
	}
	id := needsYouLine(i.ID, 120)
	if (len(i.Choices) > 0 || i.FreeText) && i.CanAnswer {
		// One command a person can run as printed: a choice goes where <choice> is.
		if len(i.Choices) > 0 {
			ids := make([]string, 0, len(i.Choices))
			for _, ch := range i.Choices {
				ids = append(ids, needsYouLine(ch.ID, 60))
			}
			c.Out(fmt.Sprintf("          answer: termag process answer %s <choice>", id))
			c.Out("          choices: " + strings.Join(ids, ", "))
		}
		if i.FreeText {
			c.Out(fmt.Sprintf("          answer: termag process answer %s --text \"<your words>\"", id))
		}
		return
	}
	if i.WhyNot != "" {
		c.Out("          " + needsYouLine(i.WhyNot, 200))
	}
	c.Out("          " + id)
}

// needsYouLine is s on one line, without terminal controls or invisible format characters, cut to max runes.
func needsYouLine(s string, max int) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && !unicode.IsSpace(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, s)
	s = strings.Join(strings.Fields(s), " ")
	if len([]rune(s)) > max {
		return string([]rune(s)[:max-1]) + "…"
	}
	return s
}

// needsYouItemPath turns task:<id> or incident:<id> into the API's path for it.
func needsYouItemPath(a *ParsedArgs, usage string) (string, error) {
	if len(a.Args) == 0 {
		return "", usageError("Name the item as `termag process needs-you` prints it, task:<id> or incident:<id>. Usage: " + usage)
	}
	kind, id, ok := strings.Cut(a.Args[0], ":")
	if !ok || id == "" || (kind != "task" && kind != "incident") {
		return "", usageError("Name the item as task:<id> or incident:<id>. Usage: " + usage)
	}
	segment := "tasks"
	if kind == "incident" {
		segment = "incidents"
	}
	return "/" + segment + "/" + url.PathEscape(id), nil
}

func cmdProcessNeedsYou(c *Ctx, a *ParsedArgs) (int, error) {
	api, err := processApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, done, err := processCall(c, a, api, http.MethodGet, "/needs-you", nil)
	if err != nil || done {
		return 0, err
	}
	var r struct {
		Items []needsYouItem `json:"items"`
	}
	_ = json.Unmarshal(raw, &r)
	if len(r.Items) == 0 {
		c.Out("Nothing is waiting on you.")
		return ExitOK, nil
	}
	for n, i := range r.Items {
		if n > 0 {
			c.Out("")
		}
		i.print(c)
	}
	return ExitOK, nil
}

func cmdProcessAnswer(c *Ctx, a *ParsedArgs) (int, error) {
	usage := specByName["process answer"].Usage
	path, err := needsYouItemPath(a, usage)
	if err != nil {
		return 0, err
	}
	body := map[string]string{}
	if len(a.Args) > 1 {
		body["choice"] = a.Args[1]
	}
	if t, ok := a.Str("text"); ok {
		body["text"] = t
	}
	if n, ok := a.Str("note"); ok {
		body["note"] = n
	}
	if body["choice"] == "" && body["text"] == "" {
		return 0, usageError("Give your answer: one of the item's answers, or --text for an agent step's question. Usage: " + usage)
	}
	api, err := processApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, done, err := processCall(c, a, api, http.MethodPost, path+"/answer", body)
	if err != nil || done {
		return 0, err
	}
	var r struct {
		Late     bool   `json:"late"`
		RecordID string `json:"recordId"`
		EndedAt  string `json:"endedAt"`
	}
	_ = json.Unmarshal(raw, &r)
	if !r.Late {
		c.Out("Answered " + a.Args[0] + ".")
		return ExitOK, nil
	}
	c.Out(fmt.Sprintf("Too late: %s had already ended (%s), so your answer is kept as late-answer record %s on its instance; later steps see it with the instance's other records.", a.Args[0], r.EndedAt, r.RecordID))
	return ExitOK, nil
}

func cmdProcessDelegate(c *Ctx, a *ParsedArgs) (int, error) {
	usage := specByName["process delegate"].Usage
	path, err := needsYouItemPath(a, usage)
	if err != nil {
		return 0, err
	}
	body := map[string]any{}
	switch {
	case a.Bool("release"):
		body["to"] = nil
	case len(a.Args) > 1:
		body["to"] = a.Args[1]
	default:
		return 0, usageError("Name the member to hand it to, by email, or --release to give it back. Usage: " + usage)
	}
	api, err := processApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, done, err := processCall(c, a, api, http.MethodPost, path+"/delegate", body)
	if err != nil || done {
		return 0, err
	}
	var r struct {
		Assignee *needsYouPerson `json:"assignee"`
	}
	_ = json.Unmarshal(raw, &r)
	if r.Assignee == nil {
		c.Out("Gave " + a.Args[0] + " back: anyone who could answer it can.")
	} else {
		c.Out(fmt.Sprintf("Delegated %s to %s: they answer it now (or a project owner does).", a.Args[0], r.Assignee.Name))
	}
	return ExitOK, nil
}

func cmdProcessForward(c *Ctx, a *ParsedArgs) (int, error) {
	usage := specByName["process forward"].Usage
	path, err := needsYouItemPath(a, usage)
	if err != nil {
		return 0, err
	}
	if len(a.Args) < 2 {
		return 0, usageError("Name the member to forward it to, by email. Usage: " + usage)
	}
	body := map[string]string{"to": a.Args[1]}
	if n, ok := a.Str("note"); ok {
		body["note"] = n
	}
	api, err := processApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, done, err := processCall(c, a, api, http.MethodPost, path+"/forward", body)
	if err != nil || done {
		return 0, err
	}
	var r struct {
		To needsYouPerson `json:"to"`
	}
	_ = json.Unmarshal(raw, &r)
	c.Out(fmt.Sprintf("Forwarded %s to %s: it heads their Needs-you, and anyone who could answer it still can.", a.Args[0], r.To.Name))
	return ExitOK, nil
}
