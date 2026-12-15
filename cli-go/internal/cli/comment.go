package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"

	"golang.org/x/net/html"
)

// `termag comment …` (cli/src/comment.ts): page comments in
// a space. Go only: the Node CLI declares them and says they run here. On a box they act as the
// box, with its owner's role, while the space grants it; on a laptop as the signed-in person.

func init() {
	register("comment list", cmdCommentList)
	register("comment outline", cmdCommentOutline)
	register("comment add", cmdCommentAdd)
	register("comment reply", cmdCommentReply)
	register("comment resolve", func(c *Ctx, a *ParsedArgs) (int, error) { return cmdCommentState(c, a, "resolve") })
	register("comment reopen", func(c *Ctx, a *ParsedArgs) (int, error) { return cmdCommentState(c, a, "reopen") })
}

// commentBodyMax is the orchestrator's limit (backend services/pageComments/pageComments.ts BODY_MAX), in UTF-16 units.
const commentBodyMax = 4000

type commentAuthor struct {
	UserID string `json:"userId"`
	Name   string `json:"name"`
	Box    string `json:"box"`
}

type commentAnchor struct {
	ID    string `json:"id"`
	Path  string `json:"path"`
	Quote *struct {
		Exact string `json:"exact"`
	} `json:"quote"`
	Fp *struct {
		Tag  string `json:"tag"`
		Text string `json:"text"`
	} `json:"fp"`
}

type commentView struct {
	ID        string        `json:"id"`
	Author    commentAuthor `json:"author"`
	Body      string        `json:"body"`
	CreatedAt string        `json:"createdAt"`
}

type threadView struct {
	commentView
	Path     string         `json:"path"`
	Anchor   *commentAnchor `json:"anchor"`
	Resolved *struct {
		At string        `json:"at"`
		By commentAuthor `json:"by"`
	} `json:"resolved"`
	Replies []commentView `json:"replies"`
}

// commentPage is `<space>:<path>` with the space named: a comment is always on a named page. Split at the first
// colon only, with no `space:` word form (parseRemote's): `space:plans:plan.html` is the file `plans:plan.html` in
// the space named `space`, never `plan.html` in `plans`.
func commentPage(a *ParsedArgs, command string) (RemoteRef, error) {
	if len(a.Args) == 0 || a.Args[0] == "" {
		return RemoteRef{}, spaceUsage(command)
	}
	raw := a.Args[0]
	colon := strings.Index(raw, ":")
	if colon <= 0 || !spaceNameRE.MatchString(raw[:colon]) || raw[colon+1:] == "" || strings.HasSuffix(raw, "/") {
		return RemoteRef{}, usageError("Name the page as space:path, e.g. plans:plan.html. Usage: " + specByName[command].Usage)
	}
	return RemoteRef{Space: raw[:colon], Path: raw[colon+1:]}, nil
}

// commentQuoteMax is the orchestrator's limit on a quote (backend pageComments.ts parseAnchor), in UTF-16 units.
const commentQuoteMax = 500

// shellWord is s as one single-quoted shell word ('\” for a quote inside), so an id or heading an editor wrote
// can be pasted into a shell as an argument and never as syntax: no $(…), backticks, ; or | ever run.
func shellWord(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// commentLine is s with every line break and tab made a space: for a line that must stay one line.
func commentLine(s string) string {
	return strings.Map(func(r rune) rune {
		if r == '\n' || r == '\r' || r == '\t' {
			return ' '
		}
		return r
	}, s)
}

// termText is page or comment text made safe to print: no terminal control characters (an editor wrote the page).
func termText(s string) string {
	return strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' {
			return r
		}
		if r < 0x20 || (r >= 0x7f && r < 0xa0) || r == 0x2028 || r == 0x2029 {
			return -1
		}
		return r
	}, s)
}

func commentBody(c *Ctx, raw string) (string, error) {
	text := raw
	if text == "-" {
		if c.Stdin == nil {
			return "", newErr("failed", "Cannot read stdin here")
		}
		b, err := io.ReadAll(c.Stdin)
		if err != nil {
			return "", newErr("failed", err.Error())
		}
		text = nodeUTF8(b)
	}
	text = jsTrim(text)
	if text == "" {
		return "", usageError("The comment is empty")
	}
	if jsLen(text) > commentBodyMax {
		return "", usageError(fmt.Sprintf("A comment is at most %d characters", commentBodyMax))
	}
	return text, nil
}

func (t threadView) label() string {
	a := t.Anchor
	s := "part of the page"
	switch {
	case a == nil:
	case a.Quote != nil && a.Quote.Exact != "":
		s = `"` + a.Quote.Exact + `"`
	case a.Fp != nil && a.Fp.Text != "":
		s = `"` + a.Fp.Text + `"`
	case a.ID != "":
		s = "#" + a.ID
	}
	return commentClip(s, 72)
}

