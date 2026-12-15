package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"
)

// `termag space slack …` (cli/src/spaceSlack.ts): a space's Slack channels, over the orchestrator's
// /spaces/:space/slack routes. Its answers are read as *Object and their fields as JS values (atVal),
// so a null or a missing field prints as Node's templates print it; under --json they print as sent.

func init() { register("space slack", cmdSpaceSlack) }

var slackUsage = []string{
	"termag space slack status <space>",
	"termag space slack channels [query]",
	"termag space slack link <space> <#channel|id> [--runner-box <box> | --new-box]",
	"termag space slack link <space> --create <name> [--private] [--invite-members] [--runner-box <box> | --new-box]",
	"termag space slack unlink <space> <#channel|id> [--archive]",
	"termag space slack pause|resume|disable <space>",
	"termag space slack runner <space> offer <email> | accept [--runner-box <box> | --new-box] | cancel",
}

const (
	slackTimeout = 60 * time.Second
	// slackNamePages is NAME_LOOKUP_PAGES: picker pages a #name lookup follows.
	slackNamePages = 10
)

var (
	slackIDRE      = regexp.MustCompile(`^[CG][A-Z0-9]{7,}$`)
	slackMentionRE = regexp.MustCompile(`^<#([A-Z0-9]+)(?:\|([^>]*))?>$`)
)

// slackArg is needArg: a missing (or empty) positional is a usage error that lists every form.
func slackArg(a *ParsedArgs, i int, what string) (string, error) {
	if i >= len(a.Args) || a.Args[i] == "" {
		return "", usageError(what + ". Usage:\n  " + strings.Join(slackUsage, "\n  "))
	}
	return a.Args[i], nil
}

// slackOpt is a string option as `typeof … === 'string' ? … : undefined` then a truthy test reads it.
func slackOpt(a *ParsedArgs, name string) string {
	s, _ := a.Str(name)
	return s
}

func slackRequest(api *Api, method, path string, body any) (*Object, error) {
	var o *Object
	if err := api.Request(context.Background(), method, path, body, &o); err != nil {
		return nil, err
	}
	if o == nil {
		o = newObject()
	}
	return o, nil
}

// slackRaw is a request whose answer --json prints as sent, and the lines read as an object.
func slackRaw(api *Api, method, path string, body any) (json.RawMessage, *Object, error) {
	raw, err := api.RequestRaw(context.Background(), method, path, body)
	if err != nil {
		return nil, nil, err
	}
	o := atVal{raw}.obj()
	if o == nil {
		o = newObject()
	}
	return raw, o, nil
}

func slackJSON(raw json.RawMessage) string {
	if len(raw) == 0 {
		return JSONText(nil)
	}
	return jsJSONText(raw)
}

// slackChannelID is channelIdOf: a mention, an id, or a #name looked up in the picker.
func slackChannelID(api *Api, raw string) (id string, name atVal, err error) {
	if m := slackMentionRE.FindStringSubmatch(raw); m != nil {
		if m[2] != "" {
			b, _ := json.Marshal(m[2])
			return m[1], atVal{b}, nil
		}
		return m[1], atVal{json.RawMessage("null")}, nil
	}
	if slackIDRE.MatchString(raw) {
		return raw, atVal{json.RawMessage("null")}, nil
	}
	want := jsLowerCase(strings.TrimPrefix(raw, "#"))
	var found *Object
	cursor := atVal{}
	for page := 0; page < slackNamePages && found == nil; page++ {
		path := "/spaces/slack/channels?query=" + enc(want)
		if cursor.truthy() {
			path += "&cursor=" + enc(cursor.text())
		}
		r, err := slackRequest(api, "GET", path, nil)
		if err != nil {
			return "", atVal{}, err
		}
		for _, c := range atField(r, "channels").arr() {
			if o := c.obj(); o != nil && atField(o, "name").is(want) {
				found = o
				break
			}
		}
		cursor = atField(r, "nextCursor")
		if !cursor.truthy() {
			break
		}
	}
	if found == nil {
		more := ""
		if cursor.truthy() {
			more = " (termag stopped looking after many channels)"
		}
		return "", atVal{}, newErr("not_found", fmt.Sprintf("No channel #%s that you can see%s. You must be a member of the channel, public or private, and a private channel also needs termag in it (`/invite @termag`); or pass its id", want, more))
	}
	return atField(found, "id").text(), atField(found, "name"), nil
}

