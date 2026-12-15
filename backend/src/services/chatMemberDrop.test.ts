// A removed (or departed) chat member's messages on the owner's box.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const box = vi.hoisted(() => ({ connected: true, caps: ['chat-drop-sender-v1'] as string[] }));
vi.mock('./agentRegistry', () => ({
  isProjectAgentConnected: vi.fn(() => box.connected),
  projectAgentCapabilities: vi.fn(() => box.caps),
  sendForProject: vi.fn(async () => ({ dropped: 2 })),
}));

import { dropGoneMemberOnBox, dropSenderOnBox } from './chatMemberDrop';
import { sendForProject } from './agentRegistry';

const host = { userId: 'owner', instanceId: 'box1' };

beforeEach(() => {
  vi.clearAllMocks();
  box.connected = true;
  box.caps = ['chat-drop-sender-v1'];
});

describe('dropGoneMemberOnBox', () => {
  it("asks the owner's box to drop the member's messages in that chat", async () => {
    expect(await dropGoneMemberOnBox(host, 'p1', 'ws1', 'sammy')).toBe(2);
    expect(sendForProject).toHaveBeenCalledWith(host, 'chat-drop-sender', { chatKey: 'p1--ws1', userId: 'sammy' }, 60_000);
  });

  it('asks nothing of a box that is away, or whose agent predates chat-drop-sender-v1', async () => {
    box.connected = false;
    expect(await dropGoneMemberOnBox(host, 'p1', 'ws1', 'sammy')).toBeNull();
    box.connected = true;
    box.caps = ['chat-runner-v1'];
    expect(await dropGoneMemberOnBox(host, 'p1', 'ws1', 'sammy')).toBeNull();
    expect(sendForProject).not.toHaveBeenCalled();
  });
});

describe('dropSenderOnBox', () => {
  it("never throws: a box that can't answer is logged", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await dropSenderOnBox(async () => { throw new Error('timed out'); }, 'p1--ws1', 'sammy')).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
