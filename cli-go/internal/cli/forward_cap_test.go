package cli

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

type fwdAsk struct {
	mu      sync.Mutex
	release func()
	reason  string
	waited  string
	done    chan struct{}
}

func (r *fwdAsk) result() (func(), string, string, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	select {
	case <-r.done:
		return r.release, r.reason, r.waited, true
	default:
		return nil, "", r.waited, false
	}
}

// fwdAskSlot acquires without waiting for the answer, as admission.test.ts's ask.
func fwdAskSlot(a *fwdAdmission, ctx context.Context, local int, deadline time.Time) *fwdAsk {
	r := &fwdAsk{done: make(chan struct{})}
	go func() {
		rel, why := a.acquire(ctx, local, deadline, func(w string) { r.mu.Lock(); r.waited = w; r.mu.Unlock() })
		r.mu.Lock()
		r.release, r.reason = rel, why
		r.mu.Unlock()
		close(r.done)
	}()
	return r
}

func fwdSettle() { time.Sleep(20 * time.Millisecond) }

func TestForwardAdmission(t *testing.T) {
	far := time.Now().Add(time.Minute)
	bg := context.Background()

	t.Run("a port past its share waits while another port gets in", func(t *testing.T) {
		a := fwdNewAdmission(fwdLimits{Total: 10, PerPort: 2}, 10)
		first := []*fwdAsk{fwdAskSlot(a, bg, 26257, far), fwdAskSlot(a, bg, 26257, far)}
		fwdSettle()
		third := fwdAskSlot(a, bg, 26257, far)
		app := fwdAskSlot(a, bg, 8090, far)
		fwdSettle()
		if _, _, waited, done := third.result(); done || waited != "port" {
			t.Fatalf("third: done %v waited %q", done, waited)
		}
		if rel, _, _, done := app.result(); !done || rel == nil {
			t.Fatal("the app's port waited")
		}
		rel, _, _, _ := first[0].result()
		rel()
		fwdSettle()
		if rel, _, _, done := third.result(); !done || rel == nil {
			t.Fatal("a freed slot didn't reach the waiter")
		}
		total, by := a.held()
		if total != 3 || !reflect.DeepEqual(by, []fwdHeldPort{{26257, 2}, {8090, 1}}) {
			t.Fatalf("held %d %v", total, by)
		}
	})

	t.Run("at the total, freed slots go to the ports in turn", func(t *testing.T) {
		a := fwdNewAdmission(fwdLimits{Total: 2}, 10)
		held := []*fwdAsk{fwdAskSlot(a, bg, 1, far), fwdAskSlot(a, bg, 1, far)}
		fwdSettle()
		var busy []*fwdAsk
		for i := 0; i < 3; i++ {
			busy = append(busy, fwdAskSlot(a, bg, 1, far))
			fwdSettle()
		}
		quiet := fwdAskSlot(a, bg, 2, far)
		fwdSettle()
		for _, r := range append(append([]*fwdAsk{}, busy...), quiet) {
			if _, _, w, _ := r.result(); w != "total" {
				t.Fatalf("waited %q", w)
			}
		}
		rel, _, _, _ := held[0].result()
		rel()
		fwdSettle()
		if _, _, _, done := busy[0].result(); !done {
			t.Fatal("the busy port's first waiter wasn't served")
		}
		rel, _, _, _ = held[1].result()
		rel()
		fwdSettle()
		if _, _, _, done := quiet.result(); !done {
			t.Fatal("the quiet port didn't get its turn")
		}
		if _, _, _, done := busy[1].result(); done {
			t.Fatal("the busy port went twice")
		}
	})

	t.Run("gives up at the deadline, on ctx, past queueMax, and forgets each", func(t *testing.T) {
		a := fwdNewAdmission(fwdLimits{PerPort: 1}, 2)
		h := fwdAskSlot(a, bg, 1, far)
		fwdSettle()
		ctx, cancel := context.WithCancel(bg)
		timed := fwdAskSlot(a, bg, 1, time.Now().Add(30*time.Millisecond))
		aborted := fwdAskSlot(a, ctx, 1, far)
		fwdSettle()
		full := fwdAskSlot(a, bg, 1, far)
		fwdSettle()
		if rel, why, waited, done := full.result(); !done || rel != nil || why != "full" || waited != "" {
			t.Fatalf("full: %v %q %q", done, why, waited)
		}
		cancel()
		fwdSettle()
		if _, why, _, done := aborted.result(); !done || why != "ended" {
			t.Fatalf("aborted: %v %q", done, why)
		}
		time.Sleep(40 * time.Millisecond)
		if _, why, _, done := timed.result(); !done || why != "timeout" {
			t.Fatalf("timed: %v %q", done, why)
		}
		rel, _, _, _ := h.result()
		rel()
		rel()
		next := fwdAskSlot(a, bg, 1, far)
		fwdSettle()
		if rel, _, waited, done := next.result(); !done || rel == nil || waited != "" {
			t.Fatal("a slot given back twice, or a waiter that left, still counts")
		}
		if total, _ := a.held(); total != 1 {
			t.Fatalf("held %d", total)
		}
	})

	t.Run("a wait out of a 429 counts against the same queueMax as the queue", func(t *testing.T) {
		a := fwdNewAdmission(fwdLimits{PerPort: 1}, 2)
		h := fwdAskSlot(a, bg, 1, far)
		fwdSettle()
		retrying := a.holdWait()
		if retrying == nil {
			t.Fatal("no place for the first wait")
		}
		queued := fwdAskSlot(a, bg, 1, far)
		fwdSettle()
		if _, _, w, _ := queued.result(); w != "port" {
			t.Fatalf("queued waited %q", w)
		}
		if a.holdWait() != nil {
			t.Fatal("a wait past queueMax")
		}
		full := fwdAskSlot(a, bg, 1, far)
		fwdSettle()
		if _, why, _, done := full.result(); !done || why != "full" {
			t.Fatalf("full: %v %q", done, why)
		}
		retrying()
		retrying()
		again := a.holdWait()
		if again == nil {
			t.Fatal("a place given back twice, or not at all")
		}
		again()
		rel, _, _, _ := h.result()
		rel()
	})

	t.Run("no limits admits everything", func(t *testing.T) {
		a := fwdNewAdmission(fwdLimits{}, 0)
		for i := 0; i < 50; i++ {
			if rel, _ := a.acquire(bg, 1, far, nil); rel == nil {
				t.Fatal("refused with no limits")
			}
		}
	})
}

