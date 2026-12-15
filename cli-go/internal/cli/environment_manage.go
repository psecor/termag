package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

// `termag environment show/edit/share/unshare/history/delete` (cli/src/environment.ts cmdShow,
// cmdEdit, cmdSwitch, cmdHistory, cmdDelete). Their environments and events are read as *Object
// and their fields as JS values (atVal), so a null, a missing field and a string print as the Node
// templates print them; under --json they are printed as sent.

func init() {
	register("environment show", cmdEnvironmentShow)
	register("environment edit", cmdEnvironmentEdit)
	register("environment share", envSwitch("shared"))
	register("environment unshare", envSwitch("personal"))
	register("environment history", cmdEnvironmentHistory)
	register("environment delete", cmdEnvironmentDelete)
}

// envNameArg is nameArg: the environment's name, the first positional.
func envNameArg(a *ParsedArgs, command string) (string, error) {
	if len(a.Args) == 0 || a.Args[0] == "" {
		return "", usageError("Missing the environment's name. Usage: " + specByName[command].Usage)
	}
	return a.Args[0], nil
}

func envPath(name string) string { return "/environments/" + enc(name) }

// envPersonOf is person(): a person's name, else their email; null is someone who left.
func envPersonOf(p atVal) string {
	o := p.obj()
	if !p.truthy() || o == nil {
		return "someone no longer in termag"
	}
	if n := atField(o, "name"); n.truthy() {
		return n.text()
	}
	return atField(o, "email").text()
}

// envPointerOf is pointerLabel over a JS file object: repo:branch:path, a null branch empty.
func envPointerOf(file atVal) string {
	f := file.obj()
	branch := ""
	if b := atField(f, "branch"); !b.nullish() {
		branch = b.text()
	}
	return atField(f, "repo").text() + ":" + branch + ":" + atField(f, "path").text()
}

// envRepoLabel is repoLabel: the repository, with its branch and folder when it has them.
func envRepoLabel(r *Object) string {
	var extra []string
	if b := atField(r, "branch"); b.truthy() {
		extra = append(extra, "branch "+b.text())
	}
	if p := atField(r, "path"); p.truthy() {
		extra = append(extra, "in "+p.text()+"/")
	}
	repo := atField(r, "repo").text()
	if len(extra) > 0 {
		return repo + " (" + strings.Join(extra, ", ") + ")"
	}
	return repo
}

// envRequest is one request whose answer is read as a JS object (an empty answer is {}).
func envRequest(api *Api, method, path string, body any) (*Object, error) {
	var o *Object
	if err := api.Request(context.Background(), method, path, body, &o); err != nil {
		return nil, err
	}
	if o == nil {
		o = newObject()
	}
	return o, nil
}

// withFields is { ...o, k: v, … }: o's keys in their order, then the new ones (a key o has keeps its
// place); a nil v is undefined, so left out.
func withFields(o *Object, kv ...any) *Object {
	out := newObject()
	if o != nil {
		for _, k := range o.Keys() {
			v, _ := o.Get(k)
			out.Set(k, v)
		}
	}
	for i := 0; i+1 < len(kv); i += 2 {
		if kv[i+1] != nil { // undefined: JSON.stringify leaves it out
			out.Set(kv[i].(string), kv[i+1])
		}
	}
	return out
}

func atRaw(v atVal) any {
	if v.undef() {
		return nil
	}
	return v.raw
}

