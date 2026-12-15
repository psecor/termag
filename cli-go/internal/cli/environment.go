package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"time"
)

// `termag environment list` and `environment create` (cli/src/environment.ts cmdList, cmdCreate).
// The other environment subcommands are environment_manage.go's.
// Under --json the orchestrator's environments are printed as sent.

const envTimeout = 60 * time.Second

func init() {
	register("environment list", cmdEnvironmentList)
	register("environment create", cmdEnvironmentCreate)
}

// envPointerRE is parsePointer's owner/name check: JS's \w is ASCII.
var envPointerRE = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)

type envPerson struct {
	Email string `json:"email"`
	Name  string `json:"name"`
}

type envFile struct {
	Repo   string  `json:"repo"`
	Branch *string `json:"branch"`
	Path   string  `json:"path"`
}

// envView is an EnvironmentView, as the lines read it.
type envView struct {
	Name       string     `json:"name"`
	Kind       string     `json:"kind"`
	File       envFile    `json:"file"`
	UpdatedAt  string     `json:"updatedAt"`
	UpdatedBy  *envPerson `json:"updatedBy"`
	Visibility string     `json:"visibility"`
}

func envApi(c *Ctx, a *ParsedArgs) (*Api, error) {
	s, err := newSession(c, a)
	if err != nil {
		return nil, err
	}
	return authedApi(c, s, envTimeout)
}

func envPersonText(p *envPerson) string {
	if p == nil {
		return "someone no longer in termag"
	}
	if p.Name != "" {
		return p.Name
	}
	return p.Email
}

func envPointerLabel(f envFile) string {
	return fmt.Sprintf("%s:%s:%s", f.Repo, strOr(f.Branch, ""), f.Path)
}

func envDefinitionText(e envView) string {
	if e.Kind == "pointer" {
		return "file " + envPointerLabel(e.File)
	}
	return "inline"
}

func cmdEnvironmentList(c *Ctx, a *ParsedArgs) (int, error) {
	api, err := envApi(c, a)
	if err != nil {
		return 0, err
	}
	var res struct {
		Environments []json.RawMessage `json:"environments"`
	}
	if err := api.Request(context.Background(), "GET", "/environments", nil, &res); err != nil {
		return 0, err
	}
	if a.JSON {
		if res.Environments == nil {
			res.Environments = []json.RawMessage{}
		}
		c.Out(JSONText(res.Environments))
		return ExitOK, nil
	}
	if len(res.Environments) == 0 {
		c.Out("No environments yet. `termag environment create <name> --file <path.json>` makes one.")
		return ExitOK, nil
	}
	// The orchestrator lists the caller's personal ones first, then the shared ones.
	var rows [][]string
	for _, raw := range res.Environments {
		var e envView
		_ = json.Unmarshal(raw, &e)
		rows = append(rows, []string{e.Name, e.Visibility, envDefinitionText(e), FormatDate(e.UpdatedAt), envPersonText(e.UpdatedBy)})
	}
	c.Out(Table([]string{"NAME", "WHO", "DEFINITION", "EDITED", "BY"}, rows))
	return ExitOK, nil
}

// envParsePointer is parsePointer: `owner/name:branch:path`, the branch and path optional.
func envParsePointer(raw string) (*Object, error) {
	parts := strings.Split(raw, ":")
	repo, branch, rest := parts[0], "", ""
	if len(parts) > 1 {
		branch = parts[1]
	}
	if len(parts) > 2 {
		rest = strings.Join(parts[2:], ":")
	}
	if !envPointerRE.MatchString(repo) {
		return nil, usageError(fmt.Sprintf("--pointer takes <owner/name>:<branch>:<path>, e.g. example-org/webapp:main:.termag/full-stack/environment.json; \"%s\" doesn't start with owner/name", raw))
	}
	o := newObject().Set("repo", repo)
	if branch != "" {
		o.Set("branch", branch)
	}
	if rest != "" {
		o.Set("path", rest)
	}
	return o, nil
}

