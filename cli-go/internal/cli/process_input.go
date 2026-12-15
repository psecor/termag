package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
)

// `termag process input`: a record added by hand, the
// manual and fixture input. POST /api/cli/v1/agent-processes/<ref>/records (backend
// routes/agentProcessRecords.ts), which routes it like any adapter's record: it may start an instance,
// end a wait, or be held until a wait for it opens.

const recordFileMax = 64 * 1024

func init() {
	register("process input", cmdProcessInput)
}

// keyArgs is every value of a repeatable, comma-separated option.
func keyArgs(a *ParsedArgs, name string) []string {
	vals := a.Lists[name]
	if len(vals) == 0 {
		if v, ok := a.Str(name); ok {
			vals = []string{v}
		}
	}
	out := []string{}
	for _, v := range vals {
		for _, k := range strings.Split(v, ",") {
			if k = strings.TrimSpace(k); k != "" {
				out = append(out, k)
			}
		}
	}
	return out
}

func readRecordBody(c *Ctx, path string) (any, error) {
	var r io.Reader
	if path == "-" {
		r = c.Stdin
	} else {
		f, err := os.Open(path)
		if err != nil {
			return nil, usageError(fmt.Sprintf("--file: %v", err))
		}
		defer f.Close()
		r = f
	}
	data, err := io.ReadAll(io.LimitReader(r, recordFileMax+1))
	if err != nil {
		return nil, usageError(fmt.Sprintf("--file: %v", err))
	}
	if len(data) > recordFileMax {
		return nil, usageError("--file: a record's body is at most 64 KiB of JSON")
	}
	var body any
	if err := json.Unmarshal(data, &body); err != nil {
		return nil, usageError(fmt.Sprintf("--file must hold JSON: %v", err))
	}
	return body, nil
}

func cmdProcessInput(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := processRef(a, specByName["process input"].Usage)
	if err != nil {
		return 0, err
	}
	kind, ok := a.Str("kind")
	if !ok || strings.TrimSpace(kind) == "" {
		return 0, usageError("Give the record's kind, e.g. --kind ci-result. Usage: " + specByName["process input"].Usage)
	}
	body := map[string]any{"kind": kind, "keys": keyArgs(a, "keys"), "entities": keyArgs(a, "entities")}
	if p, ok := a.Str("file"); ok {
		b, err := readRecordBody(c, p)
		if err != nil {
			return 0, err
		}
		body["body"] = b
	}
	if s, ok := a.Str("summary"); ok {
		body["summary"] = s
	}
	if d, ok := a.Str("dedupe"); ok {
		body["dedupeKey"] = d
	}
	api, err := processApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, done, err := processCall(c, a, api, http.MethodPost, "/"+ref+"/records", body)
	if err != nil || done {
		return 0, err
	}
	var r struct {
		Record struct {
			ID   string   `json:"id"`
			Kind string   `json:"kind"`
			Keys []string `json:"keys"`
		} `json:"record"`
		Created    bool `json:"created"`
		Deliveries []struct {
			MessageName       string  `json:"messageName"`
			Result            string  `json:"result"`
			ProcessInstanceID *string `json:"processInstanceId"`
		} `json:"deliveries"`
	}
	_ = json.Unmarshal(raw, &r)
	if r.Created {
		c.Out(fmt.Sprintf("Added record %s (%s %s).", r.Record.ID, r.Record.Kind, strings.Join(r.Record.Keys, " ")))
	} else {
		c.Out(fmt.Sprintf("Record %s was added before (same kind, keys and body, or the same --dedupe); it isn't offered again.", r.Record.ID))
	}
	for _, d := range r.Deliveries {
		pi := ""
		if d.ProcessInstanceID != nil {
			pi = " " + *d.ProcessInstanceID
		}
		switch d.Result {
		case "started":
			c.Out(fmt.Sprintf("  started instance%s (message %s)", pi, d.MessageName))
		case "correlated":
			c.Out(fmt.Sprintf("  ended the wait %s of instance%s", d.MessageName, pi))
		case "no-match":
			c.Out("  held: no instance waits for it yet; a wait that opens for it gets it")
		default:
			c.Out(fmt.Sprintf("  %s%s (%s)", d.Result, pi, d.MessageName))
		}
	}
	return ExitOK, nil
}
