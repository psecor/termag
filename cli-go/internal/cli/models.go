package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
)

// `termag models` (cli/src/models.ts): the models --model takes, from the orchestrator's own list
// (GET /models, or with a box GET /models?box=<id>). Under --json the answer is printed as sent.

func init() { register("models", cmdModels) }

// modelsHarness is models.ts's HARNESS: the names --agent takes, for the table.
var modelsHarness = map[string]string{
	"claude": "claude (pane)", "claude-chat": "claude-chat (chat)", "codex-chat": "codex-chat (chat)", "pi": "pi (pane)",
}

type modelChoice struct {
	Label   string    `json:"label"`
	Arg     string    `json:"arg"`
	Context *float64  `json:"context"`
	Efforts *[]string `json:"efforts"`
}

type backendChoice struct {
	Label  string        `json:"label"`
	Models []modelChoice `json:"models"`
}

type askModels struct {
	Box              string        `json:"box"`
	ModelChoice      bool          `json:"modelChoice"`
	Fireworks        []modelChoice `json:"fireworks"`
	FireworksRefusal *string       `json:"fireworksRefusal"`
	// Codex is what an ask on this box may run on Codex (models.ts's `codex`): nil from an orchestrator from
	// before asks on Codex, which sends no key, and no Codex line is shown then, as models.ts shows none.
	Codex        *[]modelChoice `json:"codex"`
	CodexDefault *string        `json:"codexDefault"`
	CodexRefusal *string        `json:"codexRefusal"`
}

// contextLabel is models.ts's: "1M", "512K"; empty when unknown (or 0).
func contextLabel(tokens *float64) string {
	if tokens == nil || *tokens == 0 || math.IsNaN(*tokens) {
		return ""
	}
	t := *tokens
	if t >= 1_000_000 {
		return strings.Replace(jsNumber(jsRound(t/104_857.6)/10)+"M", ".0M", "M", 1)
	}
	return jsNumber(jsRound(t/1024)) + "K"
}

// effortsLabel is models.ts's: low…max for all five, else the list; - for none; "" when absent.
func effortsLabel(efforts *[]string) string {
	if efforts == nil {
		return ""
	}
	if len(*efforts) == 0 {
		return "-"
	}
	j := strings.Join(*efforts, ",")
	if j == "low,medium,high,xhigh,max" {
		return "low…max"
	}
	return j
}

