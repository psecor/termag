package cli

import (
	"strings"
	"testing"
)

const needsYouList = `{"items":[
 {"id":"task:t1","kind":"question","title":"Ship this release?","question":"Ship this release?","evidence":"The candidate passed.",
  "recommendation":"If no one answers by 2026-12-09T02:00:00.000+0000, it takes \"Hold it\".","choices":[{"id":"ship","label":"Ship it"},{"id":"hold","label":"Hold it"}],
  "freeText":false,"due":"2026-12-09T02:00:00.000+0000","assignee":null,"forwards":[{"by":{"id":"ed","name":"Ed"},"to":{"id":"me","name":"Me"},"note":"Your call","toYou":true},{"by":{"id":"ed"},"to":{"id":"other","name":"Other"},"note":"Not you","toYou":false}],
  "forwardedToYou":true,"canAnswer":true,"whyNot":null,"process":{"ref":"shop-files:release"},"instance":{"id":"pi1","businessKey":"rc-7","version":1},
  "project":{"name":"Shop","role":"owner"}},
 {"id":"incident:i1","kind":"needs_person","title":"Which fix?","evidence":"two candidates","recommendation":"the small one","choices":[],"freeText":true,
  "canAnswer":false,"whyNot":"Delegated to Ed","process":{"ref":"shop-files:triage"},"instance":null,"project":{"name":"Shop","role":"owner"}}
],"count":2,"answerable":1}`

func TestProcessNeedsYouLists(t *testing.T) {
	var seen []string
	c, stdout, stderr, host := processServer(t, true, map[string]struct {
		status int
		body   string
	}{"GET /agent-processes/needs-you": {200, needsYouList}}, &seen)
	if code := Run([]string{"process", "needs-you", "--host", host}, c); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	out := stdout.String()
	for _, want := range []string{
		"QUESTION  Ship this release?", "Shop / shop-files:release / rc-7", "due 2026-12-09T02:00:00.000+0000",
		"forwarded to you by Ed: Your call", "answer: termag process answer task:t1 <choice>", "choices: ship, hold",
		"ASKS      Which fix?", "Delegated to Ed", "incident:i1",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in\n%s", want, out)
		}
	}
}

func TestProcessNeedsYouPrintsNoTerminalControls(t *testing.T) {
	list := `{"items":[{"id":"task:t9","kind":"question","title":"Ship\u001b]0;pwned\u0007?","evidence":"x\u001b[2Jy","choices":[{"id":"ok"}],
	  "forwards":[{"by":{"id":"ed","name":"E\u001b[31md"},"to":{"id":"me"},"note":"n\u009bote\u202e","toYou":true}],"forwardedToYou":true,"canAnswer":false,
	  "whyNot":"Delegated to \u001b[1mEd","process":{"ref":"p:r"},"project":{"name":"Sh\u001bop","role":"owner"}}],"count":1,"answerable":0}`
	var seen []string
	c, stdout, stderr, host := processServer(t, true, map[string]struct {
		status int
		body   string
	}{"GET /agent-processes/needs-you": {200, list}}, &seen)
	if code := Run([]string{"process", "needs-you", "--host", host}, c); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	out := stdout.String()
	for _, bad := range []string{"\x1b", "\x07", "\u009b", "\u202e"} {
		if strings.Contains(out, bad) {
			t.Fatalf("printed %q in\n%q", bad, out)
		}
	}
	for _, want := range []string{"forwarded to you by E[31md: note", "Delegated to [1mEd", "task:t9"} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in\n%s", want, out)
		}
	}
}

func TestProcessAnswerSendsTheChoiceAndSaysWhenItWasLate(t *testing.T) {
	var seen []string
	c, stdout, stderr, host := processServer(t, true, map[string]struct {
		status int
		body   string
	}{
		"POST /agent-processes/tasks/t1/answer":     {200, `{"answered":true,"late":false}`},
		"POST /agent-processes/tasks/t2/answer":     {202, `{"answered":false,"late":true,"recordId":"rec9","endedAt":"2026-12-09T02:00:00Z"}`},
		"POST /agent-processes/incidents/i1/answer": {200, `{"answered":true,"late":false}`},
	}, &seen)
	for _, args := range [][]string{
		{"process", "answer", "task:t1", "ship", "--note", "checked", "--host", host},
		{"process", "answer", "task:t2", "ship", "--host", host},
		{"process", "answer", "incident:i1", "--text", "revert it", "--host", host},
	} {
		if code := Run(args, c); code != 0 {
			t.Fatalf("%v: exit %d: %s", args, code, stderr.String())
		}
	}
	if len(seen) != 3 || !strings.Contains(seen[0], `{"choice":"ship","note":"checked"}`) || !strings.Contains(seen[2], `{"text":"revert it"}`) {
		t.Fatalf("requests %v", seen)
	}
	out := stdout.String()
	if !strings.Contains(out, "Answered task:t1.") || !strings.Contains(out, "late-answer record rec9") {
		t.Fatalf("stdout %q", out)
	}
	if code := Run([]string{"process", "answer", "t1", "ship", "--host", host}, c); code == 0 {
		t.Fatal("an item without its kind should be a usage error")
	}
	if code := Run([]string{"process", "answer", "task:t1", "--host", host}, c); code == 0 {
		t.Fatal("no answer should be a usage error")
	}
}

func TestProcessDelegateAndForward(t *testing.T) {
	var seen []string
	c, stdout, stderr, host := processServer(t, true, map[string]struct {
		status int
		body   string
	}{
		"POST /agent-processes/tasks/t1/delegate":    {200, `{"delegated":true,"assignee":{"id":"ed2","name":"Ed Two"}}`},
		"POST /agent-processes/incidents/i1/forward": {200, `{"forwarded":true,"to":{"id":"ann","name":"Ann"}}`},
	}, &seen)
	for _, args := range [][]string{
		{"process", "delegate", "task:t1", "ed2@example.com", "--host", host},
		{"process", "delegate", "task:t1", "--release", "--host", host},
		{"process", "forward", "incident:i1", "ann@example.com", "--note", "billing", "--host", host},
	} {
		if code := Run(args, c); code != 0 {
			t.Fatalf("%v: exit %d: %s", args, code, stderr.String())
		}
	}
	if !strings.Contains(seen[0], `{"to":"ed2@example.com"}`) || !strings.Contains(seen[1], `{"to":null}`) || !strings.Contains(seen[2], `{"note":"billing","to":"ann@example.com"}`) {
		t.Fatalf("requests %v", seen)
	}
	if !strings.Contains(stdout.String(), "Delegated task:t1 to Ed Two") || !strings.Contains(stdout.String(), "Forwarded incident:i1 to Ann") {
		t.Fatalf("stdout %q", stdout.String())
	}
}
