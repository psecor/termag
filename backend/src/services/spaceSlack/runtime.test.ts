import { describe, expect, it, vi } from 'vitest';

const port = vi.hoisted(() => vi.fn(async () => ({ projectId: 'p-orch' })));
vi.mock('./orchestratorPrisma', () => ({ enableOrchestratorPort: port }));
vi.mock('../../slack/app', () => ({ getSlackApp: () => null }));

describe('spaceSlackLinkDeps (review 4498709804)', () => {
  it('wires the orchestrator port, so a first link makes the project on the chosen box', async () => {
    const { spaceSlackLinkDeps } = await import('./runtime');
    const deps = spaceSlackLinkDeps();
    expect(deps.ensureOrchestratorProject).toBeTypeOf('function');
    const input = { spaceSlack: { id: 'ss1', spaceId: 'sp1', enabledById: 'u', runnerUserId: 'u', projectId: null, instanceId: 'b1', status: 'active', limits: null, disabledAt: null }, box: { existing: 'b1' } } as const;
    expect(await deps.ensureOrchestratorProject!(input as never)).toEqual({ projectId: 'p-orch' });
    expect(port).toHaveBeenCalledWith(input);
  });
});
