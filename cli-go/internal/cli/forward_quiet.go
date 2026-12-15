package cli

import (
	"fmt"
	"sort"
	"sync"
	"time"
)

// A port on the box that stops answering for a while, and what the forward says about it
// (2026-11-23). A dev server that hot-reloads (rspack behind a dev stack's forward) closes its port for
// a few seconds at every rebuild, and resets the connections it held. Each rebuild used to print
// four lines, about every 30 s while it lasted: the port_closed line, a cap summary counting the
// same refusals as "the orchestrator refused N dials", a reset, and "work again". The refusals
// are the relay's 502 port_closed, the box's answer, not the orchestrator's. Now a port has two
// states, and only the change between them is said: one line when it goes quiet, one when it is
// back. What happens in between (more refusals, resets, connections that gave up waiting) is
// counted, not printed, unless the cause turns material (the box was stopped).
//
// Warm-up: a command that just started a dev stack (or attached to one when it had to
// start it) holds the quiet lines of every port that hasn't answered yet, since a cold build
// takes minutes. A port that answers leaves the warm-up, and later flaps are said as usual. One
// still quiet fwdWarmGrace after the stack is ready is said then.

// fwdQuietSettle: how long a tunnel that has sent bytes but had none back stays open before a
// quiet port counts as back (a send-only stream).
const fwdQuietSettle = 2 * time.Second

// fwdWarmGrace: how long after a just-started stack is ready its ports may stay closed unsaid.
const fwdWarmGrace = 3 * time.Minute

// The causes, least material first: a reset may be a rebuild starting, a port_closed is one
// under way, and a parked box is no rebuild at all.
const (
	fwdQuietReset  = "reset"
	fwdQuietClosed = "port_closed"
	fwdQuietParked = "box_parked"
)

var fwdQuietRank = map[string]int{fwdQuietReset: 1, fwdQuietClosed: 2, fwdQuietParked: 3}

// fwdQuietCodes: the refusals that make a port quiet rather than go to the cap notices.
var fwdQuietCodes = map[string]bool{fwdQuietClosed: true, fwdQuietParked: true}

type fwdQuietPort struct {
	since time.Time
	// last: the latest refusal or reset, the evidence it is still quiet.
	last  time.Time
	cause string
	// said: its quiet line was printed (a held one wasn't), so coming back is said too.
	said bool
	// gaveUp: connections closed after waiting out their deadline while it was quiet.
	gaveUp int
}

type fwdQuiet struct {
	box    string
	wait   time.Duration
	grace  time.Duration
	notify func(string)
	now    func() time.Time

	// mu is held while a line is printed too, so the lines of one port come in the order of
	// their events: a recovery racing the warm-up's end can't print "is back" before "still quiet".
	mu    sync.Mutex
	ports map[int]*fwdQuietPort
	label map[int]fwdListening
	// warm: in the warm-up; warmed: the ports that answered since, out of it.
	warm      bool
	warmed    map[int]bool
	warmTimer *time.Timer
	// gone: local ports closePort unbound; a relay still ending on one says nothing, and a bind
	// on it again starts fresh (bound).
	gone    map[int]bool
	stopped bool
}

func fwdNewQuiet(box string, wait, grace time.Duration, warm bool, notify func(string), now func() time.Time) *fwdQuiet {
	if grace == 0 {
		grace = fwdWarmGrace
	}
	return &fwdQuiet{box: box, wait: wait, grace: grace, notify: notify, now: now, warm: warm,
		ports: map[int]*fwdQuietPort{}, label: map[int]fwdListening{}, warmed: map[int]bool{}, gone: map[int]bool{}}
}

func (q *fwdQuiet) holding(local int) bool { return q.warm && !q.warmed[local] }

// enterLine: the one line for a port that went quiet.
func (q *fwdQuiet) enterLine(p fwdListening, cause string) string {
	return fwdCapLabel(p) + ": " + q.enterWhy(p, cause)
}

func (q *fwdQuiet) enterWhy(p fwdListening, cause string) string {
	s := fwdSeconds(q.wait)
	switch cause {
	case fwdQuietParked:
		return fmt.Sprintf("%s; connections wait up to %d s each, and a line says when it's back", fwdDescribeRefusal(fwdQuietParked, q.box, "", p.Port, ""), s)
	case fwdQuietReset:
		return fmt.Sprintf("%s reset a connection to port %d, as a dev server does when it rebuilds or restarts; new connections dial again, and a line says when it's back", q.box, p.Port)
	}
	return fmt.Sprintf("nothing listens on port %d on %s right now, as while a dev server rebuilds or restarts; connections wait up to %d s each, and a line says when it's back", p.Port, q.box, s)
}

