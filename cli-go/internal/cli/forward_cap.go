package cli

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// The orchestrator's caps on one user's forwards to one box, applied on this machine before a
// connection dials (forward/admission.ts and capNotice.ts, word for word): at most perPort connections relayed on one local port, and total on all of them
// together. A connection past either waits, unread, for a slot rather than dial into a 429 and be
// reset: a database or Redis client takes that reset as transient and reconnects at once, so each
// refusal brought another and the cap stayed full (2026-11-10 and 11-17). A slot that frees goes
// to the ports' queues in turn, so a busy port can't keep a quiet one waiting.

const (
	// fwdCapWait: how long a connection waits for a slot, here or after a 429 too_many_tunnels,
	// from its accept, before it is closed.
	fwdCapWait = 30 * time.Second
	// fwdCapRetry: the first pause after a 429 too_many_tunnels, doubling to fwdCapRetryMax.
	fwdCapRetry    = 250 * time.Millisecond
	fwdCapRetryMax = 2 * time.Second
	// fwdCapQueueMax: connections waiting at once, all ports together; one more is closed at once.
	fwdCapQueueMax = 256
	// fwdCapNotice: at most one cap notice per local port in this long, the rest summed up.
	fwdCapNotice = 30 * time.Second
)

// fwdLimits: the probe's maxConnections and maxConnectionsPerPort; 0 where it didn't say.
type fwdLimits struct {
	Total   int
	PerPort int
}

// fwdCapNumber: a cap the probe named, a whole number of 1 or more, else 0 (none), as probe.ts's cap.
func fwdCapNumber(v any) int {
	f, ok := v.(float64)
	if !ok || f < 1 || f != math.Trunc(f) || f > math.MaxInt32 {
		return 0
	}
	return int(f)
}

type fwdWaiter struct {
	local   int
	granted chan func()
}

type fwdAdmission struct {
	limits   fwdLimits
	queueMax int
	mu       sync.Mutex
	open     map[int]int
	total    int
	// queues: each port's waiters, oldest first; order: the ports with waiters, in the order their
	// queue began (a Map's key order in admission.ts).
	queues     map[int][]*fwdWaiter
	order      []int
	waiting    int
	lastServed int
	served     bool
}

type fwdHeldPort struct{ local, n int }

func fwdNewAdmission(limits fwdLimits, queueMax int) *fwdAdmission {
	return &fwdAdmission{limits: limits, queueMax: queueMax, open: map[int]int{}, queues: map[int][]*fwdWaiter{}}
}

// blockedBy: "port", "total" or "" (it may go). Under a.mu.
func (a *fwdAdmission) blockedBy(local int) string {
	if a.limits.PerPort > 0 && a.open[local] >= a.limits.PerPort {
		return "port"
	}
	if a.limits.Total > 0 && a.total >= a.limits.Total {
		return "total"
	}
	return ""
}

// take counts a slot on local and returns its release, which gives it back once. Under a.mu.
func (a *fwdAdmission) take(local int) func() {
	a.open[local]++
	a.total++
	var once sync.Once
	return func() {
		once.Do(func() {
			a.mu.Lock()
			a.total--
			if a.open[local]--; a.open[local] <= 0 {
				delete(a.open, local)
			}
			a.pump()
			a.mu.Unlock()
		})
	}
}

func (a *fwdAdmission) dropPort(local int) {
	delete(a.queues, local)
	for i, l := range a.order {
		if l == local {
			a.order = append(a.order[:i], a.order[i+1:]...)
			return
		}
	}
}

// pump hands freed slots to the queues in turn, starting after the port served last. Under a.mu.
func (a *fwdAdmission) pump() {
	for len(a.order) > 0 {
		start := 0
		if a.served {
			for i, l := range a.order {
				if l == a.lastServed {
					start = (i + 1) % len(a.order)
				}
			}
		}
		servedOne := false
		for i := 0; i < len(a.order); i++ {
			local := a.order[(start+i)%len(a.order)]
			if a.blockedBy(local) != "" {
				continue
			}
			q := a.queues[local]
			w := q[0]
			if len(q) == 1 {
				a.dropPort(local)
			} else {
				a.queues[local] = q[1:]
			}
			a.waiting--
			a.lastServed, a.served = local, true
			w.granted <- a.take(local)
			servedOne = true
			break
		}
		if !servedOne {
			return
		}
	}
}