func TestForwardCapNotices(t *testing.T) {
	crdb := fwdListening{Port: 26257, Local: 26257, Name: "crdb"}
	floci := fwdListening{Port: 6379, Local: 6379, Name: "floci"}
	app := fwdListening{Port: 8090, Local: 8090, Name: "app"}
	other := fwdListening{Port: 3000, Local: 3000, Name: "webapp"}
	setup := func(held map[int]int, perPort int, every time.Duration) (*fwdCapNotices, *[]string, *time.Time, *sync.Mutex) {
		a := fwdNewAdmission(fwdLimits{}, 0)
		for l, n := range held {
			for i := 0; i < n; i++ {
				a.acquire(context.Background(), l, time.Now().Add(time.Minute), nil)
			}
		}
		var mu sync.Mutex
		lines := &[]string{}
		now := time.Unix(0, 0)
		n := &fwdCapNotices{box: "webapp", admission: a, perPort: perPort, listening: func() []fwdListening { return []fwdListening{crdb, floci, app, other} },
			wait: 30 * time.Second, queueMax: 256, every: every, notify: func(l string) { mu.Lock(); *lines = append(*lines, l); mu.Unlock() },
			now: func() time.Time { return now }, windows: map[int]*fwdCapWindow{}}
		return n, lines, &now, &mu
	}

	t.Run("the lines, word for word as capNotice.test.ts", func(t *testing.T) {
		n, lines, _, _ := setup(map[int]int{26257: 32, 6379: 32, 8090: 3, 3000: 1}, 32, 30*time.Second)
		n.event(crdb, fwdCapEvent{kind: "wait", why: "port"})
		n.event(app, fwdCapEvent{kind: "wait", why: "total"})
		n.event(floci, fwdCapEvent{kind: "retry", code: "too_many_tunnels", what: "the orchestrator refused another connection to webapp: At most 128 forwarded connections to one box"})
		n.event(other, fwdCapEvent{kind: "closed", why: "timeout"})
		holds := "this forward holds 68 connections to webapp: 32 on localhost:6379 (floci), 32 on localhost:26257 (crdb), 3 on localhost:8090 (app), …"
		want := []string{
			"crdb (localhost:26257): 32 connections are open on this port, the most the orchestrator gives one port; new ones wait up to 30 s for a free slot. " +
				"A program on this machine keeps connecting to localhost:26257: `lsof -nP -iTCP:26257 -sTCP:ESTABLISHED` names it",
			"app (localhost:8090): " + holds + ", the most the orchestrator allows; new ones wait up to 30 s for a free slot",
			"floci (localhost:6379): too_many_tunnels: the orchestrator refused another connection to webapp: At most 128 forwarded connections to one box; it waits up to 30 s for a free slot (" + holds + ")",
			"webapp (localhost:3000): a connection waited 30 s for a free slot and was closed (" + holds + ")",
		}
		if !reflect.DeepEqual(*lines, want) {
			t.Fatalf("got\n%q\nwant\n%q", *lines, want)
		}
		n.stop()
	})

	t.Run("one line per port per window, then one summary, however often connections get through", func(t *testing.T) {
		n, lines, now, mu := setup(map[int]int{26257: 2}, 2, 100*time.Millisecond)
		n.event(crdb, fwdCapEvent{kind: "wait", why: "port"})
		for i := 0; i < 5; i++ {
			n.event(crdb, fwdCapEvent{kind: "wait", why: "port"})
		}
		n.event(crdb, fwdCapEvent{kind: "retry", code: "too_many_tunnels", what: "x"})
		n.event(crdb, fwdCapEvent{kind: "closed", why: "timeout"})
		n.event(crdb, fwdCapEvent{kind: "closed", why: "full"})
		mu.Lock()
		if len(*lines) != 1 {
			t.Fatalf("%d lines", len(*lines))
		}
		mu.Unlock()
		time.Sleep(200 * time.Millisecond)
		mu.Lock()
		got := append([]string{}, (*lines)[1:]...)
		mu.Unlock()
		want := []string{"crdb (localhost:26257): in the last 0 s, 5 connections waited for a free slot, the orchestrator refused 1 dial (retried), 2 closed without a slot " +
			"(this forward holds 2 connections to webapp: 2 on localhost:26257 (crdb))"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got %q", got)
		}
		*now = now.Add(time.Second)
		n.event(crdb, fwdCapEvent{kind: "closed", why: "full"})
		mu.Lock()
		last := (*lines)[len(*lines)-1]
		mu.Unlock()
		if last != "crdb (localhost:26257): 256 connections are already waiting for a slot, so a new one was closed (this forward holds 2 connections to webapp: 2 on localhost:26257 (crdb))" {
			t.Fatalf("got %q", last)
		}
		n.stop()
	})
}

