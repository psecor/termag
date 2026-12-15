/**
 * What an orchestrator process does when it gains or loses the lease
 * (services/orchestratorLease.ts).
 *
 * Serving: runs the singleton work and accepts new WebSockets.
 * Draining (a newer process holds the lease): stops the singleton work at
 * once, refuses new WebSockets and fails its health check, so the load
 * balancer sends everything new to the serving process. After `graceMs`,
 * long enough for the load balancer to notice, it closes the box agents'
 * sockets with DRAIN_CLOSE_CODE, which agents redial promptly, and
 * `browserDelayMs` later the browsers' terminal and status sockets: by then
 * the agents are on the serving process, so a pane that reconnects finds its
 * box there. HTTP keeps being answered throughout from the shared database.
 *
 * Host-mode agents are the exception (`drainRefuses`, `shutdownClose`). They
 * run on this host and dial its loopback, which reaches only this process, so
 * a 4503 sends them straight back here: on 11-24 about 160 of them redialled
 * 11,377 times in the 150 s before the host went away. They can move only
 * with the host data volume, after this process exits. So a draining process
 * keeps them, and takes their redials, until it shuts down, and then closes
 * them with 1001, which they redial at their usual interval.
 */
export const DRAIN_CLOSE_CODE = 4503;
export const DRAIN_CLOSE_REASON = 'orchestrator draining; reconnect';
export const SHUTDOWN_CLOSE_CODE = 1001;
export const SHUTDOWN_CLOSE_REASON = 'server shutting down';

/**
 * What a socket is to the drain: an agent of this host (host mode, dialled
 * over loopback), an agent of a box, or anything else (terminals, status,
 * the browser pane), which the drain closes after the agents.
 */
export type DrainSocketRole = 'host-agent' | 'box-agent' | 'browser';

/** Whether a draining process refuses a new socket. Only a host agent is let in: nothing else can serve it. Pure. */
export function drainRefuses(role: DrainSocketRole): boolean {
  return role !== 'host-agent';
}

/**
 * The close a socket gets when this process shuts down. A displaced process
 * closes with the drain code, which clients redial at once because another
 * process serves; a host agent can reach only this host, so it gets the
 * plain shutdown close and waits its usual interval. Pure.
 */
export function shutdownClose(role: DrainSocketRole, displaced: boolean): { code: number; reason: string } {
  if (displaced && role !== 'host-agent') return { code: DRAIN_CLOSE_CODE, reason: DRAIN_CLOSE_REASON };
  return { code: SHUTDOWN_CLOSE_CODE, reason: SHUTDOWN_CLOSE_REASON };
}

export interface DrainDeps {
  graceMs: number;
  browserDelayMs: number;
  startLeaderWork: () => void;
  stopLeaderWork: () => void;
  /** Close the box agents' sockets (not the host agents'); returns how many. */
  closeAgents: () => number;
  /** How many host agents' sockets the drain keeps until shutdown. */
  keptAgents?: () => number;
  /** Close every other socket (terminals, status); returns how many. */
  closeBrowsers: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (msg: string) => void;
}

export interface Drain {
  serve(): void;
  drain(): void;
  isServing(): boolean;
}

export function createDrain(deps: DrainDeps): Drain {
  const setTimer = deps.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
  const clearTimer = deps.clearTimer ?? (h => clearTimeout(h as NodeJS.Timeout));
  const log = deps.log ?? (msg => console.log(`[DRAIN] ${msg}`));
  let serving = false;
  let pending: unknown = null;

  const cancelPending = () => {
    if (pending !== null) { clearTimer(pending); pending = null; }
  };

  return {
    serve() {
      // Serving again (the newer process died) before the closes ran: what
      // this process still holds stays.
      cancelPending();
      if (serving) return;
      serving = true;
      deps.startLeaderWork();
    },
    drain() {
      if (!serving) return;
      serving = false;
      deps.stopLeaderWork();
      log(`refusing new connections; closing agents in ${Math.round(deps.graceMs / 1000)}s`);
      pending = setTimer(() => {
        const agents = deps.closeAgents();
        const kept = deps.keptAgents?.() ?? 0;
        log(`closed ${agents} agent connection(s)${kept > 0 ? `; kept ${kept} host agent connection(s) until shutdown` : ''}`);
        pending = setTimer(() => {
          pending = null;
          const browsers = deps.closeBrowsers();
          log(`closed ${browsers} browser connection(s)`);
        }, deps.browserDelayMs);
      }, deps.graceMs);
    },
    isServing: () => serving,
  };
}
