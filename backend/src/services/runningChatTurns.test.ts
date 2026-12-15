import { beforeEach, describe, expect, it } from 'vitest';
import { runningBoxCountForTests, noteChatDispatch, noteChatFrame, noteTurnEnd, noteTurnStart, resetRunningTurnsForTests, runningTurnsForBox } from './runningChatTurns';

beforeEach(resetRunningTurnsForTests);

describe('runningChatTurns', () => {
  it('tracks a turn from its start to its end, with the mode last dispatched for the chat', () => {
    noteChatDispatch('p--w', 'dontAsk', 100);
    noteTurnStart('b1', 'p--w', 't-1', 200);
    expect(runningTurnsForBox('b1', 300)).toEqual([{ chatKey: 'p--w', turnId: 't-1', permissionMode: 'dontAsk', startedAt: 200 }]);
    expect(runningTurnsForBox('b2', 300)).toEqual([]);
    noteTurnEnd('b1', 't-1');
    expect(runningTurnsForBox('b1', 300)).toEqual([]);
  });

  it('keeps a mode of null for a chat it never saw dispatched', () => {
    noteTurnStart('b1', 'p--w', 't-1');
    expect(runningTurnsForBox('b1')[0].permissionMode).toBeNull();
  });

  it('lists several turns on a box oldest first', () => {
    noteTurnStart('b1', 'p--a', 't-2', 20);
    noteTurnStart('b1', 'p--b', 't-1', 10);
    expect(runningTurnsForBox('b1', 30).map(t => t.turnId)).toEqual(['t-1', 't-2']);
  });

  it('forgets a turn whose end never came', () => {
    noteTurnStart('b1', 'p--w', 't-1', 0);
    expect(runningTurnsForBox('b1', 13 * 60 * 60_000)).toEqual([]);
  });

  it('bounds the turns kept per box', () => {
    for (let i = 0; i < 60; i++) noteTurnStart('b1', `p--${i}`, `t-${i}`, i);
    expect(runningTurnsForBox('b1', 100)).toHaveLength(50);
  });

  it('ignores a dispatch that names no mode', () => {
    noteChatDispatch('p--w', undefined);
    noteTurnStart('b1', 'p--w', 't-1');
    expect(runningTurnsForBox('b1')[0].permissionMode).toBeNull();
  });

  it('follows relayed frames: a turn-start adds a turn, a turn-end removes it, other frames and bad ids do nothing', () => {
    noteChatFrame('b1', { chatKey: 'p--w', turnId: 't-1', event: { type: 'turn-start' } });
    noteChatFrame('b1', { chatKey: 'p--w', turnId: 't-1', event: { type: 'assistant' } });
    noteChatFrame('b1', { chatKey: 'p--w', event: { type: 'turn-start' } });
    expect(runningTurnsForBox('b1').map(t => t.turnId)).toEqual(['t-1']);
    noteChatFrame('b1', { chatKey: 'p--w', turnId: 't-1', event: { type: 'turn-end' } });
    expect(runningTurnsForBox('b1')).toEqual([]);
  });

  it('prunes expired turns of boxes nobody asks about, and keeps no empty map', () => {
    noteTurnStart('gone', 'p--a', 't-1', 0);
    noteTurnStart('b1', 'p--b', 't-2', 13 * 60 * 60_000);
    expect(runningTurnsForBox('gone', 13 * 60 * 60_000)).toEqual([]);
    expect(runningBoxCountForTests()).toBe(1);
    noteTurnEnd('b1', 't-2');
    expect(runningBoxCountForTests()).toBe(0);
  });

  it('prunes a vanished box when another box starts a turn, without a lookup of it', () => {
    noteTurnStart('gone', 'p--a', 't-1', 0);
    noteTurnStart('b1', 'p--b', 't-2', 13 * 60 * 60_000);
    expect(runningBoxCountForTests()).toBe(1);
  });
});
