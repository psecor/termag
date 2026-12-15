import { beforeEach, describe, expect, it } from 'vitest';
import { sendForProject } from './agentRegistry';
import { noteTurnStart, resetRunningTurnsForTests, runningTurnsForBox } from './runningChatTurns';

beforeEach(resetRunningTurnsForTests);

describe('sendForProject notes the mode of a chat dispatch for the audit log', () => {
  for (const type of ['chat-send', 'chat-compact']) {
    it(`takes the permission mode of a ${type}, so the turn it starts carries it`, async () => {
      await sendForProject({ userId: 'u1', instanceId: 'b-none' }, type, { chatKey: 'p--w', permissionMode: 'auto' }).catch(() => undefined);
      noteTurnStart('b1', 'p--w', 't-1');
      expect(runningTurnsForBox('b1')[0].permissionMode).toBe('auto');
    });
  }

  it('ignores other message types', async () => {
    await sendForProject({ userId: 'u1', instanceId: 'b-none' }, 'chat-reset', { chatKey: 'p--w', permissionMode: 'auto' }).catch(() => undefined);
    noteTurnStart('b1', 'p--w', 't-1');
    expect(runningTurnsForBox('b1')[0].permissionMode).toBeNull();
  });
});