func cmdEnvironmentShow(c *Ctx, a *ParsedArgs) (int, error) {
	name, err := envNameArg(a, "environment show")
	if err != nil {
		return 0, err
	}
	api, err := envApi(c, a)
	if err != nil {
		return 0, err
	}
	res, err := envRequest(api, "GET", envPath(name), nil)
	if err != nil {
		return 0, err
	}
	env := atField(res, "environment").obj()
	// A failed resolve is left out, as Node's .catch(() => null) leaves it.
	var resolved json.RawMessage
	if err := api.Request(context.Background(), "GET", envPath(name)+"/resolved", nil, &resolved); err != nil || string(bytes.TrimSpace(resolved)) == "null" {
		resolved = nil
	}
	if a.JSON {
		out := withFields(env)
		if len(resolved) > 0 {
			out.Set("resolved", resolved)
		}
		c.Out(jsJSONText(out))
		return ExitOK, nil
	}
	lines := []string{fmt.Sprintf("%s · %s, owned by %s · edited %s by %s", atField(env, "name").text(), atField(env, "visibility").text(),
		envPersonOf(atField(env, "owner")), autoDate(atField(env, "updatedAt")), envPersonOf(atField(env, "updatedBy")))}
	if atField(env, "kind").is("pointer") {
		lines = append(lines, "File: "+envPointerOf(atField(env, "file")))
	} else {
		def := ""
		if d := atField(env, "definition"); !d.undef() {
			def = JSONText(jsJSON(d.raw))
		}
		lines = append(lines, "Definition:", def)
	}
	if len(resolved) > 0 {
		r := atVal{resolved}.obj()
		lines = append(lines, "Repositories:")
		for _, repo := range atField(r, "repos").arr() {
			lines = append(lines, "  "+envRepoLabel(repo.obj()))
		}
		if size := atField(r, "size"); size.truthy() {
			if s, ok := size.str(); ok {
				lines = append(lines, "Size: "+s)
			} else {
				lines = append(lines, "Size: "+CompactJSON(jsJSON(size.raw)))
			}
		}
		for _, w := range atField(r, "warnings").arr() {
			lines = append(lines, "warning: "+w.text())
		}
	}
	lines = append(lines, "Deploy: termag project create <box>/<name> --agent claude --new-box --environment "+atField(env, "name").text())
	c.Out(strings.Join(lines, "\n"))
	return ExitOK, nil
}

func cmdEnvironmentEdit(c *Ctx, a *ParsedArgs) (int, error) {
	name, err := envNameArg(a, "environment edit")
	if err != nil {
		return 0, err
	}
	body, err := envDefinitionBody(c, a, name, "environment edit")
	if err != nil {
		return 0, err
	}
	api, err := envApi(c, a)
	if err != nil {
		return 0, err
	}
	res, err := envRequest(api, "PUT", envPath(name), body)
	if err != nil {
		return 0, envAdminOnly(err, fmt.Sprintf("%s is shared; ask an admin to change it, or make your own: termag environment create %s-mine %s", name, name, envDefinitionArgs(a)))
	}
	env := atField(res, "environment").obj()
	changed := atField(res, "changed")
	if a.JSON {
		c.Out(jsJSONText(withFields(env, "changed", atRaw(changed))))
		return ExitOK, nil
	}
	if changed.truthy() {
		c.Out(fmt.Sprintf("Saved environment %s.", atField(env, "name").text()))
	} else {
		c.Out(fmt.Sprintf("Environment %s already says that; nothing changed.", atField(env, "name").text()))
	}
	return ExitOK, nil
}

// envSwitch is cmdSwitch: share (to "shared") or unshare (to "personal"), an admin's.
func envSwitch(to string) Handler {
	command, instead := "environment unshare", "%s stays shared; ask an admin to make it personal."
	if to == "shared" {
		command, instead = "environment share", "%s stays personal: yours to use. Ask an admin to make a shared one."
	}
	return func(c *Ctx, a *ParsedArgs) (int, error) {
		name, err := envNameArg(a, command)
		if err != nil {
			return 0, err
		}
		api, err := envApi(c, a)
		if err != nil {
			return 0, err
		}
		res, err := envRequest(api, "POST", envPath(name)+"/visibility", newObject().Set("visibility", to))
		if err != nil {
			return 0, envAdminOnly(err, fmt.Sprintf(instead, name))
		}
		env := atField(res, "environment").obj()
		changed := atField(res, "changed")
		if a.JSON {
			c.Out(jsJSONText(withFields(env, "changed", atRaw(changed))))
			return ExitOK, nil
		}
		envName := atField(env, "name").text()
		switch {
		case !changed.truthy():
			c.Out(fmt.Sprintf("Environment %s is already %s.", envName, to))
		case to == "shared":
			c.Out(fmt.Sprintf("Shared environment %s: everyone signed in can use it, and admins change it.", envName))
		default:
			c.Out(fmt.Sprintf("Environment %s is personal: only its owner, %s, sees and uses it.", envName, envPersonOf(atField(env, "owner"))))
		}
		return ExitOK, nil
	}
}

