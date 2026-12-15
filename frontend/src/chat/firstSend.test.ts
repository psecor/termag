// @vitest-environment jsdom
// New session's worktree start queues its first message (pages/chat/NewChat.tsx startWorktree): the model picked
// there rides on that send (chat/firstSend.ts), never the project's inherited one.
import { beforeEach, expect, it, vi } from 'vitest';

const send = vi.hoisted(() => vi.fn(async () => ({ queued: true })));
vi.mock('../services/api', () => ({ chatApi: { send } }));

import { sendQueuedMessage } from './firstSend';
import { writeModelPick } from './useChatModel';

beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); });

it("a worktree's first send carries the picked Self-hosted backend and model", async () => {
  writeModelPick('p1|session', 'selfhost:glm-5.3-flash');
  const sent = await sendQueuedMessage({ projectId: 'p1', workstream: 'session', text: 'hello', offered: false });
  expect(sent).toMatchObject({ kind: 'sent' });
  expect(send).toHaveBeenCalledWith('p1', 'session', 'hello', [], 'selfhost:glm-5.3-flash', null, undefined, { holdUntilReady: true });
});