func TestForwardCapNoticesOverdueSummary(t *testing.T) {
	crdb := fwdListening{Port: 26257, Local: 26257, Name: "crdb"}
	a := fwdNewAdmission(fwdLimits{}, 0)
	for i := 0; i < 2; i++ {
		a.acquire(context.Background(), 26257, time.Now().Add(time.Minute), nil)
	}
	var mu sync.Mutex
	var lines []string
	now := time.Unix(0, 0)
	n := &fwdCapNotices{box: "webapp", admission: a, perPort: 2, listening: func() []fwdListening { return []fwdListening{crdb} },
		wait: 30 * time.Second, queueMax: 256, every: time.Hour, notify: func(l string) { mu.Lock(); lines = append(lines, l); mu.Unlock() },
		now: func() time.Time { return now }, windows: map[int]*fwdCapWindow{}}
	n.event(crdb, fwdCapEvent{kind: "wait", why: "port"})
	for i := 0; i < 5; i++ {
		n.event(crdb, fwdCapEvent{kind: "wait", why: "port"})
	}
	// The clock passes the window, its timer (an hour off) not run, and an event comes first.
	now = now.Add(time.Hour + time.Millisecond)
	n.event(crdb, fwdCapEvent{kind: "retry", code: "too_many_tunnels", what: "x"})
	mu.Lock()
	got := append([]string{}, lines[1:]...)
	mu.Unlock()
	want := []string{"crdb (localhost:26257): in the last 3600 s, 5 connections waited for a free slot (this forward holds 2 connections to webapp: 2 on localhost:26257 (crdb))"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %q", got)
	}
	n.mu.Lock()
	w := n.windows[26257]
	n.mu.Unlock()
	if w == nil || w.retried != 1 {
		t.Fatalf("the event that beat the summary isn't counted in the new window: %+v", w)
	}
	n.stop()
}

