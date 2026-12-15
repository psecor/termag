package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

// `termag space unshare`, `space create` and `space members` (cli/src/space.ts cmdSpaceUnshare,
// cmdSpaceCreate, cmdSpaceMembers). Under --json the orchestrator's answers are printed as sent.

func init() {
	register("space unshare", cmdSpaceUnshare)
	register("space create", cmdSpaceCreate)
	register("space members", cmdSpaceMembers)
}

// cmdSpaceUnshare makes a shared file private again.
func cmdSpaceUnshare(c *Ctx, a *ParsedArgs) (int, error) {
	if len(a.Args) == 0 || a.Args[0] == "" {
		return 0, spaceUsage("space unshare")
	}
	ref := parseRemote(a.Args[0])
	if ref.Path == "" || strings.HasSuffix(ref.Path, "/") {
		return 0, usageError("Name a file, not a folder: only one file is shared at a time")
	}
	api, err := spaceApi(c, a)
	if err != nil {
		return 0, err
	}
	space, err := spaceOfDefaults(api, ref, spaceDefaultsOf(c, a))
	if err != nil {
		return 0, err
	}
	raw, err := api.RequestRaw(context.Background(), "DELETE", "/spaces/"+enc(space)+"/files/share?path="+encQuery(ref.Path), nil)
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(JSONText(spreadInto(newObject().Set("space", space).Set("path", ref.Path), raw)))
	} else {
		c.Out(fmt.Sprintf("%s:%s is private: only the space's members can open it.", space, ref.Path))
	}
	return ExitOK, nil
}

func cmdSpaceCreate(c *Ctx, a *ParsedArgs) (int, error) {
	if len(a.Args) == 0 || a.Args[0] == "" {
		return 0, spaceUsage("space create")
	}
	name := a.Args[0]
	api, err := spaceApi(c, a)
	if err != nil {
		return 0, err
	}
	body := newObject().Set("name", name)
	if d, ok := a.Str("description"); ok {
		body.Set("description", d) // JSON.stringify drops an undefined one
	}
	var res struct {
		Space json.RawMessage `json:"space"`
	}
	if err := api.Request(context.Background(), "POST", "/spaces", body, &res); err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(JSONText(newObject().Set("space", res.Space)))
		return ExitOK, nil
	}
	var s struct {
		Name string `json:"name"`
	}
	_ = json.Unmarshal(res.Space, &s)
	c.Out(fmt.Sprintf("Created space %s. Add people with `termag space members %s add <email> <role>`, boxes with `termag space boxes %s add <box>`.", s.Name, s.Name, s.Name))
	return ExitOK, nil
}

// spaceMembersView is GET /spaces/:space/members, as the lines read it.
type spaceMembersView struct {
	Members []struct {
		UserID string `json:"userId"`
		Email  string `json:"email"`
		Role   string `json:"role"`
	} `json:"members"`
	Invites []struct {
		ID    string `json:"id"`
		Email string `json:"email"`
		Role  string `json:"role"`
	} `json:"invites"`
}

func cmdSpaceMembers(c *Ctx, a *ParsedArgs) (int, error) {
	at := func(i int) string {
		if i < len(a.Args) {
			return a.Args[i]
		}
		return ""
	}
	space, action, who, role := at(0), at(1), at(2), at(3)
	if space == "" {
		return 0, spaceUsage("space members")
	}
	// As in Node, the sign-in comes first: an unknown action is a usage error only once signed in.
	api, err := spaceApi(c, a)
	if err != nil {
		return 0, err
	}
	base := "/spaces/" + enc(space) + "/members"
	switch action {
	case "":
		raw, err := api.RequestRaw(context.Background(), "GET", base, nil)
		if err != nil {
			return 0, err
		}
		if a.JSON {
			c.Out(JSONText(raw))
			return ExitOK, nil
		}
		var r spaceMembersView
		_ = json.Unmarshal(raw, &r)
		rows := [][]string{}
		for _, m := range r.Members {
			rows = append(rows, []string{m.Email, m.Role})
		}
		for _, i := range r.Invites {
			rows = append(rows, []string{i.Email, i.Role + " (not signed in yet)"})
		}
		c.Out(Table([]string{"MEMBER", "ROLE"}, rows))
		return ExitOK, nil
	case "add":
		if who == "" || role == "" {
			return 0, usageError(fmt.Sprintf("Usage: termag space members %s add <email> <owner|editor|viewer>", space))
		}
		raw, err := api.RequestRaw(context.Background(), "POST", base, newObject().Set("email", who).Set("role", role))
		if err != nil {
			return 0, err
		}
		if a.JSON {
			c.Out(JSONText(raw))
			return ExitOK, nil
		}
		var r struct {
			Member *struct {
				Email string `json:"email"`
				Role  string `json:"role"`
			} `json:"member"`
		}
		_ = json.Unmarshal(raw, &r)
		if r.Member != nil {
			c.Out(fmt.Sprintf("%s is now %s of %s.", r.Member.Email, r.Member.Role, space))
		} else {
			c.Out(fmt.Sprintf("%s has not signed in to termag yet; they become %s of %s at their first sign-in.", who, role, space))
		}
		return ExitOK, nil
	case "rm":
		if who == "" {
			return 0, usageError(fmt.Sprintf("Usage: termag space members %s rm <email>", space))
		}
		var r spaceMembersView
		if err := api.Request(context.Background(), "GET", base, nil, &r); err != nil {
			return 0, err
		}
		// Node compares toLowerCase() on both sides: Unicode lowering (İ, the Kelvin sign) included.
		lower := jsLowerCase(who)
		path, member := "", false
		for _, m := range r.Members {
			if jsLowerCase(m.Email) == lower {
				path, member = base+"/"+enc(m.UserID), true
				break
			}
		}
		if path == "" {
			for _, i := range r.Invites {
				if jsLowerCase(i.Email) == lower {
					path = "/spaces/" + enc(space) + "/invites/" + enc(i.ID)
					break
				}
			}
		}
		if path == "" {
			return 0, newErr("not_found", fmt.Sprintf("%s is not a member of %s", who, space))
		}
		if err := api.Request(context.Background(), "DELETE", path, nil, nil); err != nil {
			return 0, err
		}
		if a.JSON {
			c.Out(JSONText(newObject().Set("removed", who)))
		} else {
			with := ""
			if member {
				with = ", with their boxes"
			}
			c.Out(fmt.Sprintf("Removed %s from %s%s.", who, space, with))
		}
		return ExitOK, nil
	}
	return 0, usageError(fmt.Sprintf("Unknown action %s. Usage: %s", CompactJSON(action), specByName["space members"].Usage))
}

// encQuery is encodeURIComponent for a query value as fetch sends it: the WHATWG URL parser also
// percent-encodes ' in a special URL's query, so Node's request carries %27 where
// encodeURIComponent left the apostrophe.
func encQuery(s string) string { return strings.ReplaceAll(enc(s), "'", "%27") }
