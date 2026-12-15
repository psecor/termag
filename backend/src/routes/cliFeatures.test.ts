// whoami's `features` (routes/cliFeatures.ts): each is its flag for the person,
// and a person termag doesn't know has every feature off.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ users: ['alice'], on: new Set<string>() }));
vi.mock('../db', () => ({
  prisma: { user: { findUnique: async ({ where }: { where: { id: string } }) => (h.users.includes(where.id) ? { id: where.id } : null) } },
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: async (flag: string) => h.on.has(flag) }));
vi.mock('../services/automations/scheduler', () => ({ AUTOMATIONS_FLAG: 'automations-enabled' }));

const { cliFeaturesFor } = await import('./cliFeatures');
const user = (id: string) => ({ id, googleEmail: `${id}@x`, unixUsername: id, displayName: id });

beforeEach(() => { h.on = new Set(); });

describe('cliFeaturesFor', () => {
  it('says each feature where its flag is on for the person', async () => {
    expect(await cliFeaturesFor(user('alice'))).toEqual({ automations: false, liveChat: false, threadSessions: false, macThreads: false, agentsPanel: false, contextBreakdown: false, userProjects: false, projectFiles: false, usageSpend: false, sessionSpend: false });
    h.on = new Set(['desktop-live-chat-enabled']);
    expect(await cliFeaturesFor(user('alice'))).toEqual({ automations: false, liveChat: true, threadSessions: false, macThreads: false, agentsPanel: false, contextBreakdown: false, userProjects: false, projectFiles: false, usageSpend: false, sessionSpend: false });
    h.on = new Set(['automations-enabled']);
    expect(await cliFeaturesFor(user('alice'))).toEqual({ automations: true, liveChat: false, threadSessions: false, macThreads: false, agentsPanel: false, contextBreakdown: false, userProjects: false, projectFiles: false, usageSpend: false, sessionSpend: false });
    h.on = new Set(['desktop-thread-sessions-enabled']);
    expect(await cliFeaturesFor(user('alice'))).toEqual({ automations: false, liveChat: false, threadSessions: true, macThreads: false, agentsPanel: false, contextBreakdown: false, userProjects: false, projectFiles: false, usageSpend: false, sessionSpend: false });
    h.on = new Set(['desktop-mac-threads-enabled']);
    expect(await cliFeaturesFor(user('alice'))).toEqual({ automations: false, liveChat: false, threadSessions: false, macThreads: true, agentsPanel: false, contextBreakdown: false, userProjects: false, projectFiles: false, usageSpend: false, sessionSpend: false });
    h.on = new Set(['chat-agents-panel-enabled']);
    expect(await cliFeaturesFor(user('alice'))).toEqual({ automations: false, liveChat: false, threadSessions: false, macThreads: false, agentsPanel: true, contextBreakdown: false, userProjects: false, projectFiles: false, usageSpend: false, sessionSpend: false });
    h.on = new Set(['chat-context-breakdown-enabled']);
    expect(await cliFeaturesFor(user('alice'))).toEqual({ automations: false, liveChat: false, threadSessions: false, macThreads: false, agentsPanel: false, contextBreakdown: true, userProjects: false, projectFiles: false, usageSpend: false, sessionSpend: false });
    h.on = new Set(['user-projects-enabled']);
    expect(await cliFeaturesFor(user('alice'))).toMatchObject({ userProjects: true, projectFiles: false });
    h.on = new Set(['usage-spend-enabled']);
    expect(await cliFeaturesFor(user('alice'))).toMatchObject({ usageSpend: true, sessionSpend: false });
    h.on = new Set(['session-spend-enabled']);
    expect(await cliFeaturesFor(user('alice'))).toMatchObject({ usageSpend: false, sessionSpend: true });
  });

  it('has Project files on only with the project record on too, as the server gates it', async () => {
    h.on = new Set(['project-files-enabled']);
    expect(await cliFeaturesFor(user('alice'))).toMatchObject({ userProjects: false, projectFiles: false, usageSpend: false, sessionSpend: false });
    h.on = new Set(['project-files-enabled', 'user-projects-enabled']);
    expect(await cliFeaturesFor(user('alice'))).toMatchObject({ userProjects: true, projectFiles: true });
  });


  it('has everything off for a person termag has no row for', async () => {
    h.on = new Set(['desktop-live-chat-enabled', 'automations-enabled', 'desktop-thread-sessions-enabled', 'desktop-mac-threads-enabled', 'chat-agents-panel-enabled', 'chat-context-breakdown-enabled', 'user-projects-enabled', 'project-files-enabled', 'usage-spend-enabled', 'session-spend-enabled']);
    expect(await cliFeaturesFor(user('ghost'))).toEqual({ automations: false, liveChat: false, threadSessions: false, macThreads: false, agentsPanel: false, contextBreakdown: false, userProjects: false, projectFiles: false, usageSpend: false, sessionSpend: false });
  });
});
