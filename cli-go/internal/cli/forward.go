package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

// `termag forward` (forward/command.ts, forwarder.ts, dial.ts, probe.ts, holder.ts): loopback
// listeners on this machine, each accepted connection relayed over its own WebSocket through the
// orchestrator to a port on a box. Both subprotocols are offered, v2 first, and v1 stays
// supported (rollout decision 2026-11-12). The dial honours HTTP(S)_PROXY (wsdial.go).

func init() { register("forward", cmdForward) }

const (
	fwdSubprotocolV1 = "termag-forward.v1"
	fwdSubprotocolV2 = "termag-forward.v2"
	fwdCapability    = "port-forward-v1"
	fwdStopGrace     = 2 * time.Second
)

// fwdListenHosts: loopback only, both families; never a wildcard address.
var fwdListenHosts = []string{"127.0.0.1", "::1"}

// fwdUntilInterrupted blocks until the person asks the forward to stop (tests replace it).
var fwdUntilInterrupted = func() {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	<-ch
	// Once stopping, a second signal ends the process at once, as Node's removed handlers do.
	signal.Reset(syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
}

// fwdExec runs a program for its output (lsof); tests replace it.
var fwdExec = func(name string, args ...string) (string, int) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			return string(out), ee.ExitCode()
		}
		return "", 127
	}
	return string(out), 0
}

var fwdLsofOdd = regexp.MustCompile(`[^\x21-\x7e]`)
var fwdPidRE = regexp.MustCompile(`^\d+$`)

// fwdPortHolder: who listens on a local TCP port, from lsof, e.g. `node (pid 4242, user alice)`.
func fwdPortHolder(port int) string {
	out, code := fwdExec("lsof", "-nP", fmt.Sprintf("-iTCP:%d", port), "-sTCP:LISTEN")
	if code != 0 {
		return ""
	}
	var order []string
	holders := map[string]string{}
	lines := strings.Split(out, "\n")
	for _, line := range lines[1:] {
		f := strings.Fields(line)
		if len(f) < 2 || !fwdPidRE.MatchString(f[1]) {
			continue
		}
		name := fwdLsofOdd.ReplaceAllString(f[0], "?")
		if len(name) > 40 {
			name = name[:40]
		}
		user := ""
		if len(f) > 2 {
			user = ", user " + f[2]
		}
		if _, seen := holders[f[1]]; !seen {
			order = append(order, f[1])
		}
		holders[f[1]] = fmt.Sprintf("%s (pid %s%s)", name, f[1], user)
	}
	var parts []string
	for _, pid := range order {
		parts = append(parts, holders[pid])
	}
	return strings.Join(parts, ", ")
}

// ---- probe ----

type fwdProbe struct {
	OK bool
	// Limits: the caps the forward applies (forward_cap.go), from an OK answer.
	Limits   fwdLimits
	Code     string
	Status   int
	Message  string
	Fallback string
}

// fwdProbeForward asks whether the orchestrator would forward to this box, before any listener
// is bound. One retry while it drains.
func fwdProbeForward(api *Api, box *ConnectBox, ports []fwdPort, retryDelay time.Duration) (fwdProbe, error) {
	for attempt := 0; ; attempt++ {
		var body map[string]any
		err := api.Request(context.Background(), "GET", "/boxes/"+enc(box.ID)+"/forward", nil, &body)
		if err == nil {
			// maxConnectionsPerPort: from an orchestrator with a port's share of the cap; older ones leave it out.
			return fwdProbe{OK: true, Limits: fwdLimits{Total: fwdCapNumber(body["maxConnections"]), PerPort: fwdCapNumber(body["maxConnectionsPerPort"])}}, nil
		}
		ce, ok := err.(*CliError)
		if !ok || ce.Status == 0 || ce.Status == 401 || ce.Code == "edge_auth" || ce.Code == "not_cli_enabled" || ce.Code == "unreachable" {
			return fwdProbe{}, err
		}
		code := ce.BodyString("code")
		if code == "" {
			code = "failed"
			if ce.Status == 404 {
				code = "not_found"
			}
		}
		if fwdRetryCodes[code] && attempt == 0 {
			time.Sleep(retryDelay)
			continue
		}
		p := fwdProbe{Code: code, Status: ce.Status, Message: fwdDescribeRefusal(code, box.Name, api.Host, 0, ce.BodyString("error"))}
		if fwdSuggestsSSH(code) {
			p.Fallback = fwdSSHFallback(box.Name, ports)
		}
		return p, nil
	}
}

// ---- dial ----

type fwdDialOutcome struct {
	kind   string // open, refused, failed
	ws     *websocket.Conn
	status int
	code   string
	errMsg string
	reason string
}

func fwdForwardURL(host, boxID string, port int) string {
	return wsURL(host, fmt.Sprintf("/boxes/%s/forward/%d", enc(boxID), port))
}

