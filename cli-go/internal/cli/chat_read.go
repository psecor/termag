package cli

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"unicode"
)

const chatURLError = "Expected a Termag chat URL for the configured server (…/p/<project> or …/m/p/<project>, with optional ?ws=<workstream>)"
const chatPaneError = "termag chat read reads the agent chat; this Phone link opens the ctrl or review pane. Open the agent tab and copy that link."
const chatMaxPages = 100

var (
	chatProjectID  = regexp.MustCompile(`^[A-Za-z0-9_-]{1,80}$`)
	chatWorkstream = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	chatApprovalID = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	chatControl    = regexp.MustCompile(`[\x{007f}-\x{009f}]`)
	chatTag        = regexp.MustCompile(`(?i)<(/?untrusted-chat)`)
)

type chatReadTarget struct {
	ProjectID  string `json:"projectId"`
	Workstream string `json:"workstream"`
}

func parseChatURL(raw, endpoint string, onBox bool) (chatReadTarget, error) {
	invalid := usageError(chatURLError)
	u, err := url.Parse(raw)
	if err != nil || strings.ContainsAny(raw, "\\#") || strings.ContainsFunc(raw, unicode.IsSpace) {
		return chatReadTarget{}, invalid
	}
	scheme, host, path, hasUser, ok := whatwgOrigin(raw)
	if !ok || hasUser || path != u.EscapedPath() {
		return chatReadTarget{}, invalid
	}
	h, err := url.Parse(endpoint)
	if err != nil {
		return chatReadTarget{}, invalid
	}
	origin := scheme + "://" + host
	// The private API hostname on legacy production boxes serves public chat links.
	publicLink := onBox && h.Hostname() == "agent.termag.example.com" && origin+h.EscapedPath() == DefaultHost
	// The desktop chat and Phone view (frontend/src/mobile/chatLinks.ts) open the same chat at /p/ and /m/p/.
	project, matches := strings.CutPrefix(path, h.EscapedPath()+"/p/")
	phone := false
	if !matches {
		project, matches = strings.CutPrefix(path, h.EscapedPath()+"/m/p/")
		phone = matches
	}
	if (!publicLink && origin != h.Scheme+"://"+h.Host) || !matches || !chatProjectID.MatchString(project) {
		return chatReadTarget{}, invalid
	}
	query, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return chatReadTarget{}, invalid
	}
	// A Phone link also names the pane it opens; ctrl and review are not the agent chat this command reads.
	if phone {
		for _, role := range query["role"] {
			if role == "ctrl" || role == "review" {
				return chatReadTarget{}, usageError(chatPaneError)
			}
		}
	}
	workstream := "main"
	if values := query["ws"]; values != nil {
		if len(values) != 1 || !chatWorkstream.MatchString(values[0]) {
			return chatReadTarget{}, invalid
		}
		workstream = values[0]
	}
	return chatReadTarget{ProjectID: project, Workstream: workstream}, nil
}

type chatReadCursor struct {
	Before string `json:"before"`
	Cursor string `json:"cursor,omitempty"`
}

type chatReadMessage struct {
	Role string `json:"role"`
	Text string `json:"text"`
}

type chatReadPage struct {
	Messages   []chatReadMessage `json:"messages"`
	Stored     bool              `json:"stored"`
	Incomplete bool              `json:"incomplete"`
	Next       *chatReadCursor   `json:"next"`
	Pending    bool              `json:"pending"`
}

func chatPrintable(text string) string {
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		lines[i] = printable(line, len(line))
	}
	return strings.Join(lines, "\n")
}

func chatJSON(value any) string {
	return chatControl.ReplaceAllStringFunc(JSONText(value), func(char string) string {
		return fmt.Sprintf(`\u%04x`, []rune(char)[0])
	})
}

