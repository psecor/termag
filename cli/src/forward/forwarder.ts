import { createServer, type Server, type Socket } from 'node:net';
import type { BearerSource } from '../api.js';
import { CliError } from '../errors.js';
import type { Exec } from '../system.js';
import { createAdmission, type ForwardLimits } from './admission.js';
import { createCapNotices } from './capNotice.js';
import { dialForward, forwardUrl, SUBPROTOCOL_V2 } from './dial.js';
import { portHolder } from './holder.js';
import { pipe, type Pipe } from './pipe.js';
import type { ForwardPort } from './ports.js';
import { CLOSE, describeClose, describeRefusal, RETRY_CODES, WAIT_CODES } from './refusals.js';
import { RENEW_VALID_FOR_MS, tokenRenewer } from './renew.js';

/** Loopback only, both families. Never a wildcard address. */
export const LISTEN_HOSTS = ['127.0.0.1', '::1'] as const;
/** How long Ctrl-C waits for live connections to close with 1000 before dropping them. */
const STOP_GRACE_MS = 2000;
/**
 * How long a connection waits for a slot under the orchestrator's caps, here
 * (admission.ts) or after its 429 too_many_tunnels, counted from its accept,
 * before it is closed. Its client sees a slow server meanwhile, not a reset.
 */
export const CAP_WAIT_MS = 30_000;
/** The first pause after a refusal the connection waits out (refusals.ts's WAIT_CODES), doubling to CAP_RETRY_MAX_MS. */
export const CAP_RETRY_MS = 250;
export const CAP_RETRY_MAX_MS = 2_000;
const TUNNEL_RETRY_COOLDOWN_MS = 5_000;
/** Connections waiting for a slot at once, all ports together; one more is closed at once. */
export const CAP_QUEUE_MAX = 256;
/** At most one cap notice per local port in this long, the rest summed up (capNotice.ts). */
export const CAP_NOTICE_MS = 30_000;

export interface ForwardOptions {
  /** The orchestrator, as the CLI addresses it (`https://…/termag`). */
  host: string;
  box: { id: string; name: string };
  ports: ForwardPort[];
  /**
   * A fresh access token per connection (`bearerFor`, which uses `freshAccess`); given a refused one, it
   * refreshes. Also asked every RENEW_EVERY_MS while v2 connections are open, for their in-band renewal.
   */
  token: BearerSource;
  /** Runs `lsof` to name a port's holder; unset, conflicts go unexplained. */
  exec?: Exec;
  /** One line per notice: a wave of failures, a refusal, a recovery. */
  notify: (line: string) => void;
  /** Before the one retry. */
  retryDelayMs?: number;
  /** How often each connection pings the orchestrator; default PING_MS. */
  pingMs?: number;
  /** How often open v2 connections get a renewed access token; default RENEW_EVERY_MS. */
  renewEveryMs?: number;
  /** How soon a failed renewal is tried again; default RENEW_RETRY_MS. */
  renewRetryMs?: number;
  /**
   * The probe's caps on this user's forwards to the box: past them a connection waits here for a
   * slot. Unset (or null), only the orchestrator's 429 makes one wait.
   */
  limits?: ForwardLimits;
  /** Default CAP_WAIT_MS. */
  capWaitMs?: number;
  /** Default CAP_RETRY_MS. */
  capRetryMs?: number;
  /** Default CAP_QUEUE_MAX. */
  capQueueMax?: number;
  /** Default CAP_NOTICE_MS. */
  capNoticeMs?: number;
}

export interface Listening extends ForwardPort {
  name: string;
  /** `127.0.0.1:3000` and, where this machine has IPv6 loopback, `[::1]:3000`. */
  addresses: string[];
}

export interface Totals {
  connections: number;
  /** Connections that ended with a refusal or an error rather than 1000. */
  failed: number;
  /** Bytes from this machine to the box. */
  bytesUp: number;
  /** Bytes from the box to this machine. */
  bytesDown: number;
}