// acquire: a slot for a connection on local, at once or once one frees, until deadline. It returns
// the slot's release, or nil and why it gave up: "full", "timeout" or "ended" (ctx is done).
// onWait runs once, if it has to wait, with the limit it waits on.
func (a *fwdAdmission) acquire(ctx context.Context, local int, deadline time.Time, onWait func(why string)) (func(), string) {
	if ctx.Err() != nil {
		return nil, "ended"
	}
	a.mu.Lock()
	// Behind this port's own waiters, whatever the counts say: first come, first served. (A port's
	// share holding it back says so itself; what is left is the total, as a freed slot is handed
	// on under the same lock.)
	why := a.blockedBy(local)
	if why == "" && len(a.queues[local]) > 0 {
		why = "total"
	}
	if why == "" {
		release := a.take(local)
		a.mu.Unlock()
		return release, ""
	}
	if a.waiting >= a.queueMax {
		a.mu.Unlock()
		return nil, "full"
	}
	w := &fwdWaiter{local: local, granted: make(chan func(), 1)}
	if len(a.queues[local]) == 0 {
		a.order = append(a.order, local)
	}
	a.queues[local] = append(a.queues[local], w)
	a.waiting++
	a.mu.Unlock()
	if onWait != nil {
		onWait(why)
	}
	timer := time.NewTimer(time.Until(deadline))
	defer timer.Stop()
	leave := func(reason string) (func(), string) {
		a.mu.Lock()
		q := a.queues[local]
		for i, x := range q {
			if x == w {
				if len(q) == 1 {
					a.dropPort(local)
				} else {
					a.queues[local] = append(q[:i:i], q[i+1:]...)
				}
				a.waiting--
				a.mu.Unlock()
				return nil, reason
			}
		}
		a.mu.Unlock()
		// Granted as it gave up: the slot is its own, so give it back.
		(<-w.granted)()
		return nil, reason
	}
	select {
	case release := <-w.granted:
		return release, ""
	case <-timer.C:
		return leave("timeout")
	case <-ctx.Done():
		return leave("ended")
	}
}

// fwdWaitReadMax: what a waiting connection reads at most before it stops reading (and so stops
// hearing a hang-up); forwarder.ts's WAIT_READ_MAX.
const fwdWaitReadMax = 64 * 1024

// fwdHangupWatch reads a waiting connection, so its client's hang-up is heard (forwarder.ts's
// watchHangup): a client that gave up would otherwise hold its place among the waiting until
// fwdCapWait. EOF (a FIN, so a client that half-closes while it waits is taken as gone too) or an
// error calls gone; stop ends the reading with a read deadline and hands back what was read and
// whether the client left, since its slot may have come as it did. It reads at most budget bytes
// (what is left of the connection's fwdWaitReadMax); past that it doesn't read, so a hang-up is
// heard only at the deadline, as in Node.
type fwdHangupWatch struct {
	tcp      *net.TCPConn
	mu       sync.Mutex
	buf      []byte
	left     bool
	stopping atomic.Bool
	done     chan struct{}
}

func fwdWatchHangup(tcp *net.TCPConn, budget int, gone func()) *fwdHangupWatch {
	w := &fwdHangupWatch{tcp: tcp, done: make(chan struct{})}
	go func() {
		defer close(w.done)
		tmp := make([]byte, 16*1024)
		for {
			w.mu.Lock()
			left := budget - len(w.buf)
			w.mu.Unlock()
			if left <= 0 {
				return
			}
			n, err := tcp.Read(tmp[:min(len(tmp), left)])
			if n > 0 {
				w.mu.Lock()
				w.buf = append(w.buf, tmp[:n]...)
				w.mu.Unlock()
			}
			if err != nil {
				stopping := w.stopping.Load()
				if !fwdHungUp(err, stopping) {
					return
				}
				w.mu.Lock()
				w.left = true
				w.mu.Unlock()
				if !stopping {
					gone()
				}
				return
			}
		}
	}()
	return w
}

