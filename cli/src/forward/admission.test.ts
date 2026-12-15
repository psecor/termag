import { describe, expect, it } from 'vitest';
import { createAdmission, type Admitted } from './admission.js';

const never = () => new AbortController().signal;
const far = () => Date.now() + 60_000;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

/** Acquire without waiting for the answer: what it resolved to so far, and why it had to wait. */
function ask(a: ReturnType<typeof createAdmission>, local: number, opts: { deadline?: number; signal?: AbortSignal } = {}) {
  const r: { got: Admitted | null; waited: string | null } = { got: null, waited: null };
  void a.acquire(local, { deadline: opts.deadline ?? far(), signal: opts.signal ?? never(), onWait: why => { r.waited = why; } })
    .then(g => { r.got = g; });
  return r;
}

const release = (r: { got: Admitted | null }) => { if (r.got?.ok) r.got.release(); else throw new Error('not admitted'); };

describe('admission', () => {
  it('admits at once under both limits, and with no limits at all', async () => {
    const a = createAdmission({ total: 2, perPort: 2 }, { queueMax: 10 });
    const x = ask(a, 1);
    const y = ask(a, 2);
    await tick();
    expect([x.got?.ok, y.got?.ok, x.waited, y.waited]).toEqual([true, true, null, null]);
    const free = createAdmission({ total: null, perPort: null }, { queueMax: 0 });
    const many = Array.from({ length: 50 }, () => ask(free, 1));
    await tick();
    expect(many.every(m => m.got?.ok)).toBe(true);
    expect(free.held()).toEqual({ total: 50, byPort: [{ local: 1, n: 50 }] });
  });

  it("holds a port past its share, while another port still gets in", async () => {
    const a = createAdmission({ total: 10, perPort: 2 }, { queueMax: 10 });
    const first = [ask(a, 26257), ask(a, 26257)];
    const third = ask(a, 26257);
    const app = ask(a, 8090);
    await tick();
    expect(third).toEqual({ got: null, waited: 'port' });
    expect(app.got?.ok).toBe(true);
    release(first[0]);
    await tick();
    expect(third.got?.ok).toBe(true);
    expect(a.held()).toEqual({ total: 3, byPort: [{ local: 26257, n: 2 }, { local: 8090, n: 1 }] });
  });

  it('holds every port at the total, then hands freed slots to the ports in turn', async () => {
    const a = createAdmission({ total: 2, perPort: null }, { queueMax: 10 });
    const held = [ask(a, 1), ask(a, 1)];
    // A busy port queues three; a quiet one queues one after them.
    const busy = [ask(a, 1), ask(a, 1), ask(a, 1)];
    const quiet = ask(a, 2);
    await tick();
    expect([...busy, quiet].map(r => r.waited)).toEqual(['total', 'total', 'total', 'total']);
    release(held[0]);
    await tick();
    expect(busy[0].got?.ok).toBe(true);
    release(held[1]);
    await tick();
    // The quiet port's turn, though the busy one asked first.
    expect(quiet.got?.ok).toBe(true);
    expect(busy[1].got).toBeNull();
  });

  it('keeps a port first come, first served', async () => {
    const a = createAdmission({ total: null, perPort: 1 }, { queueMax: 10 });
    const h = ask(a, 1);
    const w = [ask(a, 1), ask(a, 1)];
    await tick();
    release(h);
    await tick();
    expect(w.map(r => r.got?.ok ?? null)).toEqual([true, null]);
  });

  it('gives up at the deadline, on the signal, and past queueMax, and forgets each', async () => {
    const a = createAdmission({ total: null, perPort: 1 }, { queueMax: 2 });
    const h = ask(a, 1);
    const ac = new AbortController();
    const timed = ask(a, 1, { deadline: Date.now() + 30 });
    const aborted = ask(a, 1, { signal: ac.signal });
    const full = ask(a, 1);
    await tick();
    expect(full.got).toEqual({ ok: false, reason: 'full' });
    expect(full.waited).toBeNull();
    ac.abort();
    await tick();
    expect(aborted.got).toEqual({ ok: false, reason: 'ended' });
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(timed.got).toEqual({ ok: false, reason: 'timeout' });
    // Neither still waits: a freed slot is free, and the next one gets in at once.
    release(h);
    const next = ask(a, 1);
    await tick();
    expect([next.got?.ok, next.waited]).toEqual([true, null]);
  });

  it('counts a wait out of a 429 against the same queueMax as the queue', async () => {
    const a = createAdmission({ total: null, perPort: 1 }, { queueMax: 2 });
    const h = ask(a, 1);
    await tick();
    const retrying = a.holdWait();
    expect(retrying).not.toBeNull();
    const queued = ask(a, 1);
    await tick();
    expect(queued.waited).toBe('port');
    // Two waiting, one of each kind: neither kind gets past queueMax.
    expect(a.holdWait()).toBeNull();
    const full = ask(a, 1);
    await tick();
    expect(full.got).toEqual({ ok: false, reason: 'full' });
    retrying!();
    retrying!();
    const again = a.holdWait();
    expect(again).not.toBeNull();
    again!();
    release(h);
  });

  it('gives a slot back once, however often release runs', async () => {
    const a = createAdmission({ total: 1, perPort: null }, { queueMax: 10 });
    const h = ask(a, 1);
    await tick();
    release(h);
    release(h);
    expect(a.held().total).toBe(0);
  });
});
