import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ prisma: { instance: { update: async () => ({}), updateMany: async () => ({ count: 1 }) } } }));
vi.mock('./agentRuntime', () => ({ reconstructUserSessions: async () => {}, reconstructInstanceSessions: async () => {} }));
vi.mock('./sshKeySync', () => ({ syncBoxAuthorizedKeys: async () => {} }));
vi.mock('./boxActivity', () => ({ noteBoxActivity: vi.fn(), isTerminalReport: () => false }));

const { registerAgent, dropAgentsOwnedBy, connectedOwnerIds } = await import('./agentRegistry');

class FakeAgentSocket extends EventEmitter {
  readyState = 1;
  terminated = false;
  send() {}
  close() { this.readyState = 3; this.emit('close'); }
  terminate() { this.terminated = true; this.readyState = 3; this.emit('close'); }
}

const connect = async (userId: string | null, instanceId: string | null) => {
  const ws = new FakeAgentSocket();
  const user = userId ? { id: userId, unixUsername: userId } : null;
  const instance = instanceId ? { id: instanceId, name: instanceId, userId, kind: 'ec2', status: 'ready' } : null;
  registerAgent(user as any, ws as any, instance as any);
  await new Promise(r => setTimeout(r, 0));
  return ws;
};

describe('dropAgentsOwnedBy', () => {
  it('closes every socket the user owns, box agents and a legacy agent alike, and no one else\'s', async () => {
    const box1 = await connect('u-riley', 'inst_r1');
    const box2 = await connect('u-riley', 'inst_r2');
    const legacy = await connect('u-riley', null);
    const other = await connect('u-sam', 'inst_s1');
    expect(connectedOwnerIds()).toEqual(expect.arrayContaining(['u-riley', 'u-sam']));

    expect(dropAgentsOwnedBy('u-riley', 'owner offboarded')).toBe(3);
    expect([box1.terminated, box2.terminated, legacy.terminated]).toEqual([true, true, true]);
    expect(other.terminated).toBe(false);
    expect(dropAgentsOwnedBy('u-riley', 'owner offboarded')).toBe(0);
  });
});