// fwdHungUp: whether a waiting connection's read error means its client left. stop's own read
// deadline doesn't; anything else does, an EOF that came as stop did included.
func fwdHungUp(err error, stopping bool) bool {
	return !(stopping && errors.Is(err, os.ErrDeadlineExceeded))
}

// stop ends the reading and returns the bytes read, to send ahead of any later ones, and whether
// the client hung up. Once only.
func (w *fwdHangupWatch) stop() ([]byte, bool) {
	w.stopping.Store(true)
	w.tcp.SetReadDeadline(time.Now())
	<-w.done
	w.tcp.SetReadDeadline(time.Time{})
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf, w.left
}

// holdWait: a place among the waiting for a connection that holds its slot but waits out the
// orchestrator's 429 (another forward holds the box's), so queueMax bounds both kinds of wait. Its
// release gives the place back, once; nil when queueMax are waiting already.
func (a *fwdAdmission) holdWait() func() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.waiting >= a.queueMax {
		return nil
	}
	a.waiting++
	var once sync.Once
	return func() {
		once.Do(func() {
			a.mu.Lock()
			a.waiting--
			a.mu.Unlock()
		})
	}
}

// held: connections holding a slot, in all and by local port, busiest first.
func (a *fwdAdmission) held() (int, []fwdHeldPort) {
	a.mu.Lock()
	defer a.mu.Unlock()
	by := make([]fwdHeldPort, 0, len(a.open))
	for l, n := range a.open {
		by = append(by, fwdHeldPort{l, n})
	}
	sort.Slice(by, func(i, j int) bool {
		if by[i].n != by[j].n {
			return by[i].n > by[j].n
		}
		return by[i].local < by[j].local
	})
	return a.total, by
}

// ---- the notices (capNotice.ts) ----

// fwdCapEvent: "wait" (why: port or total), "retry" (code: the refusal, what: describeRefusal's),
// "closed" (why: timeout or full).
type fwdCapEvent struct {
	kind, why, code, what string
}

type fwdCapWindow struct {
	until                   time.Time
	waited, retried, closed int
	timer                   *time.Timer
}

type fwdCapNotices struct {
	box       string
	admission *fwdAdmission
	perPort   int
	listening func() []fwdListening
	wait      time.Duration
	queueMax  int
	every     time.Duration
	notify    func(string)
	now       func() time.Time
	mu        sync.Mutex
	windows   map[int]*fwdCapWindow
	stopped   bool
}

func fwdPlural(n int, word string) string {
	if n == 1 {
		return fmt.Sprintf("%d %s", n, word)
	}
	return fmt.Sprintf("%d %ss", n, word)
}

func fwdAre(n int, word string) string {
	if n == 1 {
		return fwdPlural(n, word) + " is"
	}
	return fwdPlural(n, word) + " are"
}

func fwdSeconds(d time.Duration) int { return int(math.Round(d.Seconds())) }

func fwdCapLabel(p fwdListening) string { return fmt.Sprintf("%s (localhost:%d)", p.Name, p.Local) }

// holds: "this forward holds 70 connections to webapp: 32 on localhost:26257 (crdb), …".
func (n *fwdCapNotices) holds() string {
	total, by := n.admission.held()
	names := map[int]string{}
	for _, l := range n.listening() {
		if _, ok := names[l.Local]; !ok {
			names[l.Local] = l.Name
		}
	}
	var top []string
	for i, x := range by {
		if i == 3 {
			break
		}
		s := fmt.Sprintf("%d on localhost:%d", x.n, x.local)
		if name, ok := names[x.local]; ok {
			s += fmt.Sprintf(" (%s)", name)
		}
		top = append(top, s)
	}
	out := fmt.Sprintf("this forward holds %s to %s", fwdPlural(total, "connection"), n.box)
	if len(top) > 0 {
		out += ": " + strings.Join(top, ", ")
		if len(by) > 3 {
			out += ", …"
		}
	}
	return out
}

