import { beforeEach, describe, expect, it, vi } from 'vitest';

const flag = vi.hoisted(() => ({ on: false, calls: [] as unknown[][] }));
vi.mock('../services/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async (...args: unknown[]) => { flag.calls.push(args); return args[0] === 'github-broker-actions-logs-enabled' && flag.on; }),
}));

import { actionsLogUrl } from './githubAuthz';
import { verifyLogTicket } from '../services/githubActionsLogs';
import type { AuthzBox } from '../services/gatewayAuthz';

const box: AuthzBox = {
  userId: 'owner1', instanceId: 'inst1', managed: true,
  ld: { user: { id: 'owner1' } as never, box: { id: 'inst1' } as never },
};
const env = { AGENT_WS_URL: 'wss://app.termag.example/termag/ws/agent', SESSION_SECRET: 'test-secret' } as NodeJS.ProcessEnv;
const PATH = '/repos/o/r/actions/runs/9/logs';

describe('actionsLogUrl', () => {
  beforeEach(() => { flag.on = false; flag.calls = []; });

  it('is null while github-broker-actions-logs-enabled is off for the owner and box', async () => {
    expect(await actionsLogUrl(box, PATH, env)).toBeNull();
    expect(flag.calls).toEqual([['github-broker-actions-logs-enabled', box.ld!.user, false, box.ld!.box]]);
  });

  it('is null, without reading the flag, when boxes have no orchestrator URL', async () => {
    flag.on = true;
    expect(await actionsLogUrl(box, PATH, { SESSION_SECRET: 'x' } as NodeJS.ProcessEnv)).toBeNull();
    expect(await actionsLogUrl({ ...box, ld: undefined }, PATH, env)).toBeNull();
    expect(flag.calls).toEqual([]);
  });

  it('is null without SESSION_SECRET: a ticket is never signed with a fallback anyone could forge', async () => {
    flag.on = true;
    for (const secret of [undefined, '']) {
      expect(await actionsLogUrl(box, PATH, { AGENT_WS_URL: env.AGENT_WS_URL, SESSION_SECRET: secret } as NodeJS.ProcessEnv)).toBeNull();
    }
    expect(flag.calls).toEqual([]);
  });

  it('with the flag on, is a ticket on the URL boxes dial, for this box, owner and path', async () => {
    flag.on = true;
    const url = await actionsLogUrl(box, PATH, env);
    expect(url).toMatch(/^https:\/\/app\.termag\.example\/termag\/api\/cli\/v1\/github-broker\/actions-logs\/[^/]+$/);
    const ticket = decodeURIComponent(url!.split('/').pop()!);
    expect(verifyLogTicket(ticket, 'test-secret')).toMatchObject({ ok: true, ticket: { userId: 'owner1', instanceId: 'inst1', path: PATH } });
  });
});