func TestForwardCapNumber(t *testing.T) {
	for _, tc := range []struct {
		in   any
		want int
	}{{float64(128), 128}, {float64(32), 32}, {float64(0), 0}, {float64(-1), 0}, {1.5, 0}, {"32", 0}, {nil, 0}} {
		if got := fwdCapNumber(tc.in); got != tc.want {
			t.Errorf("fwdCapNumber(%v) = %d, want %d", tc.in, got, tc.want)
		}
	}
}

// The forwarder end to end against the fake: what forward.test.ts's "the orchestrator's caps" checks.
func TestForwardCapWaits(t *testing.T) {
	boxCap := "refuse:429:too_many_tunnels:At most 128 forwarded connections to one box"
	many := func(n int) []string {
		q := make([]string, n)
		for i := range q {
			q[i] = boxCap
		}
		return q
	}

	t.Run("a connection past its port's share waits for a slot and is never dialed into a refusal", func(t *testing.T) {
		f := fwdNewFake(t)
		a := fwdFreePort(t)
		fw, notes := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) { o.limits = fwdLimits{Total: 128, PerPort: 1} })
		first, err := net.Dial("tcp", fwdHostPort("127.0.0.1", a))
		if err != nil {
			t.Fatal(err)
		}
		first.Write([]byte("a"))
		buf := make([]byte, 1)
		if _, err := io.ReadFull(first, buf); err != nil {
			t.Fatal(err)
		}
		waiting := make(chan []byte)
		go func() { waiting <- fwdEchoOpen(t, a, []byte("b")) }()
		fwdUntil(t, func() bool { return len(notes()) == 1 })
		time.Sleep(100 * time.Millisecond)
		f.mu.Lock()
		dials := len(f.dials)
		f.mu.Unlock()
		if dials != 1 {
			t.Fatalf("%d dials while one waited", dials)
		}
		first.(*net.TCPConn).CloseWrite()
		io.ReadAll(first)
		first.Close()
		if got := <-waiting; string(got) != "b" {
			t.Fatalf("the waiting connection's echo: %q", got)
		}
		want := fmt.Sprintf("devbox:3000 (localhost:%d): 1 connection is open on this port, the most the orchestrator gives one port; new ones wait up to 30 s for a free slot. A program on this machine keeps connecting to localhost:%d: `lsof -nP -iTCP:%d -sTCP:ESTABLISHED` names it", a, a, a)
		if got := notes(); len(got) != 1 || got[0] != want {
			t.Fatalf("notes %q", got)
		}
		fwdUntil(t, func() bool { fw.mu.Lock(); defer fw.mu.Unlock(); return fw.totals.Connections == 2 })
		if fw.totals.Failed != 0 {
			t.Fatalf("failed %d", fw.totals.Failed)
		}
	})

	t.Run("after a 429, a slow handshake is cut at the deadline, and no dial follows the last pause", func(t *testing.T) {
		f := fwdNewFake(t)
		f.queue[3000] = []string{boxCap, "hold:2000"}
		a := fwdFreePort(t)
		fw, _ := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) {
			o.capRetry, o.capWait = 50*time.Millisecond, 400*time.Millisecond
		})
		started := time.Now()
		if got := fwdEchoOpen(t, a, []byte("x")); len(got) != 0 {
			t.Fatalf("echoed %q", got)
		}
		if d := time.Since(started); d > 1500*time.Millisecond {
			t.Fatalf("the held handshake kept it %v", d)
		}
		f.mu.Lock()
		f.queue[3000] = many(50)
		f.mu.Unlock()
		fwdEchoOpen(t, a, []byte("x"))
		f.mu.Lock()
		dials := len(f.dials)
		f.mu.Unlock()
		time.Sleep(200 * time.Millisecond)
		f.mu.Lock()
		after := len(f.dials)
		f.mu.Unlock()
		if after != dials {
			t.Fatalf("%d dials after the connection closed", after-dials)
		}
		fw.mu.Lock()
		defer fw.mu.Unlock()
		if fw.totals.Failed != 2 {
			t.Fatalf("failed %d", fw.totals.Failed)
		}
	})

	t.Run("a client that hangs up while it waits gives its place back, and one that stays gets its bytes through", func(t *testing.T) {
		f := fwdNewFake(t)
		a := fwdFreePort(t)
		fw, notes := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) {
			o.limits, o.capQueueMax = fwdLimits{PerPort: 1}, 1
		})
		first, err := net.Dial("tcp", fwdHostPort("127.0.0.1", a))
		if err != nil {
			t.Fatal(err)
		}
		first.Write([]byte("a"))
		buf := make([]byte, 1)
		if _, err := io.ReadFull(first, buf); err != nil {
			t.Fatal(err)
		}
		// A client that gives up: connects, writes, waits, closes with a FIN.
		gone, err := net.Dial("tcp", fwdHostPort("127.0.0.1", a))
		if err != nil {
			t.Fatal(err)
		}
		gone.Write([]byte("x"))
		fwdUntil(t, func() bool { return len(notes()) == 1 })
		gone.(*net.TCPConn).CloseWrite()
		io.ReadAll(gone)
		gone.Close()
		// Its place is free: the next one waits instead of being closed past capQueueMax.
		stays, err := net.Dial("tcp", fwdHostPort("127.0.0.1", a))
		if err != nil {
			t.Fatal(err)
		}
		defer stays.Close()
		stays.Write([]byte("b1"))
		time.Sleep(100 * time.Millisecond)
		stays.Write([]byte("b2"))
		time.Sleep(100 * time.Millisecond)
		fw.mu.Lock()
		failed := fw.totals.Failed
		fw.mu.Unlock()
		if failed != 0 {
			t.Fatalf("failed %d", failed)
		}
		first.(*net.TCPConn).CloseWrite()
		io.ReadAll(first)
		first.Close()
		got := make([]byte, 4)
		stays.SetReadDeadline(time.Now().Add(5 * time.Second))
		if _, err := io.ReadFull(stays, got); err != nil || string(got) != "b1b2" {
			t.Fatalf("the waiting connection's echo: %q %v", got, err)
		}
		f.mu.Lock()
		dials := len(f.dials)
		f.mu.Unlock()
		if dials != 2 {
			t.Fatalf("%d dials", dials)
		}
	})

	t.Run("a client that hangs up during a wait out of a 429 ends it, with no dial after", func(t *testing.T) {
		f := fwdNewFake(t)
		f.queue[3000] = many(200)
		a := fwdFreePort(t)
		fw, notes := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) { o.capRetry = 400 * time.Millisecond })
		c, err := net.Dial("tcp", fwdHostPort("127.0.0.1", a))
		if err != nil {
			t.Fatal(err)
		}
		fwdUntil(t, func() bool { return len(notes()) == 1 })
		started := time.Now()
		c.(*net.TCPConn).CloseWrite()
		io.ReadAll(c)
		c.Close()
		if d := time.Since(started); d > 300*time.Millisecond {
			t.Fatalf("it took %v to end", d)
		}
		f.mu.Lock()
		dials := len(f.dials)
		f.mu.Unlock()
		time.Sleep(600 * time.Millisecond)
		f.mu.Lock()
		after := len(f.dials)
		f.mu.Unlock()
		if after != dials {
			t.Fatalf("%d dials after the hang-up", after-dials)
		}
		fw.mu.Lock()
		defer fw.mu.Unlock()
		if fw.totals.Failed != 0 {
			t.Fatalf("failed %d", fw.totals.Failed)
		}
	})

	t.Run("a port_closed refusal is waited out like a 429, and the connection gets through when the port opens", func(t *testing.T) {
		f := fwdNewFake(t)
		portClosed := "refuse:502:port_closed:Nothing listens on that port on the box"
		f.queue[3000] = []string{portClosed, portClosed}
		a := fwdFreePort(t)
		fw, notes := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) { o.capRetry = 20 * time.Millisecond })
		if got := fwdEchoOpen(t, a, []byte("x")); string(got) != "x" {
			t.Fatalf("echoed %q", got)
		}
		f.mu.Lock()
		dials := len(f.dials)
		f.mu.Unlock()
		if dials != 3 {
			t.Fatalf("%d dials", dials)
		}
		// Said as the box's port, once quiet and once back: not as the orchestrator's caps.
		want := []string{
			fmt.Sprintf("devbox:3000 (localhost:%d): nothing listens on port 3000 on devbox right now, as while a dev server rebuilds or restarts; connections wait up to 30 s each, and a line says when it's back", a),
			fmt.Sprintf("devbox:3000 (localhost:%d) is back after 0 s (port 3000 on devbox was closed, as while a dev server rebuilds)", a),
		}
		if got := notes(); strings.Join(got, "\n") != strings.Join(want, "\n") {
			t.Fatalf("notes %q", got)
		}
		fw.mu.Lock()
		defer fw.mu.Unlock()
		if fw.totals.Failed != 0 {
			t.Fatalf("failed %d", fw.totals.Failed)
		}
	})

	t.Run("a connection the orchestrator keeps refusing with box_parked is closed at the deadline, its dials bounded by the pauses", func(t *testing.T) {
		f := fwdNewFake(t)
		boxParked := "refuse:409:box_parked:The box is parked; start it first"
		q := make([]string, 50)
		for i := range q {
			q[i] = boxParked
		}
		f.queue[3000] = q
		a := fwdFreePort(t)
		fw, _ := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) {
			o.capRetry, o.capWait = 20*time.Millisecond, 200*time.Millisecond
		})
		if got := fwdEchoOpen(t, a, []byte("x")); len(got) != 0 {
			t.Fatalf("echoed %q", got)
		}
		f.mu.Lock()
		dials := len(f.dials)
		f.mu.Unlock()
		if dials <= 2 || dials >= 12 {
			t.Fatalf("%d dials", dials)
		}
		fw.mu.Lock()
		defer fw.mu.Unlock()
		if fw.totals.Failed != 1 {
			t.Fatalf("failed %d", fw.totals.Failed)
		}
	})

	t.Run("every byte of a large request comes through several waits out of a 429", func(t *testing.T) {
		f := fwdNewFake(t)
		f.queue[3000] = many(3)
		a := fwdFreePort(t)
		fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) { o.capRetry = 30 * time.Millisecond })
		sent := make([]byte, 200*1024)
		for i := range sent {
			sent[i] = byte(i % 251)
		}
		if got := fwdEchoOpen(t, a, sent); !bytes.Equal(got, sent) {
			t.Fatalf("echoed %d bytes, not the %d sent intact", len(got), len(sent))
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		if len(f.dials) != 4 {
			t.Fatalf("%d dials", len(f.dials))
		}
	})

	t.Run("waits out of a 429 count against capQueueMax with no limits from the probe", func(t *testing.T) {
		f := fwdNewFake(t)
		f.queue[3000] = many(200)
		a := fwdFreePort(t)
		fw, notes := fwdStartIn(t, f, []string{fmt.Sprintf("3000:%d", a)}, func(o *fwdOptions) {
			o.capRetry, o.capQueueMax = 50*time.Millisecond, 1
		})
		first, err := net.Dial("tcp", fwdHostPort("127.0.0.1", a))
		if err != nil {
			t.Fatal(err)
		}
		defer first.Close()
		fwdUntil(t, func() bool { return len(notes()) == 1 })
		fwdEchoOpen(t, a, []byte("x"))
		fwdUntil(t, func() bool { fw.mu.Lock(); defer fw.mu.Unlock(); return fw.totals.Failed == 1 })
	})
}

