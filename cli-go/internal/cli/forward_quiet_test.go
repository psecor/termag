package cli

import (
	"fmt"
	"net"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

// A step on the quiet state machine: down (a cause), up, gaveUp, ready, endWarm, or tick (the
// clock moves on by d).
type fwdQuietStep struct {
	op    string
	local int
	cause string
	d     time.Duration
}

func fwdQuietRun(t *testing.T, warm bool, steps []fwdQuietStep) []string {
	t.Helper()
	clock := time.Date(2026, 11, 23, 12, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	var lines []string
	q := fwdNewQuiet("local-webapp", 30*time.Second, time.Hour, warm, func(l string) { mu.Lock(); lines = append(lines, l); mu.Unlock() }, func() time.Time { return clock })
	t.Cleanup(q.stop)
	ports := map[int]fwdListening{3002: {Port: 3002, Local: 3002, Name: "rspack"}, 3000: {Port: 3000, Local: 3000, Name: "app"}}
	for _, s := range steps {
		p := ports[s.local]
		switch s.op {
		case "down":
			q.down(p, s.cause)
		case "up":
			q.up(p)
		case "gaveUp":
			if !q.gaveUp(s.local) {
				lines = append(lines, "(gaveUp left to the caps)")
			}
		case "ready":
			q.ready()
		case "endWarm":
			q.endWarm()
		case "tick":
			clock = clock.Add(s.d)
		default:
			t.Fatalf("step %q", s.op)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	return append([]string(nil), lines...)
}

// fwdFlap: a dev server's rebuild as the forward sees it: the held connection reset, a few dials
// refused port_closed, a connection that gives up, then one through.
func fwdFlap(local int, closedFor time.Duration) []fwdQuietStep {
	return []fwdQuietStep{
		{op: "down", local: local, cause: fwdQuietReset},
		{op: "down", local: local, cause: fwdQuietClosed},
		{op: "tick", d: closedFor / 2},
		{op: "down", local: local, cause: fwdQuietClosed},
		{op: "down", local: local, cause: fwdQuietClosed},
		{op: "gaveUp", local: local},
		{op: "tick", d: closedFor / 2},
		{op: "down", local: local, cause: fwdQuietClosed},
		{op: "up", local: local},
	}
}

func TestForwardQuietStateMachine(t *testing.T) {
	const (
		enterReset  = "rspack (localhost:3002): local-webapp reset a connection to port 3002, as a dev server does when it rebuilds or restarts; new connections dial again, and a line says when it's back"
		enterClosed = "rspack (localhost:3002): nothing listens on port 3002 on local-webapp right now, as while a dev server rebuilds or restarts; connections wait up to 30 s each, and a line says when it's back"
		enterParked = "rspack (localhost:3002): local-webapp is stopped or hibernated, and a forward never starts it; run `termag box start local-webapp` and try again; connections wait up to 30 s each, and a line says when it's back"
	)
	back := func(after int, why string) string {
		return fmt.Sprintf("rspack (localhost:3002) is back after %d s (%s)", after, why)
	}
	closedWhy := "port 3002 on local-webapp was closed, as while a dev server rebuilds"
	var flaps []fwdQuietStep
	var flapWant []string
	for i := 0; i < 5; i++ {
		flaps = append(flaps, fwdFlap(3002, 42*time.Second)...)
		flaps = append(flaps, fwdQuietStep{op: "tick", d: 20 * time.Second})
		flapWant = append(flapWant, enterReset, back(42, closedWhy)+"; 1 connection gave up waiting meanwhile")
	}
	cases := []struct {
		name  string
		warm  bool
		steps []fwdQuietStep
		want  []string
	}{
		{
			// N flaps: 2N lines, not the 4N-and-more of a cap summary per 30 s.
			name:  "a port that flaps 5 times says each going quiet and each coming back, once",
			steps: flaps, want: flapWant,
		},
		{
			name: "a closed port, refused again and again, is one line in and one out",
			steps: []fwdQuietStep{
				{op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "tick", d: 10 * time.Second}, {op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "tick", d: 10 * time.Second}, {op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "up", local: 3002},
			},
			want: []string{enterClosed, back(20, closedWhy)},
		},
		{
			name: "a reset alone, then a connection through, names the reset",
			steps: []fwdQuietStep{
				{op: "down", local: 3002, cause: fwdQuietReset}, {op: "tick", d: 2 * time.Second}, {op: "up", local: 3002},
			},
			want: []string{enterReset, back(2, "local-webapp had reset a connection")},
		},
		{
			name: "a box that parks while the port is closed is news: said once more",
			steps: []fwdQuietStep{
				{op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "down", local: 3002, cause: fwdQuietParked},
				{op: "down", local: 3002, cause: fwdQuietParked},
				{op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "tick", d: 90 * time.Second}, {op: "up", local: 3002},
			},
			want: []string{enterClosed, enterParked, back(90, "local-webapp was stopped or hibernated")},
		},
		{
			name:  "a port that answers without going quiet says nothing",
			steps: []fwdQuietStep{{op: "up", local: 3002}, {op: "up", local: 3002}},
		},
		{
			name: "two ports go quiet and come back on their own",
			steps: []fwdQuietStep{
				{op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "down", local: 3000, cause: fwdQuietClosed},
				{op: "tick", d: 5 * time.Second}, {op: "up", local: 3000},
				{op: "tick", d: 5 * time.Second}, {op: "up", local: 3002},
			},
			want: []string{
				enterClosed,
				"app (localhost:3000): nothing listens on port 3000 on local-webapp right now, as while a dev server rebuilds or restarts; connections wait up to 30 s each, and a line says when it's back",
				"app (localhost:3000) is back after 5 s (port 3000 on local-webapp was closed, as while a dev server rebuilds)",
				back(10, closedWhy),
			},
		},
		{
			name:  "a connection that gives up on a port that isn't quiet is the caps' to say",
			steps: []fwdQuietStep{{op: "gaveUp", local: 3002}},
			want:  []string{"(gaveUp left to the caps)"},
		},
		{
			// Cold start: the stack this command started is still building its dev server.
			name: "during the warm-up a port's first build is held, and once it answered its flaps are said",
			warm: true,
			steps: append([]fwdQuietStep{
				{op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "tick", d: 50 * time.Second}, {op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "ready"},
				{op: "tick", d: 50 * time.Second}, {op: "up", local: 3002},
			}, fwdFlap(3002, 4*time.Second)...),
			want: []string{enterReset, back(4, closedWhy) + "; 1 connection gave up waiting meanwhile"},
		},
		{
			name: "a port still refused when the warm-up's grace ends is said then, and its coming back too",
			warm: true,
			steps: []fwdQuietStep{
				{op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "ready"}, {op: "tick", d: time.Hour - 2*time.Second},
				// A connection waiting on it as the grace ends: fresh evidence.
				{op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "tick", d: 2 * time.Second}, {op: "endWarm"},
				{op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "tick", d: 30 * time.Second}, {op: "up", local: 3002},
			},
			want: []string{
				"rspack (localhost:3002): still quiet 3600 s after the stack came up: nothing listens on port 3002 on local-webapp right now, as while a dev server rebuilds or restarts; connections wait up to 30 s each, and a line says when it's back",
				back(3630, closedWhy),
			},
		},
		{
			// Devin on #2222: the startup probe gave up at 77 s, the app bound at 100 s with nobody
			// connecting, and the grace's end said nothing listens on its port.
			name: "a port last refused long before the warm-up's grace ends isn't said: that refusal proves nothing now",
			warm: true,
			steps: []fwdQuietStep{
				{op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "tick", d: 77 * time.Second}, {op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "ready"}, {op: "tick", d: 103 * time.Second}, {op: "endWarm"},
				// Its state went with it: a refusal now starts afresh, said at once.
				{op: "tick", d: 10 * time.Second}, {op: "down", local: 3002, cause: fwdQuietClosed},
				{op: "tick", d: 5 * time.Second}, {op: "up", local: 3002},
			},
			want: []string{enterClosed, back(5, closedWhy)},
		},
		{
			name: "after the warm-up's grace a new quiet port is said at once",
			warm: true,
			steps: []fwdQuietStep{
				{op: "ready"}, {op: "endWarm"},
				{op: "down", local: 3002, cause: fwdQuietClosed}, {op: "up", local: 3002},
			},
			want: []string{enterClosed, back(0, closedWhy)},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := fwdQuietRun(t, tc.warm, tc.steps)
			if strings.Join(got, "\n") != strings.Join(tc.want, "\n") {
				t.Errorf("got\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(tc.want, "\n"))
			}
		})
	}
}

func TestForwardQuietReadyEndsTheWarmUpAfterItsGrace(t *testing.T) {
	var mu sync.Mutex
	var lines []string
	q := fwdNewQuiet("devbox", 30*time.Second, 50*time.Millisecond, true, func(l string) { mu.Lock(); lines = append(lines, l); mu.Unlock() }, time.Now)
	defer q.stop()
	q.down(fwdListening{Port: 3002, Local: 3002, Name: "rspack"}, fwdQuietClosed)
	q.ready()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(lines)
		mu.Unlock()
		if n == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(lines) != 1 || !strings.HasPrefix(lines[0], "rspack (localhost:3002): still quiet 0 s after the stack came up: ") {
		t.Fatalf("lines %q", lines)
	}
}

// fwdAfterN: the pauses' sum, a second either way.
var fwdAfterN = regexp.MustCompile(`after \d+ s`)

// fwdRunFlaps drives a forward through a dev server's rebuilds against the fake: per flap, the
// connection the browser held is reset (1011), the next is refused port_closed a few times, then
// gets through. It returns the forward's notices.
func fwdRunFlaps(t *testing.T, flaps int) []string {
	f := fwdNewFake(t)
	portClosed := "refuse:502:port_closed:Nothing listens on that port on the box"
	a := fwdFreePort(t)
	_, notes := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) {
		o.capRetry = 20 * time.Millisecond
		o.capNotice = 60 * time.Millisecond
	})
	for i := 0; i < flaps; i++ {
		// Each flap's dials queued as it starts: the last refusal's next dial is the echo's.
		f.mu.Lock()
		f.queue[3000] = []string{"closeAfterOpen:1011", portClosed, portClosed, portClosed, portClosed, portClosed}
		f.closedAtOpen = 0
		f.mu.Unlock()
		fwdEchoAfterOpenClose(t, f, a, []byte("x"))
		if got := fwdEchoOpen(t, a, []byte("x")); string(got) != "x" {
			t.Fatalf("flap %d: echoed %q", i, got)
		}
		time.Sleep(100 * time.Millisecond)
	}
	out := notes()
	for i := range out {
		out[i] = fwdAfterN.ReplaceAllString(strings.ReplaceAll(out[i], fmt.Sprint(a), "LOCAL"), "after N s")
	}
	if testing.Verbose() {
		t.Logf("notices:\n%s", strings.Join(out, "\n"))
	}
	return out
}

func TestForwardFlapsAreSaidOnceEach(t *testing.T) {
	got := fwdRunFlaps(t, 3)
	enter := "devbox:3000 (localhost:LOCAL): devbox reset a connection to port 3000, as a dev server does when it rebuilds or restarts; new connections dial again, and a line says when it's back"
	back := "devbox:3000 (localhost:LOCAL) is back after N s (port 3000 on devbox was closed, as while a dev server rebuilds)"
	want := []string{enter, back, enter, back, enter, back}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("got\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	for _, l := range got {
		if strings.Contains(l, "orchestrator refused") || strings.Contains(l, "this forward holds") {
			t.Errorf("a box-side flap blamed on the orchestrator, or with the holds: %q", l)
		}
	}
}

func TestForwardWarmUpHoldsAColdBuild(t *testing.T) {
	f := fwdNewFake(t)
	portClosed := "refuse:502:port_closed:Nothing listens on that port on the box"
	f.queue[3000] = []string{portClosed, portClosed, portClosed}
	a := fwdFreePort(t)
	fw, notes := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) {
		o.capRetry = 20 * time.Millisecond
		o.warmup = true
	})
	fw.stackReady()
	if got := fwdEchoOpen(t, a, []byte("x")); string(got) != "x" {
		t.Fatalf("echoed %q", got)
	}
	if got := notes(); len(got) != 0 {
		t.Fatalf("a cold build said %q", got)
	}
}

