package cli

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

// `termag send` (cli/src/send.ts): a message into one of your own chat
// sessions, as your own prompt. This CLI says which session it runs in (askSender, as `termag ask`
// does), picks the message's id, and sends again with that id through a deploy or a dropped
// connection. Under --json the orchestrator's answer is printed as sent.

func init() { register("send", cmdSend) }

const (
	sendMaxText        = 90_000
	sendMaxLabel       = 80
	sendRetryFor       = 5 * time.Minute
	sendRequestTimeout = 120 * time.Second
	sendRetryDelay     = time.Second
	sendRetryDelayMax  = 5 * time.Second
)

var sendIDRE = regexp.MustCompile(`^[a-z0-9]{8,40}$`)

var sendOutcomeText = map[string]string{
	"sent":   "it started a turn",
	"queued": "it waits behind the turn running now",
	"live":   "it went into the turn running now, which reads it at its next step",
	"held":   "its box is waking, and the message waits in the session until it is up",
}

// sendNewID is send.ts's newId: 24 of a-z0-9.
func sendNewID(c *Ctx) string {
	if c.NewMessageID != nil {
		return c.NewMessageID()
	}
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	for i := range b {
		b[i] = alphabet[int(b[i])%len(alphabet)]
	}
	return string(b)
}

// sendSender is send.ts's sender: askSender without the Claude session id.
func sendSender(c *Ctx) *Object {
	s := askSender(c)
	if s == nil {
		return nil
	}
	p, _ := s.Get("projectId")
	w, _ := s.Get("workstream")
	if ps, _ := p.(string); ps != "" {
		if ws, _ := w.(string); ws != "" {
			return newObject().Set("projectId", ps).Set("workstream", ws)
		}
	}
	if v, _ := s.Get("session"); v != nil {
		if ss, _ := v.(string); ss != "" {
			return newObject().Set("session", ss)
		}
	}
	return nil
}

// sendRethrow is send.ts's rethrow: an orchestrator without `termag send`, or a refusal whose code
// goes into the message and becomes `refusal`.
func sendRethrow(err error) error {
	var ce *CliError
	if !errors.As(err, &ce) {
		return err
	}
	if ce.Status == 404 && ce.Body != nil && ce.Body["code"] == "not_found" {
		if msg, ok := ce.Body["error"].(string); ok && strings.HasPrefix(msg, "No such CLI endpoint") {
			return &CliError{Code: "not_found", Message: "termag send isn't on for you on this orchestrator yet (session-messages-enabled), or the orchestrator is older than this CLI", Status: 404}
		}
	}
	if ce.Body != nil {
		if code, ok := ce.Body["code"].(string); ok && ce.Code != "auth_required" {
			body := map[string]any{}
			for k, v := range ce.Body {
				body[k] = v
			}
			body["refusal"] = code
			return &CliError{Code: ce.Code, Message: fmt.Sprintf("%s (%s)", ce.Message, code), Status: ce.Status, Body: body, RawBody: ce.RawBody}
		}
	}
	return err
}

type sendTargetRow struct {
	Address string  `json:"address"`
	Name    string  `json:"name"`
	Title   *string `json:"title"`
}

func (r sendTargetRow) title() string {
	if r.Title == nil {
		return ""
	}
	return *r.Title
}

// sendFindSessions is send.ts's findSessions: every word of the query in one field (title, name or
// address), ignoring case; exact titles or names first.
func sendFindSessions(rows []sendTargetRow, query string) []sendTargetRow {
	var words []string
	for _, w := range jsSpaceRun.Split(jsLowerCase(query), -1) {
		if w != "" {
			words = append(words, w)
		}
	}
	q := jsLowerCase(jsTrim(query))
	var hits []sendTargetRow
	for _, r := range rows {
		for _, field := range []string{r.title(), r.Name, r.Address} {
			f := jsLowerCase(field)
			all := true
			for _, w := range words {
				if !strings.Contains(f, w) {
					all = false
					break
				}
			}
			if all {
				hits = append(hits, r)
				break
			}
		}
	}
	var exact []sendTargetRow
	for _, r := range hits {
		if jsLowerCase(jsTrim(r.title())) == q || jsLowerCase(r.Name) == q {
			exact = append(exact, r)
		}
	}
	if len(exact) > 0 {
		return exact
	}
	return hits
}

