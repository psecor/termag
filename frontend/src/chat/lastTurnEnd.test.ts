import { describe, expect, it } from 'vitest';
import { applyEvent, emptyChat } from './sdkChat';

// How a turn-end frame ended its turn, which Queue's flush reads.
describe('lastTurnEnd', () => {
  const running = { ...emptyChat, running: true, phase: 'thinking' as const };

  it('is a fresh marker for each turn-end frame: on its own, or stopped by another view', () => {
    const natural = applyEvent(running, { type: 'turn-end' });
    expect(natural.lastTurnEnd).toEqual({ stopped: false });
    expect(applyEvent(running, { type: 'turn-end', signal: 'SIGINT' }).lastTurnEnd).toEqual({ stopped: true });
    expect(applyEvent(running, { type: 'turn-end', exitCode: 130 }).lastTurnEnd).toEqual({ stopped: true });
    expect(applyEvent({ ...natural, running: true }, { type: 'turn-end' }).lastTurnEnd).not.toBe(natural.lastTurnEnd);
  });

  it('is left as it was by the stale-turn poll, which saw no frame', () => {
    const before = { ...running, lastTurnEnd: null };
    const settled = applyEvent(before, { type: 'turn-end', polled: true });
    expect(settled.running).toBe(false);
    expect(settled.lastTurnEnd).toBeNull();
  });
});
