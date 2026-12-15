import { describe, expect, it } from 'vitest';
import { createDrain, drainRefuses, shutdownClose, DRAIN_CLOSE_CODE, SHUTDOWN_CLOSE_CODE } from './orchestratorDrain';

function harness(kept = 0) {
  const calls: string[] = [];
  const logs: string[] = [];
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const drain = createDrain({
    graceMs: 45_000,
    browserDelayMs: 1_500,
    startLeaderWork: () => calls.push('start'),
    stopLeaderWork: () => calls.push('stop'),
    closeAgents: () => { calls.push('agents'); return 2; },
    keptAgents: () => kept,
    closeBrowsers: () => { calls.push('browsers'); return 3; },
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { (t as { cleared: boolean }).cleared = true; },
    log: (msg) => logs.push(msg),
  });
  return { drain, calls, timers, logs };
}

describe('createDrain', () => {
  it('is not serving until told to, so a starting process fails its health check', () => {
    const { drain, calls } = harness();
    expect(drain.isServing()).toBe(false);
    drain.serve();
    drain.serve();
    expect(drain.isServing()).toBe(true);
    expect(calls).toEqual(['start']);
  });

  it('stops the singleton work at once, closes agents after the grace and browsers after that', () => {
    const { drain, calls, timers } = harness();
    drain.serve();
    drain.drain();
    expect(drain.isServing()).toBe(false);
    expect(calls).toEqual(['start', 'stop']);
    expect(timers.map(t => t.ms)).toEqual([45_000]);
    timers[0].fn();
    expect(calls).toEqual(['start', 'stop', 'agents']);
    expect(timers.map(t => t.ms)).toEqual([45_000, 1_500]);
    timers[1].fn();
    expect(calls).toEqual(['start', 'stop', 'agents', 'browsers']);
  });

  it('serving again during the grace keeps every connection', () => {
    const { drain, calls, timers } = harness();
    drain.serve();
    drain.drain();
    drain.serve();
    expect(timers[0].cleared).toBe(true);
    expect(calls).toEqual(['start', 'stop', 'start']);
  });

  it('serving again between the agent and browser closes keeps the browsers', () => {
    const { drain, calls, timers } = harness();
    drain.serve();
    drain.drain();
    timers[0].fn();
    drain.serve();
    expect(timers[1].cleared).toBe(true);
    expect(calls).toEqual(['start', 'stop', 'agents', 'start']);
  });

  it('says how many host agents it kept when it closes the box agents', () => {
    const { drain, timers, logs } = harness(160);
    drain.serve();
    drain.drain();
    timers[0].fn();
    expect(logs).toContain('closed 2 agent connection(s); kept 160 host agent connection(s) until shutdown');
  });

  it('says only the closes when it kept no host agent', () => {
    const { drain, timers, logs } = harness();
    drain.serve();
    drain.drain();
    timers[0].fn();
    expect(logs).toContain('closed 2 agent connection(s)');
  });
});

// Host agents dial loopback, which reaches only the draining process: refusing
// them, or closing them with the drain code, brings them straight back
// (11-24: ~160 agents, 11,377 redials in 150 s).
describe('host agents during a drain', () => {
  it('lets a host agent in while draining, and refuses every other socket', () => {
    expect(drainRefuses('host-agent')).toBe(false);
    expect(drainRefuses('box-agent')).toBe(true);
    expect(drainRefuses('browser')).toBe(true);
  });

  it('closes a host agent with 1001 at shutdown even when displaced, so it waits its usual interval', () => {
    expect(shutdownClose('host-agent', true).code).toBe(SHUTDOWN_CLOSE_CODE);
    expect(shutdownClose('host-agent', false).code).toBe(SHUTDOWN_CLOSE_CODE);
  });

  it('closes box agents and browsers with the drain code when displaced, and 1001 otherwise', () => {
    expect(shutdownClose('box-agent', true)).toEqual({ code: DRAIN_CLOSE_CODE, reason: 'orchestrator draining; reconnect' });
    expect(shutdownClose('browser', true).code).toBe(DRAIN_CLOSE_CODE);
    expect(shutdownClose('box-agent', false)).toEqual({ code: 1001, reason: 'server shutting down' });
    expect(shutdownClose('browser', false).code).toBe(1001);
  });
});