// slackBox is boxOf: --runner-box <box>, --new-box (a small one), or nil for neither.
func slackBox(a *ParsedArgs) (*Object, error) {
	box := slackOpt(a, "runner-box")
	if box != "" && a.Bool("new-box") {
		return nil, usageError("Pass --runner-box <box> or --new-box, not both")
	}
	if box != "" {
		return newObject().Set("existing", box), nil
	}
	if a.Bool("new-box") {
		return newObject().Set("new", newObject().Set("size", "small")), nil
	}
	return nil, nil
}

// slackWho is who(): a person's email, else their user id; '-' for nobody.
func slackWho(p atVal) string {
	o := p.obj()
	if !p.truthy() {
		return "-"
	}
	if e := atField(o, "email"); !e.nullish() {
		return e.text()
	}
	return atField(o, "userId").text()
}

func slackChannelLabel(c *Object, paused bool) string {
	s := "#" + atField(c, "name").text()
	if atField(c, "private").truthy() {
		s += " (private)"
	}
	if paused && atField(c, "paused").truthy() {
		s += " (paused)"
	}
	return s
}

func slackPrintStatus(c *Ctx, s *Object) {
	space := atField(s, "space").text()
	channels := atField(s, "channels").arr()
	if !atField(s, "enabled").truthy() {
		if len(channels) > 0 {
			// A disable that couldn't unlink everything: say what's left, and how to finish.
			c.Out(fmt.Sprintf("Slack is off for %s, but %d channel(s) are still linked: run `termag space slack disable %s` again, or unlink them.", space, len(channels), space))
			var rows [][]string
			for _, ch := range channels {
				o := ch.obj()
				rows = append(rows, []string{slackChannelLabel(o, false), atField(o, "channelId").text()})
			}
			c.Out(Table([]string{"CHANNEL", "ID"}, rows))
			return
		}
		c.Out(fmt.Sprintf("Slack is off for %s. Link a channel with `termag space slack link %s <#channel>`.", space, space))
		return
	}
	box := "-"
	if b := atField(s, "box"); b.truthy() {
		bo := b.obj()
		if atField(bo, "kind").is("existing") {
			box = atField(bo, "name").text()
		} else {
			box = "a new " + atField(bo, "size").text() + " box"
		}
	}
	offered := ""
	if p := atField(s, "pendingRunner"); p.truthy() {
		offered = "; offered to " + slackWho(p)
	}
	c.Out(fmt.Sprintf("%s: Slack %s, runner %s on %s%s.", space, atField(s, "status").text(), slackWho(atField(s, "runner")), box, offered))
	fake := ""
	if atField(s, "slack").is("fake") {
		fake = " (fake Slack workspace)"
	}
	c.Out(fmt.Sprintf("%d of %s channels linked%s.", len(channels), atField(atField(s, "caps").obj(), "channelsPerSpace").text(), fake))
	if len(channels) > 0 {
		var rows [][]string
		for _, ch := range channels {
			o := ch.obj()
			rows = append(rows, []string{slackChannelLabel(o, true), slackWho(atField(o, "linkedBy")), atField(o, "linkedVia").text(),
				jsSliceUnits(atField(o, "linkedAt").text(), 10), atField(o, "channelId").text()})
		}
		c.Out(Table([]string{"CHANNEL", "LINKED BY", "VIA", "LINKED", "ID"}, rows))
	}
}

func slackPreviewText(space, label string, p *Object) string {
	lines := []string{fmt.Sprintf("Link %s to %s?", label, space)}
	if atField(p, "needsInvite").truthy() {
		lines = append(lines, "  termag isn't in this private channel: run `/invite @termag` there first.")
	}
	by := atField(p, "bystanders")
	if by.null() {
		lines = append(lines, "  termag can't see who is in the channel yet.")
	} else if n, ok := by.num(); ok && n > 0 {
		who, verb := "people", "are not members"
		if n == 1 {
			who, verb = "person", "is not a member"
		}
		lines = append(lines, fmt.Sprintf("  %s %s in it %s of %s, and will see what termag answers there.", by.text(), who, verb, space))
	}
	if atField(p, "firstLink").truthy() {
		lines = append(lines, fmt.Sprintf("  This is %s's first channel: it turns Slack on for the space, with you as its runner.", space))
	}
	return strings.Join(lines, "\n")
}