var envHistoryWord = map[string]string{"environment.create": "Created", "environment.update": "Edited", "environment.delete": "Deleted", "environment.visibility": "Switched"}

// envForm is changeLines' form(): a pointer's file, or an inline definition's keys.
func envForm(f *Object) string {
	if atField(f, "kind").is("pointer") {
		return "file " + envPointerOf(atField(f, "file"))
	}
	var keys []string
	for _, k := range jsKeys(atField(f, "definition").obj()) {
		if k != "$schema" {
			keys = append(keys, k)
		}
	}
	if len(keys) == 0 {
		return "inline (empty)"
	}
	return "inline (" + strings.Join(keys, ", ") + ")"
}

// envChangeLines is changeLines: one event's changes, as history lists them.
func envChangeLines(e *Object) []string {
	before, after := atField(e, "before").obj(), atField(e, "after").obj()
	if atField(e, "action").is("environment.visibility") {
		if v := atField(after, "visibility"); after != nil && v.truthy() {
			was := "personal"
			if b := atField(before, "visibility"); !b.nullish() {
				was = b.text()
			}
			return []string{was + " → " + v.text()}
		}
		return nil
	}
	if before == nil || after == nil {
		f := after
		if f == nil {
			f = before
		}
		if f == nil {
			return nil
		}
		return []string{envForm(f)}
	}
	var lines []string
	if bn, an := atField(before, "name"), atField(after, "name"); !jsStrictEqual(bn, an) {
		lines = append(lines, "renamed "+bn.text()+" → "+an.text())
	}
	bk, ak := atField(before, "kind"), atField(after, "kind")
	switch {
	case !jsStrictEqual(bk, ak):
		lines = append(lines, envForm(before)+" → "+envForm(after))
	case bk.is("pointer"):
		if b, a := envPointerOf(atField(before, "file")), envPointerOf(atField(after, "file")); b != a {
			lines = append(lines, "file "+b+" → "+a)
		}
	case bk.is("inline"):
		bd, ad := atField(before, "definition").obj(), atField(after, "definition").obj()
		seen := map[string]bool{}
		var keys []string
		for _, k := range append(jsKeys(bd), jsKeys(ad)...) {
			if !seen[k] {
				seen[k] = true
				keys = append(keys, k)
			}
		}
		for _, k := range keys {
			was, wok := envStringify(bd, k)
			now, nok := envStringify(ad, k)
			switch {
			case wok == nok && was == now:
			case !wok:
				lines = append(lines, "added "+k+": "+now)
			case !nok:
				lines = append(lines, "removed "+k)
			default:
				lines = append(lines, k+": "+was+" → "+now)
			}
		}
	}
	return lines
}

// envStringify is JSON.stringify(o[k]); false when it is undefined (no such key).
func envStringify(o *Object, k string) (string, bool) {
	v := atField(o, k)
	if v.undef() {
		return "", false
	}
	return CompactJSON(jsJSON(v.raw)), true
}

// jsStrictEqual is === between two JSON primitives (objects are never equal, as two parses aren't).
func jsStrictEqual(a, b atVal) bool {
	if a.undef() || b.undef() {
		return a.undef() && b.undef()
	}
	if s, ok := a.str(); ok {
		t, ok := b.str()
		return ok && s == t
	}
	if n, ok := a.num(); ok {
		m, ok := b.num()
		return ok && n == m
	}
	if a.obj() != nil || a.arr() != nil || string(a.raw) == "[]" {
		return false
	}
	return string(a.raw) == string(b.raw)
}

func cmdEnvironmentHistory(c *Ctx, a *ParsedArgs) (int, error) {
	name, err := envNameArg(a, "environment history")
	if err != nil {
		return 0, err
	}
	api, err := envApi(c, a)
	if err != nil {
		return 0, err
	}
	res, err := envRequest(api, "GET", envPath(name)+"/events", nil)
	if err != nil {
		return 0, err
	}
	events := atField(res, "events")
	if a.JSON {
		c.Out(jsJSONText(atRaw(events)))
		return ExitOK, nil
	}
	list := events.arr()
	if len(list) == 0 {
		c.Out(fmt.Sprintf("No history for %s.", name))
		return ExitOK, nil
	}
	blocks := make([]string, len(list))
	for i, ev := range list {
		e := ev.obj()
		action := atField(e, "action")
		word := action.text()
		if s, ok := action.str(); ok && envHistoryWord[s] != "" {
			word = envHistoryWord[s]
		}
		lines := []string{fmt.Sprintf("%s  %s by %s", autoDate(atField(e, "at")), word, envPersonOf(atField(e, "actor")))}
		for _, l := range envChangeLines(e) {
			lines = append(lines, "  "+l)
		}
		blocks[i] = strings.Join(lines, "\n")
	}
	c.Out(strings.Join(blocks, "\n"))
	return ExitOK, nil
}