func fwdDial(ctx context.Context, c *Ctx, url, token string) fwdDialOutcome {
	r := wsDial(ctx, c, url, token, []string{fwdSubprotocolV2, fwdSubprotocolV1})
	if r.Conn != nil {
		return fwdDialOutcome{kind: "open", ws: r.Conn}
	}
	if r.Status != 0 {
		st := r.Status
		if st >= 300 && st < 400 {
			return fwdDialOutcome{kind: "refused", status: st, code: "edge_auth", errMsg: "the orchestrator's edge redirected the CLI to a browser sign-in"}
		}
		var body map[string]any
		if json.Unmarshal(r.Body, &body) != nil || body == nil {
			code := fmt.Sprintf("http_%d", st)
			if st == 401 {
				code = "auth_required"
			}
			return fwdDialOutcome{kind: "refused", status: st, code: code}
		}
		code, _ := body["code"].(string)
		if code == "" {
			code = fmt.Sprintf("http_%d", st)
			if st == 401 {
				code = "auth_required"
			}
		}
		e, _ := body["error"].(string)
		return fwdDialOutcome{kind: "refused", status: st, code: code, errMsg: e}
	}
	if ctx.Err() != nil {
		return fwdDialOutcome{kind: "failed", reason: "aborted"}
	}
	return fwdDialOutcome{kind: "failed", reason: wsErrorReason(r.Err)}
}

// ---- the forwarder ----

type fwdListening struct {
	Port      int      `json:"port"`
	Local     int      `json:"local"`
	Name      string   `json:"name"`
	Addresses []string `json:"addresses"`
}

type fwdTotals struct {
	Connections int   `json:"connections"`
	Failed      int   `json:"failed"`
	BytesUp     int64 `json:"bytesUp"`
	BytesDown   int64 `json:"bytesDown"`
}

type fwdOptions struct {
	host       string
	box        *ConnectBox
	ports      []fwdPort
	token      BearerSource
	notify     func(string)
	retryDelay time.Duration
	pingEvery  time.Duration
	renewEvery time.Duration
	renewRetry time.Duration
	// limits: the probe's caps on this user's forwards to the box; past them a connection waits
	// here for a slot. Zero: only the orchestrator's 429 makes one wait.
	limits fwdLimits
	// Defaults fwdCapWait, fwdCapRetry, fwdCapQueueMax and fwdCapNotice.
	capWait     time.Duration
	capRetry    time.Duration
	capQueueMax int
	capNotice   time.Duration
	// firstSendHold, when set, replaces fwdFirstSendHold on each connection's pipe (tests).
	firstSendHold time.Duration
	// warmup: the command just started the stack, so a port that hasn't answered yet goes quiet
	// unsaid until stackReady's grace (forward_quiet.go). warmGrace defaults to fwdWarmGrace.
	warmup    bool
	warmGrace time.Duration
	// quietSettle defaults to fwdQuietSettle.
	quietSettle time.Duration
	// afterFunc arms the send-only settle timer; time.AfterFunc unless a test fires it by hand.
	afterFunc func(time.Duration, func()) *time.Timer
}

type fwdConn struct {
	// local is the local port it was accepted on (close ends only that port's connections).
	local  int
	tcp    *net.TCPConn
	cancel context.CancelFunc
	pipe   *fwdPipe
	done   chan struct{}
}

const fwdTunnelRetryCooldown = 5 * time.Second

type fwdTunnelOutage struct {
	retryAt time.Time
	probing bool
}

type fwdForwarder struct {
	opts          fwdOptions
	mu            sync.Mutex
	totals        fwdTotals
	listening     []fwdListening
	listeners     []net.Listener
	live          map[*fwdConn]bool
	stopping      bool
	boxOutdated   bool
	tunnelOutages map[int]*fwdTunnelOutage // keyed by remote port
	shown         map[string]bool
	renewer       *fwdRenewer
	admission     *fwdAdmission
	caps          *fwdCapNotices
	quiet         *fwdQuiet
	wg            sync.WaitGroup
	c             *Ctx
	// byLocal is each local port's listeners, for close.
	byLocal map[int][]net.Listener
}

func fwdHostPort(host string, port int) string {
	if strings.Contains(host, ":") {
		return fmt.Sprintf("[%s]:%d", host, port)
	}
	return fmt.Sprintf("%s:%d", host, port)
}

// notice prints a line once per wave: a key is forgotten when a connection gets through.
func (f *fwdForwarder) notice(key, line string) {
	f.mu.Lock()
	if f.shown[key] {
		f.mu.Unlock()
		return
	}
	f.shown[key] = true
	f.mu.Unlock()
	f.opts.notify(line)
}

