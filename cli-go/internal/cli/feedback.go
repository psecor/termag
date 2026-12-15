package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

// `termag feedback` (cli/src/feedback.ts): a person's feedback about termag, logged with the same
// context as `termag bug report` (bug.go): this CLI's version, the agent and model, the session's
// project and workstream. Secret-shaped strings are redacted before anything is sent.

func init() { register("feedback", cmdFeedback) }

var feedbackKinds = []string{"praise", "problem", "idea", "other"}

// feedbackMaxBody is the orchestrator's limit, in UTF-16 units as JS counts .length.
const feedbackMaxBody = 5_000

func cmdFeedback(c *Ctx, a *ParsedArgs) (int, error) {
	if len(a.Args) == 0 {
		return 0, usageError("Give the feedback as one argument, or `-` to read it from stdin. Usage: " + specByName["feedback"].Usage)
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
	text = jsTrim(text)
	if text == "" {
		return 0, usageError("The feedback is empty: give what the person said about termag")
	}
	if jsLen(text) > feedbackMaxBody {
		return 0, usageError(fmt.Sprintf("The feedback is at most %d characters", feedbackMaxBody))
	}
	kind, err := bugOneOf(a, "kind", feedbackKinds)
	if err != nil {
		return 0, err
	}

	agent := agentFromEnv(c.Env)
	body, kinds := redactSecrets(text)
	// A marker can be longer than the secret it replaces: the length that counts is what is sent.
	if n := jsLen(body); n > feedbackMaxBody {
		return 0, usageError(fmt.Sprintf("The feedback is at most %d characters once secrets are replaced with [redacted: …] (%d); shorten it", feedbackMaxBody, n))
	}
	payload := newObject().Set("body", body)
	if a.Has("kind") {
		payload.Set("kind", kind)
	}
	payload.Set("cliVersion", Version)
	if v, ok := a.Str("agent"); ok {
		payload.Set("agentProvider", v)
	} else if agent.provider != "" {
		payload.Set("agentProvider", agent.provider)
	}
	if v, ok := a.Str("model"); ok {
		payload.Set("agentModel", v)
	} else if agent.model != "" {
		payload.Set("agentModel", agent.model)
	}
	if agent.version != "" {
		payload.Set("agentVersion", agent.version)
	}
	if v := c.Getenv("TERMAG_PROJECT_ID"); v != "" {
		payload.Set("projectId", v)
	}
	if v := c.Getenv("TERMAG_WORKSTREAM"); v != "" {
		payload.Set("workstream", v)
	}

	s, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	api, err := authedApi(c, s, 0)
	if err != nil {
		return 0, err
	}
	res, err := api.RequestRaw(context.Background(), "POST", "/feedback", payload)
	if err != nil {
		return 0, err
	}
	logged := newObject()
	_ = logged.UnmarshalJSON(res)
	var parsed struct {
		ID       string   `json:"id"`
		Redacted []string `json:"redacted"`
	}
	_ = json.Unmarshal(res, &parsed)
	seen := map[string]bool{}
	all := []string{}
	for _, k := range append(append([]string{}, kinds...), parsed.Redacted...) {
		if !seen[k] {
			seen[k] = true
			all = append(all, k)
		}
	}
	if a.JSON {
		logged.Set("redacted", all) // { ...logged, redacted: kinds }
		c.Out(JSONText(logged))
		return ExitOK, nil
	}
	c.Out(fmt.Sprintf("Logged feedback %s. Thanks: termag's admins read every piece.", parsed.ID))
	if len(all) > 0 {
		c.Err(fmt.Sprintf("Redacted before logging: %s.", strings.Join(all, ", ")))
	}
	return ExitOK, nil
}