// envDefinitionBody is definitionBody: the body from --file, `-` (stdin) or --pointer, exactly one.
// Read before signing in, as in Node.
func envDefinitionBody(c *Ctx, a *ParsedArgs, name, command string) (*Object, error) {
	file, _ := a.Str("file")
	pointer, _ := a.Str("pointer")
	stdin := len(a.Args) > 1 && a.Args[1] == "-"
	if len(a.Args) > 1 && !stdin {
		return nil, usageError(fmt.Sprintf("Unexpected \"%s\". Usage: %s", a.Args[1], specByName[command].Usage))
	}
	given := 0
	for _, g := range []bool{file != "", pointer != "", stdin} {
		if g {
			given++
		}
	}
	if given != 1 {
		return nil, usageError("Give the definition one way: --file <path.json>, - (stdin), or --pointer <owner/name>:<branch>:<path>. Usage: " + specByName[command].Usage)
	}
	if pointer != "" {
		f, err := envParsePointer(pointer)
		if err != nil {
			return nil, err
		}
		return newObject().Set("name", name).Set("kind", "pointer").Set("file", f), nil
	}
	var text string
	if file != "" {
		b, ok := c.ReadFile(file)
		if !ok {
			return nil, usageError("Can't read " + file)
		}
		text = nodeUTF8(b)
	} else {
		if c.Stdin == nil {
			return nil, usageError("reading the definition from stdin is not available here")
		}
		b, err := io.ReadAll(c.Stdin)
		if err != nil {
			return nil, err
		}
		text = nodeUTF8(b)
	}
	// Sent as text: the orchestrator parses it, so a JSON error reads as the UI's does.
	return newObject().Set("name", name).Set("kind", "inline").Set("definition", text), nil
}

// envDefinitionArgs is definitionArgs: --pointer or --file as typed, for a hint.
func envDefinitionArgs(a *ParsedArgs) string {
	if p, ok := a.Str("pointer"); ok {
		return "--pointer " + p
	}
	if f, ok := a.Str("file"); ok {
		return "--file " + f
	}
	return "-"
}

// envAdminOnly is adminOnly: a 403 environment_admin_only gets what to do instead on a second line.
func envAdminOnly(err error, instead string) error {
	var ce *CliError
	if errors.As(err, &ce) && ce.Body != nil && ce.Body["code"] == "environment_admin_only" {
		return &CliError{Code: ce.Code, Message: ce.Message + ".\n  " + instead, Status: ce.Status, Body: ce.Body, RawBody: ce.RawBody}
	}
	return err
}

func cmdEnvironmentCreate(c *Ctx, a *ParsedArgs) (int, error) {
	if len(a.Args) == 0 || a.Args[0] == "" {
		return 0, usageError("Missing the environment's name. Usage: " + specByName["environment create"].Usage)
	}
	name := a.Args[0]
	body, err := envDefinitionBody(c, a, name, "environment create")
	if err != nil {
		return 0, err
	}
	visibility := "personal"
	if a.Bool("shared") {
		visibility = "shared"
	}
	body.Set("visibility", visibility)
	api, err := envApi(c, a)
	if err != nil {
		return 0, err
	}
	var res struct {
		Environment json.RawMessage `json:"environment"`
	}
	if err := api.Request(context.Background(), "POST", "/environments", body, &res); err != nil {
		return 0, envAdminOnly(err, fmt.Sprintf("Drop --shared to make it yours: termag environment create %s %s", name, envDefinitionArgs(a)))
	}
	if a.JSON {
		c.Out(JSONText(res.Environment))
		return ExitOK, nil
	}
	var e envView
	_ = json.Unmarshal(res.Environment, &e)
	c.Out(fmt.Sprintf("Created %s environment %s (%s).", e.Visibility, e.Name, envDefinitionText(e)))
	c.Out("Next: termag project create <box>/<name> --agent claude --new-box --environment " + e.Name)
	return ExitOK, nil
}