// chatUntrusted renders one message as plain text: a body that can neither close
// the wrapper nor open another turn's wrapper, however its text is quoted.
func chatUntrusted(message chatReadMessage) string {
	body := chatTag.ReplaceAllStringFunc(chatPrintable(message.Text), func(tag string) string {
		slash := ""
		if strings.HasPrefix(tag, "</") {
			slash = "/"
		}
		return "<" + `\` + slash + "untrusted-chat"
	})
	return fmt.Sprintf("<untrusted-chat role=\"%s\">\n%s\n</untrusted-chat>", message.Role, body)
}

func init() { register("chat read", cmdChatRead) }

func cmdChatRead(c *Ctx, a *ParsedArgs) (int, error) {
	s, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	raw := ""
	if len(a.Args) != 0 {
		raw = a.Args[0]
	}
	api := boxApi(c, s, 0)
	selected, err := parseChatURL(raw, s.Target.Host, api != nil)
	if err != nil {
		return 0, err
	}
	approval, hasApproval := a.Str("approval")
	if hasApproval && (!chatApprovalID.MatchString(approval) || api == nil) {
		return 0, usageError("--approval takes the approval ID printed on the requesting box")
	}
	ctx := context.Background()
	if api != nil && !hasApproval {
		var request struct {
			ID          string `json:"id"`
			ApprovalURL string `json:"approvalUrl"`
		}
		if err := api.Request(ctx, "POST", "/chat/read-grants", selected, &request); err != nil {
			return 0, err
		}
		if a.JSON {
			c.Out(chatJSON(newObject().Set("pending", true).Set("approvalUrl", request.ApprovalURL).Set("approvalId", request.ID)))
		} else {
			c.Out(fmt.Sprintf("Ask the box owner to open this link and approve the chat read:\n%s\n\nThen rerun with --approval %s.", chatPrintable(request.ApprovalURL), chatPrintable(request.ID)))
		}
		return ExitOK, nil
	}
	if api == nil {
		api, err = authedApi(c, s, 0)
		if err != nil {
			return 0, err
		}
	}
	read := func(next *chatReadCursor) (chatReadPage, error) {
		var page chatReadPage
		if hasApproval {
			body := struct {
				chatReadTarget
				*chatReadCursor
			}{selected, next}
			err := api.Request(ctx, "POST", "/chat/read-grants/"+approval+"/read", body, &page)
			return page, err
		}
		query := url.Values{"workstream": {selected.Workstream}}
		if next != nil {
			query.Set("before", next.Before)
			if next.Cursor != "" {
				query.Set("cursor", next.Cursor)
			}
		}
		err := api.Request(ctx, "GET", "/projects/"+selected.ProjectID+"/chat/transcript?"+query.Encode(), nil, &page)
		return page, err
	}
	page, err := read(nil)
	if err != nil {
		return 0, err
	}
	if page.Pending {
		return 0, newErr("auth_required", "Chat read approval is pending. Open the approval link, then retry.")
	}
	stored, incomplete := page.Stored, page.Incomplete
	pages := [][]chatReadMessage{page.Messages}
	visited := make(map[chatReadCursor]bool)
	for page.Next != nil {
		next := *page.Next
		if len(visited) >= chatMaxPages-1 || visited[next] {
			incomplete = true
			break
		}
		visited[next] = true
		page, err = read(&next)
		if err != nil {
			var cliErr *CliError
			if errors.As(err, &cliErr) && unavailableChatPage(cliErr.BodyString("code")) {
				incomplete = true
				break
			}
			return 0, err
		}
		incomplete = incomplete || page.Incomplete
		pages = append(pages, page.Messages)
	}
	messages := []chatReadMessage{}
	for i := len(pages) - 1; i >= 0; i-- {
		messages = append(messages, pages[i]...)
	}
	if a.JSON {
		c.Out(chatJSON(newObject().Set("projectId", selected.ProjectID).Set("workstream", selected.Workstream).Set("stored", stored).Set("incomplete", incomplete).Set("messages", messages)))
	} else {
		if incomplete {
			c.Err("termag: Some chat history could not be retrieved.")
		}
		if len(messages) == 0 {
			c.Out("No chat text available.")
		} else {
			var output []string
			for _, message := range messages {
				output = append(output, chatUntrusted(message))
			}
			c.Out(strings.Join(output, "\n\n"))
		}
	}
	return ExitOK, nil
}

func unavailableChatPage(code string) bool {
	switch code {
	case "runner-update", "box-away", "offline", "chat_grant_unavailable":
		return true
	}
	return false
}