func cmdSpaceSlack(c *Ctx, a *ParsedArgs) (int, error) {
	action, err := slackArg(a, 0, "Say what to do")
	if err != nil {
		return 0, err
	}
	s, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	api, err := authedApi(c, s, slackTimeout)
	if err != nil {
		return 0, err
	}
	switch action {
	case "status":
		return slackStatus(c, a, api)
	case "channels":
		return slackChannels(c, a, api)
	case "link":
		return slackLink(c, a, api)
	case "unlink":
		return slackUnlink(c, a, api)
	case "pause", "resume":
		return slackPauseResume(c, a, api, action)
	case "disable":
		return slackDisable(c, a, api)
	case "runner":
		return slackRunner(c, a, api)
	}
	return 0, usageError(fmt.Sprintf("Unknown action %s. Usage:\n  %s", CompactJSON(action), strings.Join(slackUsage, "\n  ")))
}

func slackStatus(c *Ctx, a *ParsedArgs, api *Api) (int, error) {
	space, err := slackArg(a, 1, "Name the space")
	if err != nil {
		return 0, err
	}
	raw, s, err := slackRaw(api, "GET", "/spaces/"+enc(space)+"/slack", nil)
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(slackJSON(raw))
	} else {
		slackPrintStatus(c, s)
	}
	return ExitOK, nil
}

var slackWhyNot = map[string]string{
	"channel_workstream": "a workstream channel", "channel_ext_shared": "Slack Connect",
	"not_in_channel": "you aren't in it", "actor_not_in_slack": "no Slack account for you",
}

func slackChannels(c *Ctx, a *ParsedArgs, api *Api) (int, error) {
	query := ""
	if len(a.Args) > 1 {
		query = a.Args[1]
	}
	raw, r, err := slackRaw(api, "GET", "/spaces/slack/channels?query="+enc(query), nil)
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(slackJSON(raw))
		return ExitOK, nil
	}
	channels := atField(r, "channels").arr()
	if len(channels) == 0 {
		if query != "" {
			c.Out(fmt.Sprintf("No channel matches %s.", query))
		} else {
			c.Out("No channels.")
		}
		return ExitOK, nil
	}
	var rows [][]string
	for _, ch := range channels {
		o := ch.obj()
		termagIn := "no"
		if atField(o, "termagIn").truthy() {
			termagIn = "yes"
		}
		members := atField(o, "members")
		mtext := members.text()
		if members.null() {
			mtext = "-"
		}
		linked := "-"
		disabled := atField(o, "disabled")
		switch {
		case disabled.is("channel_linked"):
			linked = "another space"
			if l := atField(o, "linkedTo"); !l.nullish() {
				linked = l.text()
			}
		case disabled.truthy():
			why := disabled.text()
			if s, ok := disabled.str(); ok && slackWhyNot[s] != "" {
				why = slackWhyNot[s]
			}
			linked = "can't: " + why
		}
		rows = append(rows, []string{slackChannelLabel(o, false), termagIn, mtext, linked, atField(o, "id").text()})
	}
	c.Out(Table([]string{"CHANNEL", "TERMAG IN", "MEMBERS", "LINKED", "ID"}, rows))
	if atField(r, "nextCursor").truthy() {
		c.Out("More channels: narrow it with a query.")
	}
	return ExitOK, nil
}