// fwdQuietHas: whether q holds any state for local.
func fwdQuietHas(q *fwdQuiet, local int) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	_, p := q.ports[local]
	_, l := q.label[local]
	_, w := q.warmed[local]
	return p || l || w
}

func TestForwardQuietForgetsAnUnboundPort(t *testing.T) {
	var lines []string
	q := fwdNewQuiet("local-webapp", 30*time.Second, time.Hour, true, func(l string) { lines = append(lines, l) }, time.Now)
	defer q.stop()
	p := fwdListening{Port: 3002, Local: 3002, Name: "rspack"}
	q.down(p, fwdQuietClosed)
	q.ready()
	q.forget(3002)
	// A relay still ending on it, after the unbind, leaves nothing either.
	q.down(p, fwdQuietReset)
	q.up(p)
	if q.gaveUp(3002) {
		t.Error("a gone port counted a give-up")
	}
	if fwdQuietHas(q, 3002) {
		t.Fatal("state left for an unbound port")
	}
	q.endWarm()
	if len(lines) != 0 {
		t.Fatalf("an unbound port said %q", lines)
	}
	q.bound(3002)
	q.down(p, fwdQuietClosed)
	q.up(p)
	if len(lines) != 2 || !strings.HasPrefix(lines[1], "rspack (localhost:3002) is back after 0 s") {
		t.Fatalf("a rebound port's flap: %q", lines)
	}
}