func sendRowLine(address, name string, title *string) string {
	t := ""
	if truthy(title) {
		t = fmt.Sprintf("  \"%s\"", *title)
	}
	return fmt.Sprintf("%s  %s%s", address, name, t)
}

// sendPost is postSend: POST /send, sent again with the same id through a deploy or a dropped
// connection, never after the chat's own refusal (which names the message: body.id).
func sendPost(c *Ctx, api *Api, body *Object, id string, quiet bool) (json.RawMessage, error) {
	retryFor := sendRetryFor
	if c.AskRetryFor > 0 {
		retryFor = c.AskRetryFor
	}
	delay := sendRetryDelay
	if c.PollInterval > 0 {
		delay = c.PollInterval
	}
	started := c.now()
	for {
		raw, err := api.RequestRaw(context.Background(), "POST", "/send", body)
		if err == nil {
			return raw, nil
		}
		ce, transient := isTransient(err)
		if transient && ce.Body != nil {
			if _, named := ce.Body["id"]; named {
				transient = false
			}
		}
		if !transient {
			return nil, err
		}
		if c.now().Sub(started) > retryFor {
			return nil, &CliError{Code: ce.Code, Message: fmt.Sprintf("%s; message %s may still go in: look at the session before you send it again", ce.Message, id), Status: ce.Status, Body: ce.Body, RawBody: ce.RawBody}
		}
		if !quiet {
			c.Err(fmt.Sprintf("termag: %s; sending again (message %s)…", ce.Message, id))
		}
		c.sleep(delay)
		delay *= 2
		if delay > sendRetryDelayMax {
			delay = sendRetryDelayMax
		}
	}
}

func cmdSendAddress(c *Ctx, a *ParsedArgs) (int, error) {
	if len(a.Args) > 0 {
		return 0, usageError("--address takes no other arguments")
	}
	s := sendSender(c)
	if s == nil {
		return 0, newErr("not_found", "This isn't a session termag can check: run --address from a chat turn or an agent pane on your box")
	}
	sess, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	api, err := authedApi(c, sess, 0)
	if err != nil {
		return 0, err
	}
	var q string
	if p, ok := s.Get("projectId"); ok {
		w, _ := s.Get("workstream")
		q = "projectId=" + enc(p.(string)) + "&workstream=" + enc(w.(string))
	} else {
		v, _ := s.Get("session")
		q = "session=" + enc(v.(string))
	}
	raw, err := api.RequestRaw(context.Background(), "GET", "/send/address?"+q, nil)
	if err != nil {
		return 0, sendRethrow(err)
	}
	if a.JSON {
		o := newObject()
		_ = o.UnmarshalJSON(raw)
		c.Out(JSONText(o))
		return ExitOK, nil
	}
	var addr struct {
		Address string  `json:"address"`
		Name    string  `json:"name"`
		Title   *string `json:"title"`
		Chat    bool    `json:"chat"`
	}
	_ = json.Unmarshal(raw, &addr)
	c.Out(sendRowLine(addr.Address, addr.Name, addr.Title))
	if !addr.Chat {
		c.Err("termag: this session runs in a terminal pane, which termag send can't reach; a reply to it would be refused")
	}
	return ExitOK, nil
}

// trimmedOpt is `typeof o[name] === 'string' ? o[name].trim() : undefined`.
func trimmedOpt(a *ParsedArgs, name string) (string, bool) {
	v, ok := a.Str(name)
	if !ok {
		return "", false
	}
	return jsTrim(v), true
}