export interface Forward {
  /** The ports listened on now: add() and close() change it in place. */
  listening: Listening[];
  totals: () => Totals;
  /** Ctrl-C: stop accepting, close live connections with 1000, and resolve with the totals. */
  stop: () => Promise<Totals>;
  /**
   * Bind more ports, all or nothing as startForward does: one in use closes only the ones this call
   * bound, and throws. The ports already listening keep listening.
   */
  add: (ports: ForwardPort[]) => Promise<Listening[]>;
  /** Stop one local port's listeners and close its live connections with 1000; the rest keep listening. */
  close: (local: number) => Promise<void>;
}

/** One local port's listeners, one per loopback family. */
interface Held {
  local: number;
  servers: Server[];
  /** Set once release() begins on the port: its listeners accept nothing more, and its relays end. */
  released: boolean;
}

/** One accepted connection; relay() fills in the dial or the pipe it is waiting on, for stop(). */
interface Connection {
  /** The local port it was accepted on, and whether it is being released. */
  held: Held;
  socket: Socket;
  pipe: Pipe | null;
  /** Ends what it waits on: its dial, its wait for a slot, or a pause after a 429. */
  abort: (() => void) | null;
  /** Gives back its slot under the caps, once it has one; the relay's end calls it. */
  release: (() => void) | null;
  done: Promise<void>;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** What a waiting connection reads at most before it stops reading (and so stops hearing a hang-up). */
export const WAIT_READ_MAX = 64 * 1024;

/**
 * Read a waiting connection, so its client's hang-up is heard: an unread socket hears no FIN
 * (`allowHalfOpen`), and a client that gave up would hold its place among the waiting until
 * CAP_WAIT_MS. A FIN or a reset calls `gone`; a client that half-closes while it waits is taken
 * as gone too. The bytes read come back, ahead of any later ones, when `stop` pauses it again,
 * and `stop` says whether the client left, since its slot may have come as it did. The budget is
 * the connection's: bytes handed back are read again by the next watch and count again. Past it
 * the socket isn't read, so a hang-up is heard only at the deadline, as in Go.
 */
export function watchHangup(socket: Socket, gone: () => void): () => boolean {
  const chunks: Buffer[] = [];
  let size = 0;
  let ended = false;
  const onData = (c: Buffer) => {
    chunks.push(c);
    size += c.length;
    if (size >= WAIT_READ_MAX) socket.pause();
  };
  const onEnd = () => { ended = true; gone(); };
  const onClose = () => gone();
  socket.on('data', onData).once('end', onEnd).once('close', onClose);
  socket.resume();
  let stopped = false;
  let left = false;
  return () => {
    if (stopped) return left;
    stopped = true;
    socket.off('data', onData).off('end', onEnd).off('close', onClose);
    socket.pause();
    // An EOF read but whose 'end' is still to come (it is emitted on a later tick) counts too.
    left = ended || socket.destroyed || eofRead(socket);
    if (chunks.length && !left) socket.unshift(Buffer.concat(chunks));
    return left;
  };
}

/** Whether the socket has read its peer's FIN, 'end' emitted or not: the stream's own `ended`. */
function eofRead(socket: Socket): boolean {
  return socket.readableEnded || (socket as unknown as { _readableState?: { ended?: boolean } })._readableState?.ended === true;
}

/** A pause that the connection's abort (stop, its port's close) or its client's hang-up ends early. */
function pause(ms: number, conn: Connection): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      // A hang-up the watch heard as the pause ended: nobody to dial for.
      if (stop()) conn.socket.destroy();
      if (conn.abort === done) conn.abort = null;
      resolve();
    };
    const timer = setTimeout(done, ms);
    const stop = watchHangup(conn.socket, () => { done(); conn.socket.destroy(); });
    conn.abort = done;
  });
}
const hostPort = (host: string, port: number) => host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;