// Bugbot on #2222: closePort (a dev stack's followPorts) left the port's quiet state, so
// the warm-up's end said "still quiet" for a forward that had ended, and a later bind on the same
// local port inherited the old flap.
func TestForwardClosePortDuringWarmUpLeavesNoQuietState(t *testing.T) {
	f := fwdNewFake(t)
	portClosed := "refuse:502:port_closed:Nothing listens on that port on the box"
	q := make([]string, 200)
	for i := range q {
		q[i] = portClosed
	}
	f.queue[3000] = q
	a := fwdFreePort(t)
	fw, notes := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) {
		o.capRetry = 20 * time.Millisecond
		o.warmup = true
		o.warmGrace = 200 * time.Millisecond
	})
	conn, err := net.Dial("tcp", fwdHostPort("127.0.0.1", a))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	fwdUntil(t, func() bool { return fwdQuietHas(fw.quiet, a) })
	fw.stackReady()
	fw.closePort(a)
	if fwdQuietHas(fw.quiet, a) {
		t.Fatal("closePort left the port's quiet state")
	}
	// Past the warm-up's grace: nothing is said for the unbound port.
	time.Sleep(400 * time.Millisecond)
	if got := notes(); len(got) != 0 {
		t.Fatalf("an unbound port said %q", got)
	}
	// Bound again on the same local port, its flap starts fresh: said going quiet, and back.
	f.mu.Lock()
	f.queue[3000] = []string{portClosed, portClosed}
	f.mu.Unlock()
	if _, err := fw.add([]fwdPort{{Port: 3000, Local: a, Name: "devbox:3000"}}); err != nil {
		t.Fatal(err)
	}
	if got := fwdEchoOpen(t, a, []byte("x")); string(got) != "x" {
		t.Fatalf("echoed %q", got)
	}
	got := notes()
	for i := range got {
		got[i] = fwdAfterN.ReplaceAllString(strings.ReplaceAll(got[i], fmt.Sprint(a), "LOCAL"), "after N s")
	}
	want := []string{
		"devbox:3000 (localhost:LOCAL): nothing listens on port 3000 on devbox right now, as while a dev server rebuilds or restarts; connections wait up to 30 s each, and a line says when it's back",
		"devbox:3000 (localhost:LOCAL) is back after N s (port 3000 on devbox was closed, as while a dev server rebuilds)",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("got\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

// Devin on #2222: the warm-up's end marked a port said and printed after unlocking, so a recovery
// in between could print "is back" before "still quiet". Lines are printed under the lock now.
func TestForwardQuietWarmUpEndAndRecoveryPrintInOrder(t *testing.T) {
	still := "rspack (localhost:3002): still quiet"
	for i := 0; i < 500; i++ {
		var mu sync.Mutex
		var lines []string
		q := fwdNewQuiet("devbox", 30*time.Second, time.Hour, true, func(l string) { mu.Lock(); lines = append(lines, l); mu.Unlock() }, time.Now)
		p := fwdListening{Port: 3002, Local: 3002, Name: "rspack"}
		q.down(p, fwdQuietClosed)
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); q.endWarm() }()
		go func() { defer wg.Done(); q.up(p) }()
		wg.Wait()
		q.stop()
		// Either the recovery came first (nothing was said, nothing to take back), or both lines
		// came, in that order.
		ok := len(lines) == 0 || (len(lines) == 2 && strings.HasPrefix(lines[0], still) && strings.HasPrefix(lines[1], "rspack (localhost:3002) is back"))
		if !ok {
			t.Fatalf("run %d: %q", i, lines)
		}
	}
}

