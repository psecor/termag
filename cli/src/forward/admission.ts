/**
 * The orchestrator's caps on one user's forwards to one box, applied on this
 * machine before a connection dials (Limits): at most
 * `perPort` connections relayed on one local port, and `total` on all of them
 * together. A connection past either waits, its socket paused, for a slot,
 * rather than dial into a 429 and be reset: a database or Redis client takes
 * that reset as transient and reconnects at once, so each refusal brought
 * another, and the cap stayed full (2026-11-10 and 11-17). A slot that frees
 * goes to the ports' queues in turn, so a busy port can't keep a quiet one
 * waiting.
 */

/** The probe's `maxConnections` and `maxConnectionsPerPort`; null where the orchestrator didn't say. */
export interface ForwardLimits {
  total: number | null;
  perPort: number | null;
}

export type Admitted =
  | { ok: true; release: () => void }
  /** `full`: CAP_QUEUE_MAX were already waiting; `timeout`: the deadline passed; `ended`: the signal fired. */
  | { ok: false; reason: 'full' | 'timeout' | 'ended' };

/** Why a connection had to wait: its port's share, or the cap on every port together. */
export type WaitReason = 'port' | 'total';

export interface Admission {
  /**
   * A slot for a connection on `local`, at once or once one frees, until `deadline` (ms since the epoch).
   * `onWait` runs once, if it has to wait, with the limit it waits on.
   */
  acquire(local: number, opts: { deadline: number; signal: AbortSignal; onWait?: (why: WaitReason) => void }): Promise<Admitted>;
  /**
   * A place among the waiting for a connection that holds its slot but waits out the
   * orchestrator's 429 (another forward holds the box's): the same `queueMax` bounds both kinds
   * of wait. Its release gives the place back, once; null when `queueMax` are waiting already.
   */
  holdWait(): (() => void) | null;
  /** Connections holding a slot, in all and by local port, busiest first. */
  held(): { total: number; byPort: Array<{ local: number; n: number }> };
}

interface Waiter {
  local: number;
  grant: () => void;
}

export function createAdmission(limits: ForwardLimits, opts: { queueMax: number; now?: () => number }): Admission {
  const now = opts.now ?? Date.now;
  const open = new Map<number, number>();
  let total = 0;
  /** Each port's waiters, oldest first; a port's entry goes once its queue is empty. */
  const queues = new Map<number, Waiter[]>();
  let waiting = 0;
  /** The port a freed slot was last handed to: the next pass starts after it. */
  let lastServed: number | null = null;

  const blockedBy = (local: number): WaitReason | null => {
    if (limits.perPort !== null && (open.get(local) ?? 0) >= limits.perPort) return 'port';
    if (limits.total !== null && total >= limits.total) return 'total';
    return null;
  };

  const take = (local: number): (() => void) => {
    open.set(local, (open.get(local) ?? 0) + 1);
    total++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      total--;
      const n = (open.get(local) ?? 1) - 1;
      if (n <= 0) open.delete(local); else open.set(local, n);
      pump();
    };
  };

  /** Hand freed slots to the queues in turn, starting after the port served last. */
  function pump(): void {
    for (;;) {
      const ports = [...queues.keys()];
      if (ports.length === 0) return;
      const start = lastServed === null ? 0 : (ports.indexOf(lastServed) + 1) % ports.length;
      let served = false;
      for (let i = 0; i < ports.length; i++) {
        const local = ports[(start + i) % ports.length];
        if (blockedBy(local) !== null) continue;
        const q = queues.get(local)!;
        const w = q.shift()!;
        if (q.length === 0) queues.delete(local);
        waiting--;
        lastServed = local;
        w.grant();
        served = true;
        break;
      }
      if (!served) return;
    }
  }

  return {
    acquire(local, { deadline, signal, onWait }) {
      if (signal.aborted) return Promise.resolve({ ok: false, reason: 'ended' });
      // Behind this port's own waiters, whatever the counts say: first come, first served. (A
      // port's share holding it back says so itself; what is left is the total, as a freed slot
      // is handed on before anything else runs.)
      const why = blockedBy(local) ?? (queues.has(local) ? 'total' : null);
      if (why === null) return Promise.resolve({ ok: true, release: take(local) });
      if (waiting >= opts.queueMax) return Promise.resolve({ ok: false, reason: 'full' });
      onWait?.(why);
      return new Promise<Admitted>((resolve) => {
        let timer: NodeJS.Timeout | undefined;
        const leave = (reason: 'timeout' | 'ended') => {
          const q = queues.get(local);
          const i = q ? q.indexOf(w) : -1;
          if (i < 0) return;
          q!.splice(i, 1);
          if (q!.length === 0) queues.delete(local);
          waiting--;
          finish({ ok: false, reason });
        };
        const onAbort = () => leave('ended');
        const finish = (r: Admitted) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          resolve(r);
        };
        const w: Waiter = { local, grant: () => finish({ ok: true, release: take(local) }) };
        const q = queues.get(local) ?? [];
        q.push(w);
        queues.set(local, q);
        waiting++;
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => leave('timeout'), Math.max(0, deadline - now()));
        timer.unref?.();
      });
    },
    holdWait() {
      if (waiting >= opts.queueMax) return null;
      waiting++;
      let held = true;
      return () => { if (held) { held = false; waiting--; } };
    },
    held() {
      const byPort = [...open.entries()].map(([local, n]) => ({ local, n })).sort((a, b) => b.n - a.n || a.local - b.local);
      return { total, byPort };
    },
  };
}