func slackLink(c *Ctx, a *ParsedArgs, api *Api) (int, error) {
	space, err := slackArg(a, 1, "Name the space")
	if err != nil {
		return 0, err
	}
	createName := slackOpt(a, "create")
	if createName != "" && len(a.Args) > 2 && a.Args[2] != "" {
		return 0, usageError("Pass a channel to link, or --create <name>, not both")
	}
	if createName == "" && (a.Bool("private") || a.Bool("invite-members")) {
		return 0, usageError("--private and --invite-members go with --create")
	}
	box, err := slackBox(a)
	if err != nil {
		return 0, err
	}
	var body *Object
	var label string
	if createName != "" {
		name := strings.TrimPrefix(createName, "#")
		body = newObject().Set("create", newObject().Set("name", name).Set("private", a.Bool("private")).Set("inviteMembers", a.Bool("invite-members")))
		kind := "public"
		if a.Bool("private") {
			kind = "private"
		}
		label = fmt.Sprintf("a new %s channel #%s", kind, name)
	} else {
		raw, err := slackArg(a, 2, "Name the channel (#name or its id), or pass --create <name>")
		if err != nil {
			return 0, err
		}
		id, name, err := slackChannelID(api, raw)
		if err != nil {
			return 0, err
		}
		body = newObject().Set("channelId", id)
		label = id
		if name.truthy() {
			label = "#" + name.text()
		}
	}
	if box != nil {
		body.Set("runner", newObject().Set("box", box))
	}
	base := "/spaces/" + enc(space) + "/slack/channels"
	preview, err := slackRequest(api, "POST", base+"/preview", body)
	if err != nil {
		return 0, err
	}
	if ch := atField(preview, "channelName"); createName == "" && ch.truthy() {
		label = "#" + ch.text()
	}
	already := atField(preview, "alreadyLinked").truthy()
	// On stderr, so --json keeps stdout to the answer and --yes still shows who will see the space.
	if !already {
		c.Err(slackPreviewText(space, label, preview))
	}
	if atField(preview, "needsInvite").truthy() {
		return 0, newErr("conflict", fmt.Sprintf("termag isn't in %s: run `/invite @termag` in the channel, then link it again", label))
	}
	if !already {
		if err := confirmOrRefuse(c, a, fmt.Sprintf("Link %s to %s?", label, space)); err != nil {
			return 0, err
		}
	} else {
		// Unasked, so only while it's still linked here.
		body.Set("onlyIfLinked", true)
	}
	raw, r, err := slackRaw(api, "POST", base, body)
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(slackJSON(raw))
		return ExitOK, nil
	}
	ch := atField(r, "channel").obj()
	if atField(r, "already").truthy() {
		c.Out(fmt.Sprintf("#%s was already linked to %s.", atField(ch, "name").text(), space))
	} else {
		created := ""
		if atField(ch, "createdByTermag").truthy() {
			created = " (created)"
		}
		c.Out(fmt.Sprintf("Linked #%s to %s%s. Mention @termag there to talk to the space.", atField(ch, "name").text(), space, created))
	}
	if failed := atField(r, "failedInvites").arr(); len(failed) > 0 {
		errs := make([]string, len(failed))
		for i, f := range failed {
			errs[i] = atField(f.obj(), "error").text()
		}
		c.Err(fmt.Sprintf("termag: %d member invite(s) failed: %s", len(failed), strings.Join(errs, ", ")))
	}
	return ExitOK, nil
}

func slackUnlink(c *Ctx, a *ParsedArgs, api *Api) (int, error) {
	space, err := slackArg(a, 1, "Name the space")
	if err != nil {
		return 0, err
	}
	raw, err := slackArg(a, 2, "Name the channel (#name or its id)")
	if err != nil {
		return 0, err
	}
	// A linked channel's id is in the status; look the name up there first, so a channel termag has left still resolves.
	status, err := slackRequest(api, "GET", "/spaces/"+enc(space)+"/slack", nil)
	if err != nil {
		return 0, err
	}
	name := jsLowerCase(strings.TrimPrefix(raw, "#"))
	id := ""
	for _, ch := range atField(status, "channels").arr() {
		o := ch.obj()
		if atField(o, "channelId").is(raw) || atField(o, "name").is(name) {
			id = atField(o, "channelId").text()
			break
		}
	}
	if id == "" {
		if id, _, err = slackChannelID(api, raw); err != nil {
			return 0, err
		}
	}
	base := "/spaces/" + enc(space) + "/slack/channels/" + enc(id)
	preview, err := slackRequest(api, "GET", base, nil)
	if err != nil {
		return 0, err
	}
	chName := atField(atField(preview, "channel").obj(), "name").text()
	archive := a.Bool("archive")
	if archive && !atField(preview, "canArchive").truthy() {
		return 0, usageError(fmt.Sprintf("--archive is only for a channel termag created; #%s wasn't", chName))
	}
	andArchive := ""
	if archive {
		andArchive = " and archive it"
	}
	// The preview on stderr whatever --yes and --json say: what stops answering is never skipped.
	lines := []string{fmt.Sprintf("Unlink #%s from %s%s?", chName, space, andArchive), fmt.Sprintf("  termag stops answering for %s in #%s.", space, chName)}
	if t := atField(preview, "threads"); t.truthy() {
		word := "threads"
		if n, ok := t.num(); ok && n == 1 {
			word = "thread"
		}
		lines = append(lines, fmt.Sprintf("  %s termag %s there will stop answering.", t.text(), word))
	}
	c.Err(strings.Join(lines, "\n"))
	if err := confirmOrRefuse(c, a, fmt.Sprintf("Unlink #%s from %s%s?", chName, space, andArchive)); err != nil {
		return 0, err
	}
	path := base
	if archive {
		path += "?archive=true"
	}
	rawRes, r, err := slackRaw(api, "DELETE", path, nil)
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(slackJSON(rawRes))
	} else {
		archived := ""
		if atField(r, "archived").truthy() {
			archived = ", and archived it"
		}
		c.Out(fmt.Sprintf("Unlinked #%s from %s%s.", atField(r, "name").text(), space, archived))
	}
	return ExitOK, nil
}