// Devin on #2222: a send-only stream (a log collector) never answers, so a quiet port that
// accepted one stayed quiet. Bytes sent on a tunnel that stays open quietSettle say it's back.
func TestForwardSendOnlyStreamEndsTheQuiet(t *testing.T) {
	f := fwdNewFake(t)
	portClosed := "refuse:502:port_closed:Nothing listens on that port on the box"
	f.queue[3000] = []string{portClosed, portClosed}
	f.behave[3000] = "sink"
	a := fwdFreePort(t)
	_, notes := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) {
		o.capRetry = 20 * time.Millisecond
		o.quietSettle = 100 * time.Millisecond
	})
	conn, err := net.Dial("tcp", fwdHostPort("127.0.0.1", a))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := conn.Write([]byte("log line\n")); err != nil {
		t.Fatal(err)
	}
	fwdUntil(t, func() bool { return len(notes()) == 2 })
	got := notes()
	if !strings.Contains(got[0], "nothing listens on port 3000") || !strings.Contains(got[1], "is back after") {
		t.Fatalf("notes %q", got)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.conns) != 1 || f.conns[0].received == 0 {
		t.Fatalf("the box got nothing: %+v", f.conns)
	}
}

// A tunnel the box resets at once, before quietSettle, isn't back: still one quiet line, no back.
func TestForwardAnImmediateResetIsNotARecovery(t *testing.T) {
	f := fwdNewFake(t)
	portClosed := "refuse:502:port_closed:Nothing listens on that port on the box"
	f.queue[3000] = []string{portClosed, "closeAfterFirstFrame:1011"}
	a := fwdFreePort(t)
	_, notes := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) {
		o.capRetry = 20 * time.Millisecond
		o.quietSettle = 300 * time.Millisecond
	})
	fwdEchoOpen(t, a, []byte("x"))
	time.Sleep(500 * time.Millisecond)
	if got := notes(); len(got) != 1 || !strings.Contains(got[0], "nothing listens on port 3000") {
		t.Fatalf("notes %q", got)
	}
}