// forget: local is no longer forwarded (closePort): its state goes, and with it any line the
// warm-up's end would print for it.
func (q *fwdQuiet) forget(local int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	delete(q.ports, local)
	delete(q.label, local)
	delete(q.warmed, local)
	q.gone[local] = true
}

// bound: local is forwarded (again), from no state.
func (q *fwdQuiet) bound(local int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	delete(q.gone, local)
}

// down: a connection on p found the box's port quiet, for cause.
func (q *fwdQuiet) down(p fwdListening, cause string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.stopped || q.gone[p.Local] {
		return
	}
	q.label[p.Local] = p
	now := q.now()
	st := q.ports[p.Local]
	if st == nil {
		st = &fwdQuietPort{since: now, last: now, cause: cause}
		q.ports[p.Local] = st
		if q.holding(p.Local) {
			return
		}
		st.said = true
		q.notify(q.enterLine(p, cause))
		return
	}
	st.last = now
	if fwdQuietRank[cause] <= fwdQuietRank[st.cause] {
		return
	}
	st.cause = cause
	// A reset that turns into a closed port is the same rebuild; a parked box is news.
	if cause == fwdQuietParked && st.said {
		q.notify(q.enterLine(p, cause))
	}
}

// gaveUp: a connection on p, waiting out a quiet refusal, was closed at its deadline. True when
// the port is quiet (counted here, not said); false leaves it to the cap notices. The relay calls
// it only for a wait on a quiet code: a 429 outlasting its deadline is the caps'.
func (q *fwdQuiet) gaveUp(local int) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	st := q.ports[local]
	if st == nil || q.gone[local] {
		return false
	}
	st.gaveUp++
	return true
}

// up: a connection on p got through. A port whose quiet line was said says it's back.
func (q *fwdQuiet) up(p fwdListening) { q.upSince(p, time.Time{}) }

// upSince is up for a tunnel that opened at opened (zero: no check). One that opened before the
// port's latest refusal or reset proves nothing about it now: a tunnel still draining from before
// the port closed (Devin on #2222) leaves the newer outage alone. The tunnels that end an outage
// are those that opened after its last refusal.
func (q *fwdQuiet) upSince(p fwdListening, opened time.Time) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.stopped || q.gone[p.Local] {
		return
	}
	st := q.ports[p.Local]
	if st != nil && !opened.IsZero() && opened.Before(st.last) {
		return
	}
	q.warmed[p.Local] = true
	delete(q.ports, p.Local)
	if st == nil || !st.said {
		return
	}
	q.notify(q.backLine(p, st))
}

func (q *fwdQuiet) backLine(p fwdListening, st *fwdQuietPort) string {
	after := fwdSeconds(q.now().Sub(st.since))
	var why string
	switch st.cause {
	case fwdQuietParked:
		why = fmt.Sprintf("%s was stopped or hibernated", q.box)
	case fwdQuietReset:
		why = fmt.Sprintf("%s had reset a connection", q.box)
	default:
		why = fmt.Sprintf("port %d on %s was closed, as while a dev server rebuilds", p.Port, q.box)
	}
	line := fmt.Sprintf("%s is back after %d s (%s)", fwdCapLabel(p), after, why)
	if st.gaveUp > 0 {
		line += fmt.Sprintf("; %s gave up waiting meanwhile", fwdPlural(st.gaveUp, "connection"))
	}
	return line
}

// ready: the just-started stack is up; its ports still quiet fwdWarmGrace from now are said then.
func (q *fwdQuiet) ready() {
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.warm || q.stopped || q.warmTimer != nil {
		return
	}
	q.warmTimer = time.AfterFunc(q.grace, q.endWarm)
}

// endWarm ends the warm-up. A port still held is said only on fresh evidence: a refusal or reset
// within the last connection wait (a waiting connection retries every 2 s at most). An older one
// proves nothing now (the startup probe gave up, and the port may have opened since with nobody
// connecting), so that port's state is dropped unsaid, and its next refusal starts it afresh.
func (q *fwdQuiet) endWarm() {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.stopped || !q.warm {
		return
	}
	q.warm = false
	var locals []int
	for local, st := range q.ports {
		if !st.said {
			locals = append(locals, local)
		}
	}
	sort.Ints(locals)
	now := q.now()
	for _, local := range locals {
		st, p := q.ports[local], q.label[local]
		if now.Sub(st.last) > q.wait {
			delete(q.ports, local)
			continue
		}
		st.said = true
		q.notify(fmt.Sprintf("%s: still quiet %d s after the stack came up: %s", fwdCapLabel(p), fwdSeconds(q.grace), q.enterWhy(p, st.cause)))
	}
}

func (q *fwdQuiet) stop() {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.stopped = true
	if q.warmTimer != nil {
		q.warmTimer.Stop()
	}
}