func (n *fwdCapNotices) first(p fwdListening, e fwdCapEvent) string {
	s := fwdSeconds(n.wait)
	switch {
	case e.kind == "wait" && e.why == "port":
		return fmt.Sprintf("%s: %s open on this port, the most the orchestrator gives one port; new ones wait up to %d s for a free slot. A program on this machine keeps connecting to localhost:%d: `lsof -nP -iTCP:%d -sTCP:ESTABLISHED` names it",
			fwdCapLabel(p), fwdAre(n.perPort, "connection"), s, p.Local, p.Local)
	case e.kind == "wait":
		return fmt.Sprintf("%s: %s, the most the orchestrator allows; new ones wait up to %d s for a free slot", fwdCapLabel(p), n.holds(), s)
	case e.kind == "retry":
		waits := "and tries again"
		if e.code == "too_many_tunnels" {
			waits = "for a free slot"
		}
		return fmt.Sprintf("%s: %s: %s; it waits up to %d s %s (%s)", fwdCapLabel(p), e.code, e.what, s, waits, n.holds())
	case e.why == "full":
		return fmt.Sprintf("%s: %s already waiting for a slot, so a new one was closed (%s)", fwdCapLabel(p), fwdAre(n.queueMax, "connection"), n.holds())
	}
	return fmt.Sprintf("%s: a connection waited %d s for a free slot and was closed (%s)", fwdCapLabel(p), s, n.holds())
}

func (n *fwdCapNotices) flush(p fwdListening, w *fwdCapWindow) {
	n.mu.Lock()
	n.flushLocked(p, w)
}

// flushLocked: flush with n.mu held, which it releases.
func (n *fwdCapNotices) flushLocked(p fwdListening, w *fwdCapWindow) {
	// A window an event already replaced, or flushed early: nothing of its own is left.
	if n.stopped || n.windows[p.Local] != w {
		n.mu.Unlock()
		return
	}
	if w.timer != nil {
		w.timer.Stop()
	}
	w.timer = nil
	var parts []string
	if w.waited > 0 {
		parts = append(parts, fwdPlural(w.waited, "connection")+" waited for a free slot")
	}
	if w.retried > 0 {
		parts = append(parts, fmt.Sprintf("the orchestrator refused %s (retried)", fwdPlural(w.retried, "dial")))
	}
	if w.closed > 0 {
		parts = append(parts, fmt.Sprintf("%d closed without a slot", w.closed))
	}
	if len(parts) == 0 {
		n.mu.Unlock()
		return
	}
	n.windows[p.Local] = &fwdCapWindow{until: n.now().Add(n.every)}
	n.mu.Unlock()
	n.notify(fmt.Sprintf("%s: in the last %d s, %s (%s)", fwdCapLabel(p), fwdSeconds(n.every), strings.Join(parts, ", "), n.holds()))
}

func (n *fwdCapNotices) event(p fwdListening, e fwdCapEvent) {
	n.mu.Lock()
	if n.stopped {
		n.mu.Unlock()
		return
	}
	t := n.now()
	// An event can beat its window's overdue summary: say that summary first, and count this event
	// in the window the summary starts.
	if due := n.windows[p.Local]; due != nil && !t.Before(due.until) && due.waited+due.retried+due.closed > 0 {
		n.flushLocked(p, due)
		n.mu.Lock()
		if n.stopped {
			n.mu.Unlock()
			return
		}
	}
	w := n.windows[p.Local]
	if w == nil || !t.Before(w.until) {
		if w != nil && w.timer != nil {
			w.timer.Stop()
		}
		n.windows[p.Local] = &fwdCapWindow{until: t.Add(n.every)}
		n.mu.Unlock()
		n.notify(n.first(p, e))
		return
	}
	switch e.kind {
	case "wait":
		w.waited++
	case "retry":
		w.retried++
	default:
		w.closed++
	}
	if w.timer == nil {
		w.timer = time.AfterFunc(w.until.Sub(t), func() { n.flush(p, w) })
	}
	n.mu.Unlock()
}

// stop drops pending summaries (Ctrl-C prints the totals).
func (n *fwdCapNotices) stop() {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.stopped = true
	for _, w := range n.windows {
		if w.timer != nil {
			w.timer.Stop()
		}
	}
	n.windows = map[int]*fwdCapWindow{}
}