// recovered: a connection on l got through, on a tunnel that opened at opened.
func (f *fwdForwarder) recovered(l *fwdListening, opened time.Time) {
	f.mu.Lock()
	wave := f.shown["wave"]
	delete(f.shown, "wave")
	prefix := fmt.Sprintf("%d:", l.Local)
	for k := range f.shown {
		if strings.HasPrefix(k, prefix) {
			delete(f.shown, k)
		}
	}
	f.mu.Unlock()
	f.quiet.upSince(*l, opened)
	if wave {
		f.opts.notify(fmt.Sprintf("connections to %s work again", f.opts.box.Name))
	}
}

// stackReady: the stack this command started is up; a port still closed fwdWarmGrace from now
// says so then.
func (f *fwdForwarder) stackReady() { f.quiet.ready() }

// gaveUp: a connection waited until its deadline and is closed. One that was waiting out a quiet
// refusal (quietWait: port_closed, box_parked) is the quiet port's to count; any other wait,
// a 429 too_many_tunnels on a port that happens to be quiet too, is the cap notices'.
func (f *fwdForwarder) gaveUp(p fwdListening, why string, quietWait bool) {
	f.failed()
	if why == "timeout" && quietWait && f.quiet.gaveUp(p.Local) {
		return
	}
	f.caps.event(p, fwdCapEvent{kind: "closed", why: why})
}

func (f *fwdForwarder) failed() {
	f.mu.Lock()
	f.totals.Failed++
	f.mu.Unlock()
}

func (f *fwdForwarder) ended() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.stopping
}

func fwdIsNoFamily(err error) bool {
	return errors.Is(err, syscall.EADDRNOTAVAIL) || errors.Is(err, syscall.EAFNOSUPPORT) || errors.Is(err, syscall.EPROTONOSUPPORT)
}

func (f *fwdForwarder) bindError(err error, p fwdPort) error {
	if errors.Is(err, syscall.EADDRINUSE) {
		holder := fwdPortHolder(p.Local)
		if holder != "" {
			holder = " by " + holder
		}
		free := ""
		if p.Local+1 <= 65535 {
			free = fmt.Sprintf("; stop it, or use another local port: termag forward %s %d:%d", f.opts.box.Name, p.Port, p.Local+1)
		}
		return newErr("conflict", fmt.Sprintf("Local port %d is already in use%s%s", p.Local, holder, free))
	}
	if errors.Is(err, syscall.EACCES) {
		return newErr("failed", fmt.Sprintf("Not allowed to listen on local port %d", p.Local))
	}
	code := err.Error()
	var se syscall.Errno
	if errors.As(err, &se) {
		code = fwdErrnoName(se)
	}
	return newErr("failed", fmt.Sprintf("Can't listen on local port %d: %s", p.Local, code))
}

func fwdErrnoName(e syscall.Errno) string {
	switch e {
	case syscall.EADDRNOTAVAIL:
		return "EADDRNOTAVAIL"
	case syscall.EAFNOSUPPORT:
		return "EAFNOSUPPORT"
	}
	return e.Error()
}

// fwdStart binds every port's loopback listeners (all or nothing), then relays what they accept.
func fwdStart(c *Ctx, opts fwdOptions) (*fwdForwarder, error) {
	if opts.retryDelay == 0 {
		opts.retryDelay = 500 * time.Millisecond
	}
	if opts.capWait == 0 {
		opts.capWait = fwdCapWait
	}
	if opts.capRetry == 0 {
		opts.capRetry = fwdCapRetry
	}
	if opts.capQueueMax == 0 {
		opts.capQueueMax = fwdCapQueueMax
	}
	if opts.capNotice == 0 {
		opts.capNotice = fwdCapNotice
	}
	if opts.quietSettle == 0 {
		opts.quietSettle = fwdQuietSettle
	}
	if opts.afterFunc == nil {
		opts.afterFunc = time.AfterFunc
	}
	f := &fwdForwarder{opts: opts, live: map[*fwdConn]bool{}, shown: map[string]bool{}, c: c, byLocal: map[int][]net.Listener{}, tunnelOutages: map[int]*fwdTunnelOutage{}}
	// The orchestrator's caps, applied here, and what is said while they hold connections back.
	f.admission = fwdNewAdmission(opts.limits, opts.capQueueMax)
	f.caps = &fwdCapNotices{box: opts.box.Name, admission: f.admission, perPort: opts.limits.PerPort, listening: f.listeningNow,
		wait: opts.capWait, queueMax: opts.capQueueMax, every: opts.capNotice, notify: opts.notify, now: time.Now, windows: map[int]*fwdCapWindow{}}
	f.quiet = fwdNewQuiet(opts.box.Name, opts.capWait, opts.warmGrace, opts.warmup, opts.notify, time.Now)
	f.renewer = fwdNewRenewer(opts.token, opts.renewEvery, opts.renewRetry,
		func(err error) {
			f.notice("renew", fmt.Sprintf("can't renew the access token of open connections (%s); trying again, and each lasts until its token expires", err.Error()))
		},
		func() { f.mu.Lock(); delete(f.shown, "renew"); f.mu.Unlock() })
	if _, err := f.bind(opts.ports); err != nil {
		return nil, err
	}
	return f, nil
}