// Devin on #2222: a connection on a quiet port that then waited out a 429 too_many_tunnels to its
// deadline was counted as the quiet port's; it's the caps'.
func TestForwardACapTimeoutOnAQuietPortIsTheCaps(t *testing.T) {
	f := fwdNewFake(t)
	portClosed := "refuse:502:port_closed:Nothing listens on that port on the box"
	full := "refuse:429:too_many_tunnels:At most 128 forwarded connections to one box"
	q := []string{portClosed}
	for i := 0; i < 100; i++ {
		q = append(q, full)
	}
	f.queue[3000] = q
	a := fwdFreePort(t)
	fw, notes := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) {
		o.capRetry = 20 * time.Millisecond
		o.capWait = 300 * time.Millisecond
		o.capNotice = 50 * time.Millisecond
	})
	fwdEchoOpen(t, a, []byte("x"))
	fwdUntil(t, func() bool {
		for _, l := range notes() {
			if strings.Contains(l, "closed without a slot") || strings.Contains(l, "and was closed") {
				return true
			}
		}
		return false
	})
	fw.quiet.mu.Lock()
	defer fw.quiet.mu.Unlock()
	if st := fw.quiet.ports[a]; st == nil || st.gaveUp != 0 {
		t.Fatalf("quiet state %+v: the cap's timeout counted as the outage's", st)
	}
}

