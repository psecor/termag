// chat/macThreads.ts: Mac-only desktop threads in the simple UI.
import { describe, expect, it } from 'vitest';
import type { MacThread } from '../services/api';
import { groupByMac, replyLine } from './macThreads';

const thread = (id: string, mac: string, awake: boolean, deviceId = mac): MacThread => ({
  id, title: `T ${id}`, status: 'idle', projectName: null, threadUpdatedAt: '2026-11-18T16:00:00Z', waiting: 0,
  device: { id: deviceId, name: mac, lastSeenAt: '2026-11-18T16:00:00Z', awake },
});

describe('groupByMac', () => {
  it('puts each Mac in its own group, keeping the newest-first order', () => {
    const groups = groupByMac([thread('1', 'Studio', false), thread('2', 'MacBook', true), thread('3', 'Studio', false)]);
    expect(groups.map(g => [g.name, g.awake, g.threads.map(t => t.id)])).toEqual([['Studio', false, ['1', '3']], ['MacBook', true, ['2']]]);
  });

  it('keeps two Macs of one name apart, each awake or not on its own (Devin)', () => {
    const groups = groupByMac([thread('1', 'MacBook', true, 'd-laptop'), thread('2', 'MacBook', false, 'd-desk')]);
    expect(groups.map(g => [g.id, g.awake, g.threads.map(t => t.id)])).toEqual([['d-laptop', true, ['1']], ['d-desk', false, ['2']]]);
  });
});

describe('replyLine', () => {
  const asleep = { name: "Jo's MacBook", awake: false };
  it("says a waiting reply waits for a Mac that's asleep or offline, by its name", () => {
    expect(replyLine({ state: 'waiting', error: null }, asleep)).toBe("Waiting for Jo's MacBook: it's asleep or offline");
  });
  it('says what an awake Mac is doing with it, and why one failed', () => {
    expect(replyLine({ state: 'waiting', error: null }, { ...asleep, awake: true })).toBe("Sending to Jo's MacBook…");
    expect(replyLine({ state: 'taken', error: null }, asleep)).toBe("Jo's MacBook has it and is starting it");
    expect(replyLine({ state: 'failed', error: 'The thread is gone' }, asleep)).toBe("Jo's MacBook couldn't start it: The thread is gone");
  });
});