// bind binds ports' loopback listeners, all or nothing: one in use closes only the ones this call
// bound. The ports already listening keep listening.
func (f *fwdForwarder) bind(ports []fwdPort) ([]fwdListening, error) {
	type held struct {
		l  fwdListening
		ln []net.Listener
	}
	var mine []held
	undo := func() {
		for _, h := range mine {
			for _, ln := range h.ln {
				ln.Close()
			}
		}
	}
	for _, p := range ports {
		l := fwdListening{Port: p.Port, Local: p.Local, Name: p.Name, Addresses: []string{}}
		if l.Name == "" {
			l.Name = fmt.Sprintf("%s:%d", f.opts.box.Name, p.Port)
		}
		var bound []net.Listener
		for i, host := range fwdListenHosts {
			ln, err := net.Listen("tcp", fwdHostPort(host, p.Local))
			if err != nil {
				if i > 0 && fwdIsNoFamily(err) {
					continue
				}
				for _, b := range bound {
					b.Close()
				}
				undo()
				return nil, f.bindError(err, p)
			}
			bound = append(bound, ln)
			l.Addresses = append(l.Addresses, fwdHostPort(host, p.Local))
		}
		mine = append(mine, held{l, bound})
	}
	added := make([]fwdListening, 0, len(mine))
	f.mu.Lock()
	for _, h := range mine {
		f.listeners = append(f.listeners, h.ln...)
		f.byLocal[h.l.Local] = append(f.byLocal[h.l.Local], h.ln...)
		f.listening = append(f.listening, h.l)
		added = append(added, h.l)
		f.quiet.bound(h.l.Local)
		for _, ln := range h.ln {
			f.wg.Add(1)
			go f.acceptLoop(f.c, ln, h.l)
		}
	}
	f.mu.Unlock()
	return added, nil
}

// add binds more ports, as bind does; the listening list grows in place.
func (f *fwdForwarder) add(ports []fwdPort) ([]fwdListening, error) { return f.bind(ports) }

// closePort stops one local port's listeners and closes its live connections with 1000; the rest
// keep listening.
func (f *fwdForwarder) closePort(local int) {
	f.mu.Lock()
	lns := f.byLocal[local]
	delete(f.byLocal, local)
	for _, ln := range lns {
		ln.Close()
	}
	keep := f.listeners[:0:0]
	for _, ln := range f.listeners {
		gone := false
		for _, x := range lns {
			if x == ln {
				gone = true
			}
		}
		if !gone {
			keep = append(keep, ln)
		}
	}
	f.listeners = keep
	listening := f.listening[:0:0]
	for _, l := range f.listening {
		if l.Local != local {
			listening = append(listening, l)
		}
	}
	f.listening = listening
	var conns []*fwdConn
	for fc := range f.live {
		if fc.local == local {
			// Cancelled as well as ended: a pipe that has just ended as draining (1012, nothing
			// through) would otherwise be dialed again by its relay, which only a whole stop ends.
			fc.cancel()
			conns = append(conns, fc)
		}
	}
	f.mu.Unlock()
	// Its quiet state goes too, before and after its connections end: a relay ending on it says
	// nothing, the warm-up's end prints nothing for it, and a later bind starts fresh.
	f.quiet.forget(local)
	f.endConns(conns)
	f.quiet.forget(local)
}

// admit records a connection accepted on ln as live, or closes it when the forwarder is stopping
// or ln no longer serves its port: closePort ran around the accept (the socket was in the
// kernel's queue, or between Accept and here), so it must not forward. Node's port `released`.
func (f *fwdForwarder) admit(ln net.Listener, l fwdListening, tcp *net.TCPConn) (*fwdConn, context.Context) {
	f.mu.Lock()
	serving := false
	for _, x := range f.byLocal[l.Local] {
		if x == ln {
			serving = true
		}
	}
	if f.stopping || !serving {
		f.mu.Unlock()
		tcp.Close()
		return nil, nil
	}
	f.totals.Connections++
	ctx, cancel := context.WithCancel(context.Background())
	fc := &fwdConn{local: l.Local, tcp: tcp, cancel: cancel, done: make(chan struct{})}
	f.live[fc] = true
	f.mu.Unlock()
	return fc, ctx
}

func (f *fwdForwarder) acceptLoop(c *Ctx, ln net.Listener, l fwdListening) {
	defer f.wg.Done()
	var backoff time.Duration
	for {
		conn, err := ln.Accept()
		if err != nil {
			if f.ended() {
				return
			}
			if errors.Is(err, net.ErrClosed) {
				return
			}
			f.notice(fmt.Sprintf("%d:listen", l.Local), fmt.Sprintf("the listener on %s failed: %s", ln.Addr().String(), err.Error()))
			// A persistent error (out of file descriptors) must not spin: back off as net/http does,
			// 5 ms doubling to 1 s, reset by the next accepted connection.
			if backoff == 0 {
				backoff = 5 * time.Millisecond
			} else if backoff *= 2; backoff > time.Second {
				backoff = time.Second
			}
			time.Sleep(backoff)
			continue
		}
		backoff = 0
		fc, ctx := f.admit(ln, l, conn.(*net.TCPConn))
		if fc == nil {
			continue
		}
		lc := l
		go func() {
			defer close(fc.done)
			f.relay(ctx, c, fc, &lc)
			f.mu.Lock()
			delete(f.live, fc)
			f.mu.Unlock()
		}()
	}
}