func commentClip(s string, n int) string {
	r := []rune(strings.Join(strings.Fields(s), " "))
	if len(r) <= n {
		return string(r)
	}
	return string(r[:n-1]) + "…"
}

func commentWho(au commentAuthor) string {
	if au.Box != "" {
		return fmt.Sprintf("%s (agent on %s)", au.Name, au.Box)
	}
	return au.Name
}

func cmdCommentList(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := commentPage(a, "comment list")
	if err != nil {
		return 0, err
	}
	if a.Bool("open") && a.Bool("resolved") {
		return 0, usageError("Give --open or --resolved, not both")
	}
	api, err := spaceApi(c, a)
	if err != nil {
		return 0, err
	}
	var res struct {
		Threads     []json.RawMessage `json:"threads"`
		CanComment  bool              `json:"canComment"`
		CanModerate bool              `json:"canModerate"`
	}
	if err := api.Request(context.Background(), "GET", "/spaces/"+enc(ref.Space)+"/comments?path="+enc(ref.Path), nil, &res); err != nil {
		return 0, err
	}
	kept := []json.RawMessage{}
	threads := []threadView{}
	for _, raw := range res.Threads {
		var t threadView
		if json.Unmarshal(raw, &t) != nil {
			continue
		}
		if (a.Bool("open") && t.Resolved != nil) || (a.Bool("resolved") && t.Resolved == nil) {
			continue
		}
		kept = append(kept, raw)
		threads = append(threads, t)
	}
	if a.JSON {
		c.Out(JSONText(newObject().Set("space", ref.Space).Set("path", ref.Path).Set("threads", kept).
			Set("canComment", res.CanComment).Set("canModerate", res.CanModerate)))
		return ExitOK, nil
	}
	if len(threads) == 0 {
		// A filter that left nothing is not an empty page: say what it left out.
		if left := len(res.Threads); left > 0 {
			which := "open"
			if a.Bool("resolved") {
				which = "resolved"
			}
			c.Out(fmt.Sprintf("No %s threads on %s:%s (%d %s; `termag comment list %s:%s` shows them).", which, ref.Space, ref.Path, left, commentNoun(left), ref.Space, ref.Path))
			return ExitOK, nil
		}
		c.Out(fmt.Sprintf("No comments on %s:%s. Add one with `termag comment add %s:%s --on <id> \"…\"`.", ref.Space, ref.Path, ref.Space, ref.Path))
		return ExitOK, nil
	}
	var b strings.Builder
	for i, t := range threads {
		if i > 0 {
			b.WriteString("\n")
		}
		state := "open"
		if t.Resolved != nil {
			state = "resolved by " + t.Resolved.By.Name
		}
		fmt.Fprintf(&b, "%s  %s  on %s\n", t.ID, termText(state), termText(t.label()))
		fmt.Fprintf(&b, "  %s: %s\n", termText(commentWho(t.Author)), strings.ReplaceAll(termText(t.Body), "\n", "\n    "))
		for _, r := range t.Replies {
			fmt.Fprintf(&b, "  ↳ %s %s: %s\n", r.ID, termText(commentWho(r.Author)), strings.ReplaceAll(termText(r.Body), "\n", "\n    "))
		}
	}
	c.Out(strings.TrimRight(b.String(), "\n"))
	return ExitOK, nil
}

// outlineEntry is one part of a page a comment can name: an element with an id, or a heading.
type outlineEntry struct {
	ID  string `json:"id,omitempty"`
	Tag string `json:"tag"`
	// Text is a preview for reading, clipped with an ellipsis; never an anchor.
	Text string `json:"text"`
	// Quote is the element's own text for --quote, cut (with no marker) at the orchestrator's 500 UTF-16 units: the
	// page holds every character of it, so it finds the element again.
	Quote string `json:"quote,omitempty"`
}

// commentQuoteOf is text as a quote: the whole of it, or a literal prefix within commentQuoteMax UTF-16 units.
func commentQuoteOf(text string) string {
	n := 0
	for i, r := range text {
		w := 1
		if r > 0xffff {
			w = 2
		}
		if n+w > commentQuoteMax {
			return strings.TrimRight(text[:i], " ")
		}
		n += w
	}
	return text
}

