package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

// `termag space share` and `termag space boxes` (cli/src/space.ts cmdSpaceShare, cmdSpaceBoxes).

func init() {
	register("space share", cmdSpaceShare)
	register("space boxes", cmdSpaceBoxes)
}

// cmdSpaceShare shares one file read-only with everyone signed in to termag.
func cmdSpaceShare(c *Ctx, a *ParsedArgs) (int, error) {
	if len(a.Args) == 0 || a.Args[0] == "" {
		return 0, spaceUsage("space share")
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
	raw, err := api.RequestRaw(context.Background(), "PUT", "/spaces/"+enc(space)+"/files/share", newObject().Set("path", ref.Path))
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(JSONText(spreadInto(newObject().Set("space", space).Set("path", ref.Path), raw)))
	} else {
		c.Out(fmt.Sprintf("%s:%s is shared: everyone signed in to termag can open its link (`termag space url %s:%s`).", space, ref.Path, space, ref.Path))
	}
	return ExitOK, nil
}

// spaceBoxGrant is one box of GET /spaces/:space/boxes, as the lines read it.
type spaceBoxGrant struct {
	ID         string  `json:"id"`
	Name       string  `json:"name"`
	Status     string  `json:"status"`
	OwnerEmail *string `json:"ownerEmail"`
	Children   []struct {
		Name string `json:"name"`
	} `json:"children"`
}

func spaceBoxesList(api *Api, base string) ([]json.RawMessage, error) {
	var res struct {
		Boxes []json.RawMessage `json:"boxes"`
	}
	if err := api.Request(context.Background(), "GET", base, nil, &res); err != nil {
		return nil, err
	}
	if res.Boxes == nil {
		res.Boxes = []json.RawMessage{}
	}
	return res.Boxes, nil
}

func cmdSpaceBoxes(c *Ctx, a *ParsedArgs) (int, error) {
	at := func(i int) string {
		if i < len(a.Args) {
			return a.Args[i]
		}
		return ""
	}
	space, action, box := at(0), at(1), at(2)
	if space == "" {
		return 0, spaceUsage("space boxes")
	}
	// As in Node, the sign-in comes first: an unknown action is a usage error only once signed in.
	api, err := spaceApi(c, a)
	if err != nil {
		return 0, err
	}
	base := "/spaces/" + enc(space) + "/boxes"
	if action == "" {
		boxes, err := spaceBoxesList(api, base)
		if err != nil {
			return 0, err
		}
		if a.JSON {
			c.Out(JSONText(newObject().Set("boxes", boxes)))
			return ExitOK, nil
		}
		// spaceApi uses a fixed bearer for the box and a refreshable source for a device login.
		boxAuth := api.Token != ""
		if boxAuth {
			c.Err("Box credentials list only directly added boxes. To see inherited boxes you own, choose Share space from the space's menu or sign in with `termag login --device <name>`.")
		}
		if len(boxes) == 0 {
			if boxAuth {
				c.Out(fmt.Sprintf("No directly added boxes to list for %s.", space))
			} else {
				c.Out(fmt.Sprintf("No boxes reach %s. Add yours with `termag space boxes %s add <box>`.", space, space))
			}
			return ExitOK, nil
		}
		var rows [][]string
		for _, raw := range boxes {
			var b spaceBoxGrant
			_ = json.Unmarshal(raw, &b)
			owner := strOr(b.OwnerEmail, "-")
			rows = append(rows, []string{b.Name, owner, b.Status})
			for _, ch := range b.Children {
				rows = append(rows, []string{fmt.Sprintf("  %s (via %s)", ch.Name, b.Name), owner, "-"})
			}
		}
		c.Out(Table([]string{"BOX", "OWNER", "STATUS"}, rows))
		return ExitOK, nil
	}
	if box == "" {
		return 0, usageError(fmt.Sprintf("Usage: termag space boxes %s %s <box>", space, action))
	}
	switch action {
	case "add":
		raw, err := api.RequestRaw(context.Background(), "POST", base, newObject().Set("box", box))
		if err != nil {
			return 0, err
		}
		if a.JSON {
			c.Out(JSONText(raw))
			return ExitOK, nil
		}
		var r struct {
			Box struct {
				Name string `json:"name"`
			} `json:"box"`
		}
		_ = json.Unmarshal(raw, &r)
		c.Out(fmt.Sprintf("%s can now reach %s, with your role.", r.Box.Name, space))
		return ExitOK, nil
	case "rm":
		boxes, err := spaceBoxesList(api, base)
		if err != nil {
			return 0, err
		}
		var found *spaceBoxGrant
		for _, raw := range boxes {
			var b spaceBoxGrant
			_ = json.Unmarshal(raw, &b)
			if b.ID == box || b.Name == box {
				found = &b
				break
			}
		}
		if found == nil {
			return 0, newErr("not_found", fmt.Sprintf("%s does not reach %s", box, space))
		}
		if err := api.Request(context.Background(), "DELETE", base+"/"+enc(found.ID), nil, nil); err != nil {
			return 0, err
		}
		if a.JSON {
			c.Out(JSONText(newObject().Set("removed", found.Name)))
		} else {
			c.Out(fmt.Sprintf("%s can no longer reach %s.", found.Name, space))
		}
		return ExitOK, nil
	}
	return 0, usageError(fmt.Sprintf("Unknown action %s. Usage: %s", CompactJSON(action), specByName["space boxes"].Usage))
}