// fwdTCPPair: an accepted connection and its client, as the forward's listener gets them.
func fwdTCPPair(t *testing.T) (*net.TCPConn, *net.TCPConn) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	client, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	server, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { client.Close(); server.Close() })
	return server.(*net.TCPConn), client.(*net.TCPConn)
}

func TestForwardHangupWatch(t *testing.T) {
	t.Run("reads at most its budget, and nothing with none left", func(t *testing.T) {
		server, client := fwdTCPPair(t)
		go client.Write(bytes.Repeat([]byte{7}, 200*1024))
		w := fwdWatchHangup(server, 10_000, func() {})
		time.Sleep(200 * time.Millisecond)
		got, left := w.stop()
		if len(got) != 10_000 || left {
			t.Fatalf("read %d (left %v), want 10000", len(got), left)
		}
		none := fwdWatchHangup(server, 0, func() {})
		time.Sleep(50 * time.Millisecond)
		if got, _ := none.stop(); len(got) != 0 {
			t.Fatalf("read %d with no budget", len(got))
		}
		// The rest is still there for the pipe, after the read deadline is cleared.
		rest := make([]byte, 1024)
		server.SetReadDeadline(time.Now().Add(2 * time.Second))
		if n, err := server.Read(rest); n == 0 || err != nil {
			t.Fatalf("read after stop: %d %v", n, err)
		}
	})

	t.Run("says the client left", func(t *testing.T) {
		server, client := fwdTCPPair(t)
		gone := make(chan struct{})
		w := fwdWatchHangup(server, fwdWaitReadMax, func() { close(gone) })
		client.Write([]byte("bye"))
		client.CloseWrite()
		select {
		case <-gone:
		case <-time.After(2 * time.Second):
			t.Fatal("no hang-up heard")
		}
		if got, left := w.stop(); !left || string(got) != "bye" {
			t.Fatalf("got %q left %v", got, left)
		}
	})
}

func TestForwardHungUp(t *testing.T) {
	deadline := &net.OpError{Op: "read", Err: os.ErrDeadlineExceeded}
	for _, tc := range []struct {
		name     string
		err      error
		stopping bool
		want     bool
	}{
		{"EOF", io.EOF, false, true},
		{"EOF as stop sets its deadline", io.EOF, true, true},
		{"a reset as stop sets its deadline", syscall.ECONNRESET, true, true},
		{"stop's own deadline", deadline, true, false},
	} {
		if got := fwdHungUp(tc.err, tc.stopping); got != tc.want {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
}