// pageOutline lists the elements with an id, and the headings, in document order.
func pageOutline(doc string) []outlineEntry {
	root, err := html.Parse(strings.NewReader(doc))
	if err != nil {
		return nil
	}
	var out []outlineEntry
	var walk func(n *html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode {
			if n.Data == "script" || n.Data == "style" || n.Data == "template" {
				return
			}
			id := ""
			for _, at := range n.Attr {
				// An id with whitespace or a control character can't be an anchor (the page's script can't look it
				// up either): the element is outlined by its words instead, so nothing pasted can span two lines.
				if at.Key == "id" && !strings.ContainsFunc(at.Val, func(r rune) bool { return r <= ' ' || (r >= 0x7f && r < 0xa0) || r == 0x2028 || r == 0x2029 }) {
					id = at.Val
				}
			}
			heading := len(n.Data) == 2 && n.Data[0] == 'h' && n.Data[1] >= '1' && n.Data[1] <= '6'
			if id != "" || heading {
				text := textOfNode(n)
				e := outlineEntry{ID: id, Tag: n.Data, Text: commentClip(text, 80)}
				if id == "" {
					e.Quote = commentQuoteOf(text)
				}
				out = append(out, e)
			}
		}
		for ch := n.FirstChild; ch != nil; ch = ch.NextSibling {
			walk(ch)
		}
	}
	walk(root)
	return out
}

// blockTags break text where they start and end; inline markup (code, b, a, span…) runs on with no space.
var blockTags = map[string]bool{
	"address": true, "article": true, "caption": true, "dialog": true, "fieldset": true, "hgroup": true, "legend": true, "menu": true, "aside": true, "blockquote": true, "br": true, "dd": true, "details": true, "div": true,
	"dl": true, "dt": true, "figcaption": true, "figure": true, "footer": true, "form": true, "h1": true, "h2": true, "h3": true,
	"h4": true, "h5": true, "h6": true, "header": true, "hr": true, "li": true, "main": true, "nav": true, "ol": true, "p": true,
	"pre": true, "section": true, "summary": true, "table": true, "tbody": true, "td": true, "tfoot": true, "th": true,
	"thead": true, "tr": true, "ul": true,
}

// textOfNode is an element's text as it reads: text nodes run together, a block element starts and ends a word.
func textOfNode(n *html.Node) string {
	var b strings.Builder
	var walk func(n *html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode && (n.Data == "script" || n.Data == "style" || n.Data == "template") {
			return
		}
		block := n.Type == html.ElementNode && blockTags[n.Data]
		if block {
			b.WriteString(" ")
		}
		if n.Type == html.TextNode {
			b.WriteString(n.Data)
		}
		for ch := n.FirstChild; ch != nil; ch = ch.NextSibling {
			walk(ch)
		}
		if block {
			b.WriteString(" ")
		}
	}
	walk(n)
	return strings.Join(strings.Fields(b.String()), " ")
}

func cmdCommentOutline(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := commentPage(a, "comment outline")
	if err != nil {
		return 0, err
	}
	api, err := spaceApi(c, a)
	if err != nil {
		return 0, err
	}
	// The comment routes first: where page comments are off this answers comments_disabled, as every comment command does.
	if err := api.Request(context.Background(), "GET", "/spaces/"+enc(ref.Space)+"/comments?path="+enc(ref.Path), nil, nil); err != nil {
		return 0, err
	}
	var r struct {
		URL string `json:"url"`
	}
	if err := api.Request(context.Background(), "POST", "/spaces/"+enc(ref.Space)+"/files/download", newObject().Set("path", ref.Path), &r); err != nil {
		return 0, err
	}
	req, err := http.NewRequest("GET", r.URL, nil)
	if err != nil {
		return 0, newErr("failed", err.Error())
	}
	res, err := s3Fetch(c, req, fmt.Sprintf("read %s:%s", ref.Space, ref.Path))
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	// A page bigger than this isn't one anyone reads in a frame (the file view's text cap is smaller).
	body, err := io.ReadAll(io.LimitReader(res.Body, 16<<20))
	if err != nil {
		return 0, newErr("failed", err.Error())
	}
	entries := pageOutline(nodeUTF8(body))
	if a.JSON {
		list := make([]any, len(entries))
		for i, e := range entries {
			list[i] = e
		}
		c.Out(JSONText(newObject().Set("space", ref.Space).Set("path", ref.Path).Set("parts", list)))
		return ExitOK, nil
	}
	if len(entries) == 0 {
		c.Out(fmt.Sprintf("%s:%s has no ids or headings; comment on a passage with --quote \"<its words>\".", ref.Space, ref.Path))
		return ExitOK, nil
	}
	// Two lines a part (the security reviews on #2345): a `: '…'` line to read, the no-op builtin with the tag and
	// text as one single-quoted word, so no shell runs any of it (a # line would be: interactive zsh doesn't take #
	// as a comment), and the anchor alone on the next, one single-quoted word (--on='…' or --quote='…', so a value
	// starting with - isn't an option). No page text is ever outside single quotes.
	var b strings.Builder
	for _, e := range entries {
		var anchor string
		switch {
		case e.ID != "":
			anchor = "--on=" + shellWord(termText(e.ID))
		case e.Quote != "":
			anchor = "--quote=" + shellWord(commentLine(termText(e.Quote)))
		default:
			continue
		}
		fmt.Fprintf(&b, ": %s\n%s\n", shellWord(commentLine(termText(e.Tag))+"  "+commentLine(termText(e.Text))), anchor)
	}
	c.Out(b.String() + ": 'Pass an anchor line exactly as shown (it is quoted for the shell), and the text on stdin. --json gives the same as data.'")
	return ExitOK, nil
}