// fwdAfterDial, nil outside tests, runs as each dial returns (a test stops the connection there).
var fwdAfterDial atomic.Pointer[func(*fwdConn)]

// fwdAfterPipe, nil outside tests, runs as a pipe ends, before the relay reads its result.
var fwdAfterPipe atomic.Pointer[func(*fwdConn)]

// beginTunnelDial admits one recovery probe per remote port after a cooldown. `owns` is the entry
// this connection already holds the probe slot for, if any: it isn't shut out by its own slot.
func (f *fwdForwarder) beginTunnelDial(port int, owns *fwdTunnelOutage) (outdated, blocked bool, outage *fwdTunnelOutage) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.boxOutdated {
		return true, false, nil
	}
	outage = f.tunnelOutages[port]
	if outage != nil {
		if time.Now().Before(outage.retryAt) || (outage.probing && outage != owns) {
			return false, true, nil
		}
		outage.probing = true
	}
	return false, false, outage
}

// finishTunnelDial records a dial's outcome and says whether this connection keeps the probe slot
// (a capacity refusal leaves the tunnel's health unknown, and the connection waits out the caps).
func (f *fwdForwarder) finishTunnelDial(port int, outage *fwdTunnelOutage, out fwdDialOutcome, retry bool) (unavailable, keepProbe bool) {
	unavailable = out.kind == "refused" && out.status == 502 && (out.code == "tunnel_failed" || out.code == "http_502")
	outdated := out.kind == "refused" && out.code == "box_outdated"
	if outage == nil && !unavailable && !outdated {
		return unavailable, false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if outdated {
		f.boxOutdated = true
	}
	if outage != nil && f.tunnelOutages[port] == outage {
		if unavailable || out.kind == "failed" {
			outage.retryAt = time.Now().Add(fwdTunnelRetryCooldown)
			outage.probing = false
		} else if out.kind == "refused" && out.code == "too_many_tunnels" {
			// The orchestrator's caps answered before it tried a tunnel (cliForward.ts): that says
			// nothing about the tunnel's health. Keep the gate, and this connection's probe slot
			// through its capacity wait: another client taking it would make the gate close this one.
			return unavailable, true
		} else {
			delete(f.tunnelOutages, port)
		}
	}
	// A typed tunnel failure still gets its first retry before the shared cooldown starts.
	if unavailable && (!retry || out.code == "http_502") && f.tunnelOutages[port] == nil {
		f.tunnelOutages[port] = &fwdTunnelOutage{retryAt: time.Now().Add(fwdTunnelRetryCooldown)}
	}
	return unavailable, false
}

func (f *fwdForwarder) relay(ctx context.Context, c *Ctx, fc *fwdConn, p *fwdListening) {
	tcp := fc.tcp
	url := fwdForwardURL(f.opts.host, f.opts.box.ID, p.Port)
	label := fmt.Sprintf("%s (localhost:%d)", p.Name, p.Local)
	fail := func(key, line string) {
		f.failed()
		f.notice(key, line)
		tcp.Close()
	}
	outdated := func() {
		what := fwdDescribeRefusal("box_outdated", f.opts.box.Name, f.opts.host, 0, "")
		fail("box_outdated", what+"; restart this forward after updating the box")
	}
	// A slot under the caps first, the socket left unread while it waits: past them it waits here
	// rather than dial into a 429, until deadline.
	deadline := time.Now().Add(f.opts.capWait)
	// Read only once it has to wait: one admitted at once stays unread for its dial, as before.
	var pending []byte
	wctx, wcancel := context.WithCancel(ctx)
	var watch *fwdHangupWatch
	release, gaveUp := f.admission.acquire(wctx, p.Local, deadline, func(why string) {
		watch = fwdWatchHangup(tcp, fwdWaitReadMax, wcancel)
		f.caps.event(*p, fwdCapEvent{kind: "wait", why: why})
	})
	left := false
	if watch != nil {
		pending, left = watch.stop()
	}
	wcancel()
	// It hung up as its slot came: give the slot back now, rather than hold it through a dial.
	if release != nil && left {
		release()
		tcp.Close()
		return
	}
	if release == nil {
		if gaveUp != "ended" && !f.ended() {
			f.failed()
			f.caps.event(*p, fwdCapEvent{kind: "closed", why: gaveUp})
		}
		tcp.Close()
		return
	}
	// While it waits out a 429, a place among the waiting (holdWait), given back once its tunnel
	// opens or the relay ends.
	var capWait func()
	endCapWait := func() {
		if capWait != nil {
			capWait()
			capWait = nil
		}
	}
	// probe: the outage entry whose probe slot this connection holds, if any. A probe refused for
	// capacity keeps it across its pause, so no newer client can take it and make the gate close this
	// one; released whenever the relay ends while it still holds that entry.
	var probe *fwdTunnelOutage
	defer func() {
		if probe != nil {
			f.mu.Lock()
			if f.tunnelOutages[p.Port] == probe {
				probe.probing = false
			}
			f.mu.Unlock()
		}
		endCapWait()
		release()
	}()
	capPause := f.opts.capRetry
	rejected := ""
	// waitCode: the refusal the connection last waited out.
	waitCode := ""
	for attempt := 0; ; attempt++ {
		if f.ended() || ctx.Err() != nil {
			tcp.Close()
			return
		}
		token, err := f.opts.token(ctx, rejected, fwdRenewValidFor)
		if err != nil {
			fail("wave", fmt.Sprintf("can't get an access token: %s; listeners stay up", err.Error()))
			return
		}
		if f.ended() {
			tcp.Close()
			return
		}
		oldBox, blocked, outage := f.beginTunnelDial(p.Port, probe)
		if oldBox {
			outdated()
			return
		}
		if blocked {
			f.failed()
			tcp.Close()
			return
		}
		probe = outage
		// Past a 429, the dial too ends by the deadline: no handshake outlives the wait for a slot.
		dctx, cancelDial := ctx, context.CancelFunc(func() {})
		if capWait != nil {
			dctx, cancelDial = context.WithDeadline(ctx, deadline)
		}
		out := fwdDial(dctx, c, url, token)
		retry := attempt == 0
		tunnelUnavailable, keepProbe := f.finishTunnelDial(p.Port, outage, out, retry)
		if keepProbe {
			probe = outage
		} else {
			probe = nil
		}
		pastDeadline := capWait != nil && dctx.Err() != nil && ctx.Err() == nil
		cancelDial()
		if hook := fwdAfterDial.Load(); hook != nil {
			(*hook)(fc)
		}
		// One check, so a stop that lands between two of them can't strand a socket that opened:
		// whichever way the forward is ending, an open socket is closed here.
		if f.ended() || ctx.Err() != nil {
			if out.kind == "open" {
				_ = out.ws.Close(fwdCloseNormal, "")
			}
			tcp.Close()
			return
		}
		if pastDeadline && out.kind != "open" {
			// What it was waiting out: this dial's refusal, or (a dial cut at the deadline) the last.
			code := waitCode
			if out.kind == "refused" {
				code = out.code
			}
			f.gaveUp(*p, "timeout", fwdQuietCodes[code])
			tcp.Close()
			return
		}
		switch out.kind {
		case "failed":
			fail("wave", fmt.Sprintf("can't reach the orchestrator at %s (%s); listeners stay up and new connections dial again", f.opts.host, out.reason))
			return
		case "refused":
			if out.code == "box_outdated" {
				outdated()
				return
			}
			if retry && !(outage != nil && tunnelUnavailable) && fwdRetryCodes[out.code] {
				time.Sleep(f.opts.retryDelay)
				continue
			}
			if out.code == "auth_required" && rejected == "" {
				rejected = token
				continue
			}
			if out.code == "auth_required" || out.code == "edge_auth" {
				fail("wave", fmt.Sprintf("%s refused the CLI's credential; run `termag login` (listeners stay up)", f.opts.host))
				return
			}
			what := fwdDescribeRefusal(out.code, f.opts.box.Name, f.opts.host, p.Port, out.errMsg)
			// The caps again, held by another forward of yours to this box (a dev stack's forward
			// beside it, another machine's), or by an orchestrator this CLI has no limits from: wait,
			// never reset. A port or box with nothing behind it yet (port_closed, box_parked) waits
			// out the same way: a client closed on it reconnects at once, and the loop of dials is
			// what the caps were for.
			if fwdWaitCodes[out.code] {
				waitCode = out.code
				left := time.Until(deadline)
				if capWait == nil && left > 0 {
					capWait = f.admission.holdWait()
				}
				if capWait == nil {
					why := "full"
					if left <= 0 {
						why = "timeout"
					}
					f.gaveUp(*p, why, fwdQuietCodes[out.code])
					tcp.Close()
					return
				}
				// A port with nothing behind it, or a parked box, is the box's answer, said once
				// as the port goes quiet and once as it's back; the caps are the orchestrator's.
				if fwdQuietCodes[out.code] {
					f.quiet.down(*p, out.code)
				} else {
					f.caps.event(*p, fwdCapEvent{kind: "retry", code: out.code, what: what})
				}
				pause := time.NewTimer(min(capPause, left))
				pctx, pcancel := context.WithCancel(ctx)
				// The connection's budget, less what earlier waits read: one 64 KiB for all of them.
				watch := fwdWatchHangup(tcp, fwdWaitReadMax-len(pending), pcancel)
				select {
				case <-pause.C:
				case <-pctx.Done():
					pause.Stop()
				}
				read, gone := watch.stop()
				pcancel()
				pending = append(pending, read...)
				capPause = min(capPause*2, fwdCapRetryMax)
				// Its client hung up while it waited: nobody to forward for.
				if gone {
					tcp.Close()
					return
				}
				// A pause that took it to the deadline ends the wait, rather than start one more
				// handshake.
				if !f.ended() && ctx.Err() == nil && !time.Now().Before(deadline) {
					f.gaveUp(*p, "timeout", fwdQuietCodes[out.code])
					tcp.Close()
					return
				}
				// A wait for a slot isn't the one retry the other refusals and a 1012 get.
				attempt--
				continue
			}
			fail(fmt.Sprintf("%d:%s", p.Local, out.code), fmt.Sprintf("%s: %s: %s", label, out.code, what))
			return
		}
		ws := out.ws
		// opened: when the box's port took this tunnel, what its recovery is evidence of.
		opened := time.Now()
		// Through to the box: no longer among the waiting.
		endCapWait()
		pipeOpen := true
		var pmu sync.Mutex
		isOpen := func() bool { pmu.Lock(); defer pmu.Unlock(); return pipeOpen }
		if ws.Subprotocol() == fwdSubprotocolV2 {
			f.renewer.add(ws, token, isOpen, f.ended)
		}
		var throughMu sync.Mutex
		through := false
		// A send-only stream (a log collector) never answers: bytes sent on a tunnel that stays
		// open fwdQuietSettle are the quiet port's sign it's back, as a first byte back is. Not
		// the open alone: a port that resets at once (1011) or a draining redial isn't back.
		var settle *time.Timer
		pipe := fwdStartPipe(tcp, ws, fwdPipeOpts{
			keepIfUntouched: func(code int) bool { return retry && code == fwdCloseDraining },
			pingEvery:       f.opts.pingEvery,
			firstSendHold:   f.opts.firstSendHold,
			pending:         pending,
			onBytes: func(up, down int) {
				f.mu.Lock()
				f.totals.BytesUp += int64(up)
				f.totals.BytesDown += int64(down)
				f.mu.Unlock()
				if up > 0 {
					throughMu.Lock()
					if settle == nil {
						settle = f.opts.afterFunc(f.opts.quietSettle, func() {
							if isOpen() {
								f.quiet.upSince(*p, opened)
							}
						})
					}
					throughMu.Unlock()
				}
				if down > 0 {
					throughMu.Lock()
					first := !through
					through = true
					throughMu.Unlock()
					if first {
						f.recovered(p, opened)
					}
				}
			},
		})
		f.mu.Lock()
		fc.pipe = pipe
		f.mu.Unlock()
		res := <-pipe.Done()
		if hook := fwdAfterPipe.Load(); hook != nil {
			(*hook)(fc)
		}
		pmu.Lock()
		pipeOpen = false
		pmu.Unlock()
		throughMu.Lock()
		if settle != nil {
			settle.Stop()
		}
		throughMu.Unlock()
		outlived := f.renewer.remove(ws)
		f.mu.Lock()
		fc.pipe = nil
		f.mu.Unlock()
		throughMu.Lock()
		wasThrough := through
		throughMu.Unlock()
		if res.Untouched {
			pending = res.Pending
			time.Sleep(f.opts.retryDelay)
			continue
		}
		ended := f.ended()
		remote := res.ClosedBy == "remote" && !ended
		switch {
		case res.Code == fwdCloseNormal:
			if !wasThrough {
				f.recovered(p, opened)
			}
		case res.Code == fwdCloseLifetime && remote:
			f.failed()
			f.notice(fmt.Sprintf("%d:lifetime", p.Local), fmt.Sprintf("%s: a connection reached the orchestrator's 12 h limit and was closed; a new connection will work (listeners stay up)", label))
		case res.Code == fwdCloseTokenNotRenewed && remote:
			f.failed()
			if outlived {
				f.notice(fmt.Sprintf("%d:signin", p.Local), fmt.Sprintf("%s: a connection opened under an earlier sign-in reached its access token's expiry and was closed: a later `termag login` replaced that sign-in, which can't renew it; new connections use the new one (listeners stay up)", label))
			} else {
				f.notice(fmt.Sprintf("%d:token", p.Local), fmt.Sprintf("%s: a connection was closed: %s; a new connection gets a fresh one (listeners stay up)", label, fwdDescribeClose(res.Code, f.opts.box.Name)))
			}
		case res.Code == fwdCloseRenewalRefused && remote:
			f.failed()
			f.notice(fmt.Sprintf("%d:refused", p.Local), fmt.Sprintf("%s: a connection was closed: %s; a new connection gets a fresh token (listeners stay up)", label, fwdDescribeClose(res.Code, f.opts.box.Name)))
		case remote && (res.Code == fwdCloseError || res.Code == fwdCloseParked):
			// The box's end of it: its port was reset (a dev server's rebuild) or the box parked.
			f.failed()
			cause := fwdQuietReset
			if res.Code == fwdCloseParked {
				cause = fwdQuietParked
			}
			f.quiet.down(*p, cause)
		case remote:
			f.failed()
			f.notice("wave", fmt.Sprintf("a connection to %s dropped: %s; listeners stay up and new connections dial again", p.Name, fwdDescribeClose(res.Code, f.opts.box.Name)))
		}
		return
	}
}

// stop is Ctrl-C: stop accepting, close live connections with 1000, and return the totals.
func (f *fwdForwarder) stop() fwdTotals {
	f.mu.Lock()
	f.stopping = true
	for _, ln := range f.listeners {
		ln.Close()
	}
	var conns []*fwdConn
	for fc := range f.live {
		conns = append(conns, fc)
	}
	f.mu.Unlock()
	f.renewer.stop()
	f.caps.stop()
	f.quiet.stop()
	f.endConns(conns)
	f.wg.Wait()
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.totals
}

// endConns closes connections with 1000 and waits for them, a grace at most.
func (f *fwdForwarder) endConns(conns []*fwdConn) {
	for _, fc := range conns {
		f.mu.Lock()
		p := fc.pipe
		f.mu.Unlock()
		if p != nil {
			p.Stop(fwdStopGrace)
		} else {
			fc.cancel()
			fc.tcp.Close()
		}
	}
	// One deadline for all of them: a closed channel stays ready, unlike a time.After fired once.
	deadline := make(chan struct{})
	timer := time.AfterFunc(fwdStopGrace+500*time.Millisecond, func() { close(deadline) })
	defer timer.Stop()
	for _, fc := range conns {
		select {
		case <-fc.done:
		case <-deadline:
		}
	}
}

func fwdDescribeTotals(t fwdTotals, box string) string {
	conns := fmt.Sprintf("%d connection", t.Connections)
	if t.Connections != 1 {
		conns += "s"
	}
	failed := ""
	if t.Failed > 0 {
		failed = fmt.Sprintf(" (%d failed)", t.Failed)
	}
	return fmt.Sprintf("Forwarded %s%s: %s to %s, %s from it.", conns, failed, formatBytes(float64(t.BytesUp)), box, formatBytes(float64(t.BytesDown)))
}

func cmdForward(c *Ctx, a *ParsedArgs) (int, error) {
	if len(a.Args) < 2 {
		return 0, usageError("Name a box and at least one port. Usage: termag forward <box> <port>[:<local>]…")
	}
	boxName, specs := a.Args[0], a.Args[1:]
	ports, err := fwdParsePortSpecs(specs)
	if err != nil {
		return 0, err
	}
	s, err := newSession(c, a)
	if err != nil {
		return 0, err
	}
	api, box, err := resolveBox(c, s, boxName, true)
	if err != nil {
		return 0, err
	}
	probe, err := fwdProbeForward(api, box, ports, time.Second)
	if err != nil {
		return 0, err
	}
	if !probe.OK {
		meanwhile := ""
		if probe.Fallback != "" {
			meanwhile = fmt.Sprintf(". Meanwhile, `%s` forwards the same ports over SSM", probe.Fallback)
		}
		code := "failed"
		if probe.Code == "forbidden" {
			code = "forbidden"
		}
		return 0, &CliError{Code: code, Message: probe.Message + meanwhile, Status: probe.Status, Body: map[string]any{"code": probe.Code}}
	}
	token, err := bearerFor(c, s)
	if err != nil {
		return 0, err
	}
	f, err := fwdStart(c, fwdOptions{host: s.Target.Host, box: box, ports: ports, token: token, limits: probe.Limits,
		notify: func(line string) { c.Err("termag forward: " + line) }})
	if err != nil {
		return 0, err
	}
	if a.JSON {
		c.Out(CompactJSON(newObject().Set("box", newObject().Set("id", box.ID).Set("name", box.Name)).Set("listening", f.listening)))
	} else {
		for _, l := range f.listening {
			c.Out(fmt.Sprintf("Forwarding localhost:%d to %s:%d (%s)", l.Local, box.Name, l.Port, strings.Join(l.Addresses, ", ")))
		}
		c.Out("Ctrl-C to stop.")
	}
	fwdUntilInterrupted()
	totals := f.stop()
	if a.JSON {
		c.Out(CompactJSON(newObject().Set("totals", totals)))
	} else {
		c.Out(fwdDescribeTotals(totals, box.Name))
	}
	return ExitOK, nil
}

// listeningNow is the ports listened on now (add and closePort change it).
func (f *fwdForwarder) listeningNow() []fwdListening {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]fwdListening{}, f.listening...)
}