func slackPauseResume(c *Ctx, a *ParsedArgs, api *Api, action string) (int, error) {
	space, err := slackArg(a, 1, "Name the space")
	if err != nil {
		return 0, err
	}
	raw, _, err := slackRaw(api, "POST", "/spaces/"+enc(space)+"/slack/"+action, nil)
	if err != nil {
		return 0, err
	}
	switch {
	case a.JSON:
		c.Out(slackJSON(raw))
	case action == "pause":
		c.Out(fmt.Sprintf("Paused %s: termag stops answering in its channels until you resume.", space))
	default:
		c.Out(fmt.Sprintf("Resumed %s.", space))
	}
	return ExitOK, nil
}

func slackDisable(c *Ctx, a *ParsedArgs, api *Api) (int, error) {
	space, err := slackArg(a, 1, "Name the space")
	if err != nil {
		return 0, err
	}
	if err := confirmOrRefuse(c, a, fmt.Sprintf("Turn Slack off for %s, unlinking every channel?", space)); err != nil {
		return 0, err
	}
	raw, r, err := slackRaw(api, "DELETE", "/spaces/"+enc(space)+"/slack", nil)
	if err != nil {
		return 0, err
	}
	remaining, unfrozen, reenabled := atField(r, "remaining"), atField(r, "unfrozen"), atField(r, "reenabled")
	incomplete := remaining.truthy() || unfrozen.truthy() || reenabled.truthy()
	if a.JSON {
		c.Out(slackJSON(raw))
		if incomplete {
			return ExitFailed, nil
		}
		return ExitOK, nil
	}
	if reenabled.truthy() {
		c.Err(fmt.Sprintf("termag: someone linked a channel to %s while it was being disabled, so Slack is on again; run `termag space slack status %s`", space, space))
		return ExitFailed, nil
	}
	c.Out(fmt.Sprintf("Slack is off for %s; %s channel(s) unlinked.", space, atField(r, "unlinked").text()))
	if unfrozen.truthy() {
		c.Err(fmt.Sprintf("termag: %s channel(s)' threads could not be frozen yet; run `termag space slack disable %s` again", unfrozen.text(), space))
	}
	if unfrozen.truthy() && !remaining.truthy() {
		return ExitFailed, nil
	}
	if remaining.truthy() {
		c.Err(fmt.Sprintf("termag: %s channel(s) are still linked; run `termag space slack disable %s` again", remaining.text(), space))
		return ExitFailed, nil
	}
	return ExitOK, nil
}

func slackRunner(c *Ctx, a *ParsedArgs, api *Api) (int, error) {
	space, err := slackArg(a, 1, "Name the space")
	if err != nil {
		return 0, err
	}
	action, err := slackArg(a, 2, "offer <email>, accept or cancel")
	if err != nil {
		return 0, err
	}
	var body *Object
	switch action {
	case "offer":
		to, err := slackArg(a, 3, "Name the owner to offer it to (their email)")
		if err != nil {
			return 0, err
		}
		body = newObject().Set("offer", to)
	case "accept":
		box, err := slackBox(a)
		if err != nil {
			return 0, err
		}
		body = newObject().Set("accept", true)
		if box != nil {
			body.Set("box", box)
		}
	case "cancel":
		body = newObject().Set("cancel", true)
	default:
		return 0, usageError(fmt.Sprintf("Unknown runner action %s: offer <email>, accept or cancel", CompactJSON(action)))
	}
	raw, s, err := slackRaw(api, "POST", "/spaces/"+enc(space)+"/slack/runner", body)
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(slackJSON(raw))
		return ExitOK, nil
	}
	switch action {
	case "offer":
		c.Out(fmt.Sprintf("Offered %s's runner to %s; they accept with `termag space slack runner %s accept`.", space, slackWho(atField(s, "pendingRunner")), space))
	case "cancel":
		c.Out(fmt.Sprintf("Withdrew the offer; you are still %s's runner.", space))
	default:
		c.Out(fmt.Sprintf("You are now %s's runner.", space))
	}
	return ExitOK, nil
}
