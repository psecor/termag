import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  prisma: { instance: { update: async () => ({}), updateMany: async () => ({ count: 1 }) } },
}));
vi.mock('./agentRuntime', () => ({ reconstructUserSessions: async () => {}, reconstructInstanceSessions: async () => {} }));
vi.mock('./sshKeySync', () => ({ syncBoxAuthorizedKeys: async () => {} }));
vi.mock('./boxActivity', () => ({ noteBoxActivity: vi.fn(), isTerminalReport: () => false }));
const withCodexPaneMemory = vi.fn(async (_host: unknown, payload: Record<string, unknown>) => ({ ...payload, spaceMemory: true }));
vi.mock('./codexPaneMemory', () => ({ withCodexPaneMemory }));

const { registerAgent, sendForProject } = await import('./agentRegistry');

class FakeAgentSocket extends EventEmitter {
  readyState = 1;
  sent: any[] = [];
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 3; this.emit('close'); }
}

const BOX = 'cmbox0000000000000000000b';
const ws = new FakeAgentSocket();
registerAgent({ id: 'u1', unixUsername: 'dev' } as any, ws as any, { id: BOX, name: 'b', userId: 'u1', kind: 'ec2', status: 'ready' } as any);
await new Promise(r => setTimeout(r, 0));

async function send(type: string, payload: Record<string, unknown>) {
  const pending = sendForProject({ userId: 'u1', instanceId: BOX }, type, payload);
  await vi.waitFor(() => expect(ws.sent.some(m => m.type === type)).toBe(true));
  const message = ws.sent.filter(m => m.type === type).pop();
  ws.emit('message', Buffer.from(JSON.stringify({ requestId: message.requestId, data: { ok: true } })));
  await pending;
  return message;
}

describe('sendForProject and codex-pane-space-memory-enabled', () => {
  it('a Codex pane start goes out with what the flag says, for the project\'s owner and box', async () => {
    const message = await send('codex-session-start', { sessionName: 's', cwd: '/w' });
    expect(message).toMatchObject({ type: 'codex-session-start', sessionName: 's', cwd: '/w', spaceMemory: true });
    expect(withCodexPaneMemory).toHaveBeenCalledWith({ userId: 'u1', instanceId: BOX }, { sessionName: 's', cwd: '/w' });
  });

  it('no other RPC asks the flag', async () => {
    withCodexPaneMemory.mockClear();
    const message = await send('tmux-list', {});
    expect(message).not.toHaveProperty('spaceMemory');
    expect(withCodexPaneMemory).not.toHaveBeenCalled();
  });
});