function listenOn(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => { server.off('listening', onListening); reject(err); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError).once('listening', onListening);
    server.listen({ host, port, exclusive: true });
  });
}

/** This machine has no IPv6 loopback: listen on 127.0.0.1 alone. */
const NO_FAMILY = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EPROTONOSUPPORT']);

async function bindError(err: NodeJS.ErrnoException, p: ForwardPort, opts: ForwardOptions): Promise<CliError> {
  if (err.code === 'EADDRINUSE') {
    const holder = await portHolder(opts.exec, p.local);
    const free = p.local + 1 <= 65535 ? `; stop it, or use another local port: termag forward ${opts.box.name} ${p.port}:${p.local + 1}` : '';
    return new CliError('conflict', `Local port ${p.local} is already in use${holder ? ` by ${holder}` : ''}${free}`);
  }
  if (err.code === 'EACCES') return new CliError('failed', `Not allowed to listen on local port ${p.local}`);
  return new CliError('failed', `Can't listen on local port ${p.local}: ${err.code ?? err.message}`);
}

/**
 * Bind every port's loopback listeners, then relay each connection they
 * accept to `127.0.0.1:<port>` on the box through the orchestrator (contract
 * sections 1, 4 and 6). Probe first (`probeForward`): this does not.
 *
 * Binding is all or nothing: one port in use closes the rest and throws, naming
 * the holder. Once listening, nothing but `stop()` and `close()` closes the
 * listeners; a connection that fails is closed alone and reported once per wave.
 */
