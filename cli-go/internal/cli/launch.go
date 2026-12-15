package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
)

// `termag launch` (backend routes/cliLaunch.ts, services/sessionLaunch.ts): a new
// session of the caller's own, started from the one this runs in, with a title and a first prompt. The
// Go CLI runs it alone: cli/src/args.ts declares it for its help and the generated spec, with no Node
// handler. It says which session it runs in (sendSender, as `termag send` does), posts once and prints
// the new session's address. Never sent again on a dropped connection: a second POST is a second session.

func init() { register("launch", cmdLaunch) }

const (
	launchMaxText        = 100_000
	launchRequestTimeout = 120 * time.Second
)

// launchRethrow names the 404s (the flag off, an orchestrator without the route), then is sendRethrow:
// a refusal's code goes into the message and becomes `refusal`.
func launchRethrow(err error) error {
	var ce *CliError
	if !errors.As(err, &ce) || ce.Status != 404 || ce.Body == nil {
		return sendRethrow(err)
	}
	switch ce.Body["code"] {
	case "agents-panel-off":
		return &CliError{Code: "not_found", Message: "termag launch isn't on for you on this orchestrator (chat-agents-panel-enabled)", Status: 404,
			Body: map[string]any{"refusal": "agents-panel-off"}}
	case "not_found":
		if msg, ok := ce.Body["error"].(string); ok && strings.HasPrefix(msg, "No such CLI endpoint") {
			return &CliError{Code: "not_found", Message: "This orchestrator has no termag launch yet; it is older than this CLI", Status: 404}
		}
	}
	return sendRethrow(err)
}

func cmdLaunch(c *Ctx, a *ParsedArgs) (int, error) {
	usage := specByName["launch"].Usage
	title, hasTitle := trimmedOpt(a, "title")
	if !hasTitle || title == "" {
		return 0, usageError("Give the new session a title with --title. Usage: " + usage)
	}
	if len(a.Args) == 0 {
		return 0, usageError("Give the first prompt as an argument, or `-` to read it from stdin. Usage: " + usage)
	}
	text := a.Args[0]
	if text == "-" {
		if c.Stdin == nil {
			return 0, newErr("failed", "Cannot read stdin here")
		}
		raw, err := io.ReadAll(c.Stdin)
		if err != nil {
			return 0, newErr("failed", err.Error())
		}
		text = nodeUTF8(raw)
	}
	if jsTrim(text) == "" {
		return 0, usageError("The prompt is empty")
	}
	if jsLen(text) > launchMaxText {
		return 0, usageError(fmt.Sprintf("The prompt is at most %d characters", launchMaxText))
	}

	sess, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	api, err := authedApi(c, sess, launchRequestTimeout)
	if err != nil {
		return 0, err
	}
	body := newObject().Set("title", title).Set("text", text)
	if s := sendSender(c); s != nil {
		body.Set("sender", s)
	}
	raw, err := api.RequestRaw(context.Background(), "POST", "/launch", body)
	if err != nil {
		return 0, launchRethrow(err)
	}
	if a.JSON {
		o := newObject()
		_ = o.UnmarshalJSON(raw)
		c.Out(JSONText(o))
		return ExitOK, nil
	}
	var made struct {
		Address     string `json:"address"`
		ProjectName string `json:"projectName"`
		Title       string `json:"title"`
		Box         *struct {
			Name *string `json:"name"`
		} `json:"box"`
		Placement struct {
			AutoWanted string `json:"autoWanted"`
		} `json:"placement"`
		Model struct {
			Provider   string  `json:"provider"`
			Model      *string `json:"model"`
			FromCaller bool    `json:"fromCaller"`
		} `json:"model"`
		FirstMessage struct {
			Outcome string `json:"outcome"`
			Error   string `json:"error"`
		} `json:"firstMessage"`
		ReadOnlyBecause string `json:"readOnlyBecause"`
	}
	_ = json.Unmarshal(raw, &made)
	// stdout is the address alone, for `ws=$(termag launch …)`; what it did goes to stderr.
	c.Out(made.Address)
	where := made.ProjectName
	if made.Box != nil && made.Box.Name != nil {
		where = *made.Box.Name + "/" + made.ProjectName
	}
	model := "the default model"
	if made.Model.FromCaller {
		model = "this session's model"
		if made.Model.Model != nil {
			model = *made.Model.Model
		}
	}
	c.Err(fmt.Sprintf("termag: started \"%s\" as %s on %s; it reports nothing back (termag send %s to reach it)", made.Title, where, model, made.Address))
	if made.Placement.AutoWanted == "new-box" {
		c.Err("termag: Runs on: Auto wanted a new box, which termag launch doesn't make; it runs on your own box")
	}
	if made.ReadOnlyBecause != "" {
		c.Err("termag: it starts read-only: " + made.ReadOnlyBecause)
	}
	if made.FirstMessage.Outcome == "refused" {
		c.Err(fmt.Sprintf("termag: the session was made, but its first prompt was refused (%s); send it with termag send %s", made.FirstMessage.Error, made.Address))
	}
	return ExitOK, nil
}