func cmdSend(c *Ctx, a *ParsedArgs) (int, error) {
	if a.Bool("address") {
		return cmdSendAddress(c, a)
	}
	find, hasFind := a.Options["find"]
	var target, textArg string
	hasText := false
	if hasFind {
		if !find.IsStr || jsTrim(find.Str) == "" {
			return 0, usageError("Usage: termag send --find <words> (<text> | -)")
		}
		if len(a.Args) > 1 {
			return 0, usageError("With --find, give only the text (or `-`)")
		}
		if len(a.Args) > 0 {
			textArg, hasText = a.Args[0], true
		}
	} else {
		if len(a.Args) > 0 {
			target = a.Args[0]
		}
		if len(a.Args) > 1 {
			textArg, hasText = a.Args[1], true
		}
		if target == "" {
			return 0, usageError("Name a session to send to. Usage: " + strings.SplitN(specByName["send"].Usage, "\n", 2)[0])
		}
	}
	if !hasText {
		return 0, usageError("Give the message as an argument, or `-` to read it from stdin")
	}
	text := textArg
	if textArg == "-" {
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
		return 0, usageError("The message is empty")
	}
	if jsLen(text) > sendMaxText {
		return 0, usageError(fmt.Sprintf("The message is at most %d characters", sendMaxText))
	}
	re, hasRe := trimmedOpt(a, "re")
	if hasRe && !sendIDRE.MatchString(re) {
		return 0, usageError("--re takes a message id (what termag send printed, 8-40 of a-z and 0-9)")
	}
	from, hasFrom := trimmedOpt(a, "from")
	if hasFrom && (from == "" || utf8.RuneCountInString(from) > sendMaxLabel) {
		return 0, usageError(fmt.Sprintf("--from takes a label of 1-%d characters", sendMaxLabel))
	}
	replyTo, hasReplyTo := trimmedOpt(a, "reply-to")
	if hasReplyTo && replyTo == "" {
		return 0, usageError("--reply-to takes one of your chat sessions: ws:<id>, <box>/<project>[@<workstream>], ask:<thread> or self")
	}

	sess, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	api, err := authedApi(c, sess, sendRequestTimeout)
	if err != nil {
		return 0, err
	}
	if hasFind {
		var res struct {
			Sessions []sendTargetRow `json:"sessions"`
		}
		if err := api.Request(context.Background(), "GET", "/send/targets", nil, &res); err != nil {
			return 0, sendRethrow(err)
		}
		hits := sendFindSessions(res.Sessions, find.Str)
		if len(hits) == 0 {
			return 0, &CliError{Code: "not_found", Message: fmt.Sprintf("No chat session of yours matches \"%s\"", find.Str), Body: map[string]any{"refusal": "no_match"}}
		}
		if len(hits) > 1 {
			var addrs []string
			for _, h := range hits {
				if !a.JSON {
					c.Err("  " + sendRowLine(h.Address, h.Name, h.Title))
				}
				addrs = append(addrs, h.Address)
			}
			return 0, &CliError{Code: "not_found", Message: fmt.Sprintf("%d chat sessions of yours match \"%s\" (%s); send to one by its address", len(hits), find.Str, strings.Join(addrs, ", ")),
				Body: map[string]any{"refusal": "ambiguous"}}
		}
		target = hits[0].Address
	}

	id := sendNewID(c)
	s := sendSender(c)
	body := newObject().Set("id", id).Set("target", target).Set("text", text)
	if a.Bool("no-reply") {
		body.Set("reply", false)
	}
	if re != "" {
		body.Set("re", re)
	}
	if from != "" {
		body.Set("from", from)
	}
	if replyTo != "" {
		body.Set("replyTo", replyTo)
	}
	if a.Bool("no-wake") {
		body.Set("wake", false)
	}
	if s != nil {
		body.Set("sender", s)
	}
	raw, err := sendPost(c, api, body, id, a.JSON)
	if err != nil {
		return 0, sendRethrow(err)
	}
	if a.JSON {
		o := newObject()
		_ = o.UnmarshalJSON(raw)
		c.Out(JSONText(o))
		return ExitOK, nil
	}
	var sent struct {
		ID     string `json:"id"`
		Target struct {
			Name  string  `json:"name"`
			Title *string `json:"title"`
		} `json:"target"`
		Outcome string  `json:"outcome"`
		Reply   string  `json:"reply"`
		ReplyTo *string `json:"replyTo"`
	}
	_ = json.Unmarshal(raw, &sent)
	to := sent.Target.Name
	if truthy(sent.Target.Title) {
		to += fmt.Sprintf(" (\"%s\")", *sent.Target.Title)
	}
	outcome, ok := sendOutcomeText[sent.Outcome]
	if !ok {
		outcome = sent.Outcome
	}
	c.Out(fmt.Sprintf("Sent message %s to %s: %s.", sent.ID, to, outcome))
	if sent.Reply == "expected" {
		replyTo := "null"
		if sent.ReplyTo != nil {
			replyTo = *sent.ReplyTo
		}
		c.Out(fmt.Sprintf("A reply comes back as a message to %s with --re %s.", replyTo, sent.ID))
	} else if !a.Bool("no-reply") && !truthy(sent.ReplyTo) {
		c.Err("termag: no reply address (this isn't a session termag could check), so the message says no reply is needed; pass --reply-to <one of your chat sessions> to get one")
	}
	return ExitOK, nil
}