export async function startForward(opts: ForwardOptions): Promise<Forward> {
  const totals: Totals = { connections: 0, failed: 0, bytesUp: 0, bytesDown: 0 };
  // Each local port bound or being bound; release() takes it out.
  const held = new Map<number, Held>();
  const live = new Set<Connection>();
  let stopping = false;
  // A capability refusal applies to every port for the lifetime of this forward.
  let boxOutdated = false;
  // Share an outage across local connections to the same remote port.
  const tunnelOutages = new Map<number, { retryAt: number; probing: boolean }>();

  // One notice per wave: a key is printed once, and forgotten when a connection gets through.
  const shown = new Set<string>();
  const notice = (key: string, line: string) => {
    if (shown.has(key)) return;
    shown.add(key);
    opts.notify(line);
  };
  const recovered = (p: Listening) => {
    if (shown.delete('wave')) opts.notify(`connections to ${opts.box.name} work again`);
    for (const key of [...shown]) if (key.startsWith(`${p.local}:`)) shown.delete(key);
  };
  // One renewal for every open v2 connection, whatever port it is on.
  const renewer = tokenRenewer(opts.token, {
    everyMs: opts.renewEveryMs,
    retryMs: opts.renewRetryMs,
    onError: err => notice('renew', `can't renew the access token of open connections (${err.message}); trying again, and each lasts until its token expires`),
    // Got one again: the next outage is told too, as `recovered` does for a wave.
    onRenewed: () => { shown.delete('renew'); },
  });
  // The orchestrator's caps, applied here (admission.ts), and what is said while they hold connections back.
  const limits = opts.limits ?? { total: null, perPort: null };
  const capWaitMs = opts.capWaitMs ?? CAP_WAIT_MS;
  const capQueueMax = opts.capQueueMax ?? CAP_QUEUE_MAX;
  const admission = createAdmission(limits, { queueMax: capQueueMax });
  const caps = createCapNotices({
    box: opts.box.name, admission, limits, listening: () => listening, waitMs: capWaitMs, queueMax: capQueueMax,
    everyMs: opts.capNoticeMs ?? CAP_NOTICE_MS, notify: opts.notify,
  });

  async function relay(conn: Connection, p: Listening): Promise<void> {
    const { socket } = conn;
    // stop(), or close() of this connection's port.
    const ended = () => stopping || conn.held.released;
    const url = forwardUrl(opts.host, opts.box.id, p.port);
    const label = `${p.name} (localhost:${p.local})`;
    const fail = (key: string, line: string) => {
      totals.failed++;
      notice(key, line);
      if (!socket.destroyed) socket.destroy();
    };
    // A slot under the caps first, its socket left paused while it waits: past them it waits here
    // rather than dial into a 429, until `deadline`. accept() gives the slot back when this ends.
    const deadline = Date.now() + capWaitMs;
    const gate = new AbortController();
    conn.abort = () => gate.abort();
    // Read only once it has to wait: one admitted at once stays paused for its dial, as before.
    let stopWatching: (() => boolean) | null = null;
    const slot = await admission.acquire(p.local, {
      deadline, signal: gate.signal,
      onWait: (why) => {
        stopWatching = watchHangup(socket, () => gate.abort());
        caps.event(p, { kind: 'wait', why });
      },
    });
    const left = (stopWatching as (() => boolean) | null)?.() ?? false;
    conn.abort = null;
    // It hung up as its slot came: give the slot back now, rather than hold it through a dial.
    if (slot.ok && left) {
      slot.release();
      socket.destroy();
      return;
    }
    if (!slot.ok) {
      if (slot.reason !== 'ended' && !ended()) {
        totals.failed++;
        caps.event(p, { kind: 'closed', why: slot.reason });
      }
      socket.destroy();
      return;
    }
    // While it waits out a 429, a place among the waiting (admission's holdWait), given back once
    // its tunnel opens or the relay ends.
    let capWait: (() => void) | null = null;
    const endCapWait = () => { capWait?.(); capWait = null; };
    // The outage entry whose probe slot this connection holds, if any: a probe refused for capacity
    // keeps it across its pause, so no newer client can take it and make the gate close this one.
    let probeEntry: { retryAt: number; probing: boolean } | null = null;
    const releaseProbe = () => {
      if (probeEntry && tunnelOutages.get(p.port) === probeEntry) probeEntry.probing = false;
      probeEntry = null;
    };
    conn.release = () => { releaseProbe(); endCapWait(); slot.release(); };
    let capPause = opts.capRetryMs ?? CAP_RETRY_MS;
    // The access token the orchestrator last refused, for one refresh (its signing key was retired, say).
    let rejected: string | undefined;
    for (let attempt = 0; ; attempt++) {
      if (ended() || socket.destroyed) { socket.destroy(); return; }
      let token: string;
      try {
        // Valid long enough for the renewer's next ask (renew.ts).
        token = await opts.token({ rejected, validForMs: RENEW_VALID_FOR_MS });
      } catch (err) {
        fail('wave', `can't get an access token: ${(err as Error).message}; listeners stay up`);
        return;
      }
      if (ended() || socket.destroyed) { socket.destroy(); return; }
      const outdated = () => fail('box_outdated', `${describeRefusal('box_outdated', { box: opts.box.name, host: opts.host })}; restart this forward after updating the box`);
      if (boxOutdated) { outdated(); return; }
      const outage = tunnelOutages.get(p.port);
      if (outage) {
        // The holder of the probe slot gets through the gate it already holds: one probe at a time,
        // but the connection paused between two of its dials isn't shut out by a newer client's.
        const owns = probeEntry === outage;
        if (outage.retryAt > Date.now() || (outage.probing && !owns)) {
          totals.failed++;
          socket.destroy();
          return;
        }
        outage.probing = true;
        probeEntry = outage;
      }
      const dial = dialForward(url, token);
      conn.abort = dial.abort;
      const onGone = () => dial.abort();
      socket.once('close', onGone);
      // Past a 429, the dial too ends by the deadline: no handshake outlives the wait for a slot.
      let pastDeadline = false;
      const bound = capWait ? setTimeout(() => { pastDeadline = true; dial.abort(); }, Math.max(0, deadline - Date.now())) : undefined;
      const outcome = await dial.outcome;
      clearTimeout(bound);
      socket.off('close', onGone);
      conn.abort = null;
      const tunnelUnavailable = outcome.kind === 'refused' && outcome.status === 502 &&
        (outcome.code === 'tunnel_failed' || outcome.code === 'http_502');
      if (outage && tunnelOutages.get(p.port) === outage) {
        if (tunnelUnavailable || outcome.kind === 'failed') {
          outage.retryAt = Date.now() + TUNNEL_RETRY_COOLDOWN_MS;
          outage.probing = false;
          probeEntry = null;
        } else if (outcome.kind === 'refused' && outcome.code === 'too_many_tunnels') {
          // The orchestrator's caps answered before it tried a tunnel (cliForward.ts): that says
          // nothing about the tunnel's health. Keep the gate, and this connection's probe slot
          // through its capacity wait: another client taking it would make the gate close this one.
        } else {
          tunnelOutages.delete(p.port);
          probeEntry = null;
        }
      }
      if (outcome.kind === 'refused' && outcome.code === 'box_outdated') boxOutdated = true;
      // A typed tunnel failure still gets its first retry before the shared cooldown starts.
      if (tunnelUnavailable && (attempt !== 0 || (outcome.kind === 'refused' && outcome.code === 'http_502')) && !tunnelOutages.has(p.port)) {
        tunnelOutages.set(p.port, { retryAt: Date.now() + TUNNEL_RETRY_COOLDOWN_MS, probing: false });
      }
      if (outcome.kind === 'open' && (ended() || socket.destroyed)) { outcome.ws.close(CLOSE.NORMAL); socket.destroy(); return; }
      if (ended() || socket.destroyed) return;
      if (pastDeadline && outcome.kind !== 'open') {
        totals.failed++;
        caps.event(p, { kind: 'closed', why: 'timeout' });
        socket.destroy();
        return;
      }
      const retry = attempt === 0;

      if (outcome.kind === 'failed') {
        fail('wave', `can't reach the orchestrator at ${opts.host} (${outcome.reason}); listeners stay up and new connections dial again`);
        return;
      }
      if (outcome.kind === 'refused') {
        if (outcome.code === 'box_outdated') { outdated(); return; }
        if (retry && !(outage && tunnelUnavailable) && RETRY_CODES.has(outcome.code)) { await sleep(opts.retryDelayMs ?? 500); continue; }
        if (outcome.code === 'auth_required' && rejected === undefined) { rejected = token; continue; }
        if (outcome.code === 'auth_required' || outcome.code === 'edge_auth') {
          fail('wave', `${opts.host} refused the CLI's credential; run \`termag login\` (listeners stay up)`);
          return;
        }
        const what = describeRefusal(outcome.code, { box: opts.box.name, host: opts.host, port: p.port, error: outcome.error });
        // The caps again, held by another forward of yours to this box (a dev stack's forward beside it,
        // another machine's), or by an orchestrator this CLI has no limits from: wait, never reset.
        // A port or box with nothing behind it yet (port_closed, box_parked) waits out the same way:
        // a client closed on it reconnects at once, and the loop of dials is what the caps were for.
        if (WAIT_CODES.has(outcome.code)) {
          const left = deadline - Date.now();
          capWait ??= left > 0 ? admission.holdWait() : null;
          if (!capWait) {
            totals.failed++;
            caps.event(p, { kind: 'closed', why: left > 0 ? 'full' : 'timeout' });
            socket.destroy();
            return;
          }
          caps.event(p, { kind: 'retry', code: outcome.code, what });
          await pause(Math.min(capPause, left), conn);
          capPause = Math.min(capPause * 2, CAP_RETRY_MAX_MS);
          // A pause that took it to the deadline ends the wait, rather than start one more handshake.
          if (!ended() && !socket.destroyed && Date.now() >= deadline) {
            totals.failed++;
            caps.event(p, { kind: 'closed', why: 'timeout' });
            socket.destroy();
            return;
          }
          // A wait for a slot isn't the one retry the other refusals and a 1012 get.
          attempt--;
          continue;
        }
        fail(`${p.local}:${outcome.code}`, `${label}: ${outcome.code}: ${what}`);
        return;
      }

      // Through to the box: no longer among the waiting.
      endCapWait();
      // A port close() releases is ended, not renewed (nor its closes counted as failures: ended()).
      if (outcome.ws.protocol === SUBPROTOCOL_V2) renewer.add(outcome.ws, token, ended);
      // Through once the box answers: an open alone may yet be closed with 1012.
      let through = false;
      const relayPipe = pipe(socket, outcome.ws, {
        keepIfUntouched: code => retry && code === CLOSE.DRAINING,
        pingMs: opts.pingMs,
        onBytes: (up, down) => {
          totals.bytesUp += up;
          totals.bytesDown += down;
          if (down && !through) { through = true; recovered(p); }
        },
      });
      conn.pipe = relayPipe;
      const result = await relayPipe.done;
      conn.pipe = null;
      if (result.untouched) { await sleep(opts.retryDelayMs ?? 500); continue; }
      if (result.code === CLOSE.NORMAL) { if (!through) recovered(p); return; }
      // A local peer that resets its own connection (a browser does) is no failure of the forward.
      // The orchestrator's 12 h cap: expected, and only this connection's; a TCP stream can't redial, so it was reset.
      if (result.code === CLOSE.LIFETIME && result.closedBy === 'remote' && !ended()) {
        totals.failed++;
        notice(`${p.local}:lifetime`, `${label}: a connection reached the orchestrator's 12 h limit and was closed; a new connection will work (listeners stay up)`);
        return;
      }
      // v2: its token expired before a renewal reached the orchestrator (offline for the renewer's asks, say),
      // or it was opened under a sign-in a later `termag login` replaced, which can't renew it.
      if (result.code === CLOSE.TOKEN_NOT_RENEWED && result.closedBy === 'remote' && !ended()) {
        totals.failed++;
        if (renewer.outlived(outcome.ws)) {
          notice(`${p.local}:signin`, `${label}: a connection opened under an earlier sign-in reached its access token's expiry and was closed: a later \`termag login\` replaced that sign-in, which can't renew it; new connections use the new one (listeners stay up)`);
        } else {
          notice(`${p.local}:token`, `${label}: a connection was closed: ${describeClose(result.code, opts.box.name)}; a new connection gets a fresh one (listeners stay up)`);
        }
        return;
      }
      if (result.code === CLOSE.RENEWAL_REFUSED && result.closedBy === 'remote' && !ended()) {
        totals.failed++;
        notice(`${p.local}:refused`, `${label}: a connection was closed: ${describeClose(result.code, opts.box.name)}; a new connection gets a fresh token (listeners stay up)`);
        return;
      }
      if (result.closedBy === 'remote' && !ended()) {
        totals.failed++;
        notice('wave', `a connection to ${p.name} dropped: ${describeClose(result.code, opts.box.name)}; listeners stay up and new connections dial again`);
      }
      return;
    }
  }

  const accept = (socket: Socket, p: Listening, h: Held) => {
    // A connection the listener had queued when its release began: every relay must be one release() ends.
    if (stopping || h.released) { socket.destroy(); return; }
    totals.connections++;
    socket.on('error', () => { /* the relay sees 'close' */ });
    const conn: Connection = { held: h, socket, pipe: null, abort: null, release: null, done: Promise.resolve() };
    conn.done = relay(conn, p)
      .catch((err) => { notice('wave', `relay error: ${(err as Error).message}`); socket.destroy(); })
      .finally(() => { conn.release?.(); live.delete(conn); });
    live.add(conn);
  };

  const listening: Listening[] = [];

  /**
   * Stop accepting on these local ports, then end their live connections: a relaying one closes
   * with 1000 and is dropped after `graceMs`, a dial still pending is aborted. A server's close()
   * calls back only once its accepted sockets have closed, so the ports are marked released first:
   * accept() destroys what comes in after, and every relay they have is one this ends.
   */
  const release = async (ports: Held[], graceMs: number) => {
    // A port released already is another release()'s to finish.
    const going = ports.filter(h => !h.released);
    for (const h of going) {
      h.released = true;
      held.delete(h.local);
      const i = listening.findIndex(l => l.local === h.local);
      if (i >= 0) listening.splice(i, 1);
    }
    const ending = [...live].filter(c => going.includes(c.held));
    const closed = Promise.all(going.flatMap(h => h.servers).map(s => new Promise(resolve => s.close(resolve))));
    for (const c of ending) {
      if (c.pipe) c.pipe.stop(graceMs);
      else { c.abort?.(); c.socket.destroy(); }
    }
    // Cleared once the pipes finish first: the bin sets exitCode rather than exiting, so a pending timer holds the process up.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(ending.map(c => c.done)), new Promise(resolve => { timer = setTimeout(resolve, graceMs + 500); })]);
    clearTimeout(timer);
    await closed;
  };
  const shutdown = async (graceMs: number) => {
    stopping = true;
    renewer.stop();
    caps.stop();
    await release([...held.values()], graceMs);
  };

  /**
   * Bind each port's loopback listeners; one that fails closes what this call bound (`held` has them) and throws.
   * So does a close() or stop() that releases a port while it is being bound.
   */
  const bind = async (ports: ForwardPort[]): Promise<Listening[]> => {
    const bound: Listening[] = [];
    const tried: Held[] = [];
    for (const p of ports) {
      if (held.has(p.local)) {
        await release(tried, 0);
        throw new CliError('conflict', `Local port ${p.local} is already forwarded`);
      }
      const h: Held = { local: p.local, servers: [], released: false };
      tried.push(h);
      held.set(p.local, h);
      const l: Listening = { ...p, name: p.name ?? `${opts.box.name}:${p.port}`, addresses: [] };
      for (const host of LISTEN_HOSTS) {
        const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, socket => accept(socket, l, h));
        try {
          await listenOn(server, host, p.local);
        } catch (err) {
          const e = err as NodeJS.ErrnoException;
          if (host !== LISTEN_HOSTS[0] && NO_FAMILY.has(e.code ?? '')) continue;
          // The listeners already bound accept while lsof names the holder (up to 5 s): stop them meanwhile.
          const [failure] = await Promise.all([bindError(e, p, opts), release(tried, 0)]);
          throw failure;
        }
        // Released while listen() was pending: release() closed the listeners it knew of, not this one.
        if (h.released) {
          await Promise.all([new Promise(resolve => server.close(resolve)), release(tried, 0)]);
          throw new CliError('failed', stopping ? 'The forward has stopped' : `Local port ${p.local} was closed while it was being bound`);
        }
        server.on('error', (err: Error) => notice(`${p.local}:listen`, `the listener on ${hostPort(host, p.local)} failed: ${err.message}`));
        h.servers.push(server);
        l.addresses.push(hostPort(host, p.local));
      }
      bound.push(l);
    }
    listening.push(...bound);
    return bound;
  };

  try {
    await bind(opts.ports);
  } catch (err) {
    if (!stopping) await shutdown(0);
    throw err;
  }

  return {
    listening,
    totals: () => ({ ...totals }),
    stop: async () => {
      await shutdown(STOP_GRACE_MS);
      return { ...totals };
    },
    add: async (ports) => {
      if (stopping) throw new CliError('failed', 'The forward has stopped');
      return await bind(ports);
    },
    close: async (local) => {
      const h = held.get(local);
      if (h) await release([h], STOP_GRACE_MS);
    },
  };
}