// Devin on #2222: a tunnel still draining from before the port closed settled after a fresh
// refusal and cleared the newer outage. A tunnel ends an outage only if it opened after the
// port's latest refusal.
func TestForwardQuietAnOlderTunnelDoesNotEndANewerOutage(t *testing.T) {
	clock := time.Date(2026, 11, 23, 12, 0, 0, 0, time.UTC)
	var lines []string
	q := fwdNewQuiet("devbox", 30*time.Second, time.Hour, false, func(l string) { lines = append(lines, l) }, func() time.Time { return clock })
	defer q.stop()
	p := fwdListening{Port: 3002, Local: 3002, Name: "rspack"}
	old := clock // the draining tunnel opened while the port still listened
	clock = clock.Add(5 * time.Second)
	q.down(p, fwdQuietClosed) // a fresh refusal, after it opened
	clock = clock.Add(2 * time.Second)
	q.upSince(p, old) // the old tunnel settles
	if len(lines) != 1 {
		t.Fatalf("an older tunnel ended the outage: %q", lines)
	}
	clock = clock.Add(time.Second)
	q.down(p, fwdQuietClosed)
	newer := clock.Add(time.Second)
	clock = newer.Add(2 * time.Second)
	q.upSince(p, newer) // a tunnel opened after the last refusal does
	if len(lines) != 2 || !strings.HasPrefix(lines[1], "rspack (localhost:3002) is back after 6 s") {
		t.Fatalf("lines %q", lines)
	}
}

// The same through the forward, in a fixed order (Devin on #2222: with a real timer, the old
// tunnel's settle could fire before the refusal, and the test passed without an outage to end).
// The settle timers are armed by hand here: a send-only tunnel opens while the port listens and
// arms its settle; another connection is refused port_closed, and the test waits until that
// outage is open; only then does it fire the old tunnel's settle. The outage stays. A tunnel that
// opens after the refusal then fires its own settle, and that one ends it (the control: a fired
// settle does reach the tracker).
func TestForwardAnOlderTunnelSettlingAfterAFreshRefusalLeavesTheOutage(t *testing.T) {
	f := fwdNewFake(t)
	portClosed := "refuse:502:port_closed:Nothing listens on that port on the box"
	f.behave[3000] = "sink"
	f.queue[3000] = []string{"sink", portClosed, portClosed}
	a := fwdFreePort(t)
	var mu sync.Mutex
	var settles []func()
	fw, notes := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) {
		o.capRetry = 20 * time.Millisecond
		o.afterFunc = func(_ time.Duration, fn func()) *time.Timer {
			mu.Lock()
			settles = append(settles, fn)
			mu.Unlock()
			// Never fires by itself; the relay only Stops it.
			return time.AfterFunc(time.Hour, func() {})
		}
	})
	armed := func(n int) func() bool {
		return func() bool { mu.Lock(); defer mu.Unlock(); return len(settles) == n }
	}
	outageOpen := func() bool {
		fw.quiet.mu.Lock()
		defer fw.quiet.mu.Unlock()
		return fw.quiet.ports[a] != nil
	}
	fire := func(i int) { mu.Lock(); fn := settles[i]; mu.Unlock(); fn() }

	// 1. The old tunnel: open, its bytes sent, its settle armed. No outage yet.
	old, err := net.Dial("tcp", fwdHostPort("127.0.0.1", a))
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	old.Write([]byte("log line\n"))
	fwdUntil(t, armed(1))
	if outageOpen() {
		t.Fatal("an outage before any refusal")
	}
	// 2. A fresh connection is refused: the outage is open, and said.
	fresh, err := net.Dial("tcp", fwdHostPort("127.0.0.1", a))
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	fresh.Write([]byte("log line\n"))
	fwdUntil(t, func() bool { return outageOpen() && len(notes()) == 1 })
	// 3. Only now the old tunnel's settle: it is open, and it opened before the refusal.
	fire(0)
	if !outageOpen() {
		t.Fatal("the older tunnel's settle ended the outage it predates")
	}
	if got := notes(); len(got) != 1 || !strings.Contains(got[0], "nothing listens on port 3000") {
		t.Fatalf("notes %q", got)
	}
	// 4. The fresh connection gets through after its refusals; its tunnel's settle ends it.
	fwdUntil(t, armed(2))
	fire(1)
	got := notes()
	if outageOpen() || len(got) != 2 || !strings.Contains(got[1], "is back after") {
		t.Fatalf("a tunnel opened after the refusal didn't end the outage: open %v, notes %q", outageOpen(), got)
	}
}