func cmdCommentAdd(c *Ctx, a *ParsedArgs) (int, error) {
	ref, err := commentPage(a, "comment add")
	if err != nil {
		return 0, err
	}
	if len(a.Args) < 2 {
		return 0, spaceUsage("comment add")
	}
	on, hasOn := a.Str("on")
	quote, hasQuote := a.Str("quote")
	on, quote = strings.TrimSpace(on), jsTrim(quote)
	if (!hasOn || on == "") && (!hasQuote || quote == "") {
		return 0, usageError("Say where on the page: --on <id> (`termag comment outline` lists them) or --quote \"<its words>\"")
	}
	if strings.ContainsAny(on, " \t\n") {
		return 0, usageError("--on takes one element id, with no spaces")
	}
	if jsLen(quote) > commentQuoteMax {
		return 0, usageError(fmt.Sprintf("--quote is at most %d characters: quote fewer words, enough to find the passage", commentQuoteMax))
	}
	body, err := commentBody(c, a.Args[1])
	if err != nil {
		return 0, err
	}
	anchor := newObject().Set("v", 1)
	if on != "" {
		anchor.Set("id", on)
	}
	if quote != "" {
		// Stored as given: it is how the page finds the passage again, so it is never shortened or marked.
		anchor.Set("quote", newObject().Set("exact", quote))
	}
	api, err := spaceApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, err := api.RequestRaw(context.Background(), "POST", "/spaces/"+enc(ref.Space)+"/comments",
		newObject().Set("path", ref.Path).Set("anchor", anchor).Set("body", body))
	if err != nil {
		return 0, err
	}
	return printThread(c, a, raw, "Commented")
}

func cmdCommentReply(c *Ctx, a *ParsedArgs) (int, error) {
	if len(a.Args) < 3 || a.Args[0] == "" || a.Args[1] == "" {
		return 0, spaceUsage("comment reply")
	}
	body, err := commentBody(c, a.Args[2])
	if err != nil {
		return 0, err
	}
	api, err := spaceApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, err := api.RequestRaw(context.Background(), "POST", "/spaces/"+enc(a.Args[0])+"/comments/"+enc(a.Args[1])+"/replies", newObject().Set("body", body))
	if err != nil {
		return 0, err
	}
	return printThread(c, a, raw, "Replied")
}

func cmdCommentState(c *Ctx, a *ParsedArgs, action string) (int, error) {
	command := "comment " + action
	if len(a.Args) < 2 || a.Args[0] == "" || a.Args[1] == "" {
		return 0, spaceUsage(command)
	}
	api, err := spaceApi(c, a)
	if err != nil {
		return 0, err
	}
	raw, err := api.RequestRaw(context.Background(), "POST", "/spaces/"+enc(a.Args[0])+"/comments/"+enc(a.Args[1])+"/"+action, newObject())
	if err != nil {
		return 0, err
	}
	verb := "Resolved"
	if action == "reopen" {
		verb = "Reopened"
	}
	return printThread(c, a, raw, verb)
}

// printThread prints the thread a write answered with: the whole answer with --json, else one line.
func printThread(c *Ctx, a *ParsedArgs, raw json.RawMessage, verb string) (int, error) {
	if a.JSON {
		c.Out(string(raw))
		return ExitOK, nil
	}
	var res struct {
		Thread threadView `json:"thread"`
	}
	_ = json.Unmarshal(raw, &res)
	t := res.Thread
	c.Out(fmt.Sprintf("%s: thread %s on %s (%d comment%s) in %s.", verb, t.ID, termText(t.label()), 1+len(t.Replies), commentPlural(1+len(t.Replies)), termText(t.Path)))
	return ExitOK, nil
}

func commentNoun(n int) string {
	if n == 1 {
		return "other thread"
	}
	return "other threads"
}

func commentPlural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}