func cmdEnvironmentDelete(c *Ctx, a *ParsedArgs) (int, error) {
	name, err := envNameArg(a, "environment delete")
	if err != nil {
		return 0, err
	}
	if err := confirmOrRefuse(c, a, fmt.Sprintf("Delete environment %s (a shared one for everyone; its history stays)?", name)); err != nil {
		return 0, err
	}
	api, err := envApi(c, a)
	if err != nil {
		return 0, err
	}
	if err := api.Request(context.Background(), "DELETE", envPath(name), nil, nil); err != nil {
		return 0, envAdminOnly(err, name+" is shared; ask an admin to delete it.")
	}
	if a.JSON {
		c.Out(JSONText(newObject().Set("name", name).Set("deleted", true)))
	} else {
		c.Out(fmt.Sprintf("Deleted environment %s.", name))
	}
	return ExitOK, nil
}

// jsKeys is Object.keys: integer-like keys first, ascending, then the rest in insertion order.
func jsKeys(o *Object) []string {
	if o == nil {
		return nil
	}
	var ints, rest []string
	for _, k := range o.Keys() {
		if jsIndexKey(k) {
			ints = append(ints, k)
		} else {
			rest = append(rest, k)
		}
	}
	sort.SliceStable(ints, func(i, j int) bool {
		a, _ := strconv.ParseUint(ints[i], 10, 32)
		b, _ := strconv.ParseUint(ints[j], 10, 32)
		return a < b
	})
	return append(ints, rest...)
}

// jsIndexKey says whether JS orders k as an array index: a canonical integer below 2^32-1.
func jsIndexKey(k string) bool {
	if k == "" || (len(k) > 1 && k[0] == '0') {
		return false
	}
	n, err := strconv.ParseUint(k, 10, 64)
	return err == nil && n < 1<<32-1
}

// jsJSONText is JSON.stringify(v, null, 2) for a value that holds the orchestrator's JSON as sent:
// its strings unescaped, its numbers and keys as JS holds them (jsJSON), not as they came.
func jsJSONText(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return JSONText(v)
	}
	return JSONText(jsJSON(b))
}

// jsJSON is raw JSON as JSON.parse would hold it, ready for JSONText or CompactJSON to print the way
// JSON.stringify does: objects in Object.keys order (a repeated key's last value in its first place),
// numbers as JS prints them, strings unescaped.
func jsJSON(raw json.RawMessage) any {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	v, err := jsJSONValue(dec)
	if err != nil {
		return raw
	}
	return v
}

func jsJSONValue(dec *json.Decoder) (any, error) {
	t, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch v := t.(type) {
	case json.Delim:
		if v == '[' {
			out := []any{}
			for dec.More() {
				item, err := jsJSONValue(dec)
				if err != nil {
					return nil, err
				}
				out = append(out, item)
			}
			_, err := dec.Token()
			return out, err
		}
		o := newObject()
		for dec.More() {
			kt, err := dec.Token()
			if err != nil {
				return nil, err
			}
			item, err := jsJSONValue(dec)
			if err != nil {
				return nil, err
			}
			o.Set(kt.(string), item)
		}
		if _, err := dec.Token(); err != nil {
			return nil, err
		}
		ordered := newObject()
		for _, k := range jsKeys(o) {
			val, _ := o.Get(k)
			ordered.Set(k, val)
		}
		return ordered, nil
	case json.Number:
		f, err := strconv.ParseFloat(string(v), 64)
		if err != nil {
			return json.Number(v), nil
		}
		return json.Number(jsNumberString(f)), nil
	default:
		return v, nil
	}
}