// formatModels is models.ts's. providers is read key by key, in the order sent (Object.entries).
func formatModels(raw json.RawMessage) (string, error) {
	var top struct {
		Providers json.RawMessage `json:"providers"`
		Ask       *askModels      `json:"ask"`
	}
	if err := json.Unmarshal(raw, &top); err != nil {
		return "", newErr("failed", "Unexpected answer from the orchestrator: "+err.Error())
	}
	providers := newObject()
	if len(top.Providers) > 0 && string(top.Providers) != "null" {
		if err := providers.UnmarshalJSON(top.Providers); err != nil {
			return "", newErr("failed", "Unexpected answer from the orchestrator: "+err.Error())
		}
	}
	var rows [][]string
	for _, provider := range providers.Keys() {
		v, _ := providers.Get(provider)
		b, _ := json.Marshal(v)
		var choices []backendChoice
		_ = json.Unmarshal(b, &choices)
		harness, ok := modelsHarness[provider]
		if !ok {
			harness = provider
		}
		for _, c := range choices {
			for _, m := range c.Models {
				rows = append(rows, []string{harness, c.Label, m.Label, m.Arg, contextLabel(m.Context), effortsLabel(m.Efforts)})
			}
		}
	}
	var parts []string
	if len(rows) > 0 {
		parts = append(parts, Table([]string{"AGENT", "INFERENCE", "MODEL", "--model", "CONTEXT", "--effort"}, rows))
	} else {
		parts = append(parts, "No model to choose: every agent runs on its default.")
	}
	if a := top.Ask; a != nil {
		var fw []string
		for _, m := range a.Fireworks {
			fw = append(fw, fmt.Sprintf("%s (%s)", m.Arg, m.Label))
		}
		lines := []string{"An ask on " + a.Box + ":"}
		if a.ModelChoice {
			lines = append(lines, "  --model opus|sonnet|haiku")
			if len(fw) > 0 {
				lines = append(lines, "  Fireworks: "+strings.Join(fw, ", "))
			} else {
				refusal := "none listed"
				if a.FireworksRefusal != nil {
					refusal = *a.FireworksRefusal
				}
				lines = append(lines, "  Fireworks: none ("+refusal+")")
			}
			// Codex, as models.ts: no line from an orchestrator from before asks on Codex (no `codex` key);
			// otherwise the GPT models an ask there may run on and what bare codex takes, or none and why.
			if a.Codex != nil {
				var gpt []string
				for _, m := range *a.Codex {
					entry := m.Arg + " (" + m.Label
					if m.Efforts != nil {
						entry += ", --effort " + effortsLabel(m.Efforts)
					}
					gpt = append(gpt, entry+")")
				}
				switch {
				case len(gpt) > 0:
					line := "  Codex: " + strings.Join(gpt, ", ")
					if a.CodexDefault != nil && *a.CodexDefault != "" {
						line += "; codex alone is codex:" + *a.CodexDefault
					}
					lines = append(lines, line)
				default:
					refusal := "none listed"
					if a.CodexRefusal != nil {
						refusal = *a.CodexRefusal
					}
					lines = append(lines, "  Codex: none ("+refusal+")")
				}
			}
		} else {
			lines = append(lines, "  --model is ignored there (flag ask-model-choice-enabled is off for you); it runs on the box's default")
		}
		parts = append(parts, strings.Join(lines, "\n"))
	}
	parts = append(parts, "Pass the --model value with the agent shown (project create --agent <agent> --model <value>); termag ask takes"+
		" the Claude tiers, Fireworks and Codex's GPT models (codex:<id>, or codex for its default); termag models <box>"+
		" lists what an ask there may use. Without --model, the default.")
	return strings.Join(parts, "\n\n"), nil
}

func cmdModels(c *Ctx, a *ParsedArgs) (int, error) {
	s, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	api, err := authedApi(c, s, 0)
	if err != nil {
		return 0, err
	}
	boxName := ""
	if len(a.Args) > 0 {
		boxName = jsTrim(a.Args[0])
	}
	path := "/models"
	if boxName != "" {
		var res struct {
			Boxes []ConnectBox `json:"boxes"`
		}
		if err := api.Request(context.Background(), "GET", "/boxes", nil, &res); err != nil {
			return 0, err
		}
		var box *ConnectBox
		for i := range res.Boxes {
			if res.Boxes[i].Name == boxName {
				box = &res.Boxes[i]
				break
			}
		}
		if box == nil {
			for i := range res.Boxes {
				if res.Boxes[i].ID == boxName {
					box = &res.Boxes[i]
					break
				}
			}
		}
		if box == nil {
			return 0, newErr("not_found", fmt.Sprintf("No box named \"%s\". Run `termag box list`.", boxName))
		}
		path += "?box=" + enc(box.ID)
	}
	raw, err := api.RequestRaw(context.Background(), "GET", path, nil)
	if err != nil {
		var ce *CliError
		if errors.As(err, &ce) && ce.Code == "not_found" && strings.Contains(ce.Message, "No such CLI endpoint") {
			return 0, &CliError{Code: "not_found", Message: "This orchestrator has no model list for the CLI yet (it predates `termag models`)", Status: ce.Status, Body: ce.Body, RawBody: ce.RawBody}
		}
		return 0, err
	}
	if a.JSON {
		o := newObject()
		if err := o.UnmarshalJSON(raw); err != nil {
			return 0, newErr("failed", "Unexpected answer from the orchestrator: "+err.Error())
		}
		c.Out(JSONText(o))
		return ExitOK, nil
	}
	text, err := formatModels(raw)
	if err != nil {
		return 0, err
	}
	c.Out(text)
	return ExitOK, nil
}
