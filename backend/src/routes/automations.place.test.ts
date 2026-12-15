// Where an automation lives: the route reads its project and notes only under automations-rework-enabled.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ld = vi.hoisted(() => ({ on: new Set<string>() }));
vi.mock('../db', () => ({ prisma: {} }));
vi.mock('../middleware/auth', () => ({ requireAuth: () => {} }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async (key: string) => ld.on.has(key)), jsonVariation: async () => null }));
vi.mock('../services/automations/projectPlace', () => ({ resolvePlace: vi.fn(async () => ({ ok: true, userProjectId: 'up1', spaceName: 'me-termag-files' })) }));

const { placeFor } = await import('./automations');
const { resolvePlace } = await import('../services/automations/projectPlace');
const user = { id: 'u1' } as unknown as Express.User;
const box = { id: 'b1', name: 'dev-box', kind: 'ec2' };

beforeEach(() => { ld.on = new Set(); vi.mocked(resolvePlace).mockClear(); });

describe('placeFor', () => {
  it('ignores a project and notes with the flag off, as an older orchestrator does', async () => {
    const body: Record<string, unknown> = { userProjectId: 'up1', notes: 'project' };
    expect(await placeFor(user, box, body, null)).toEqual({ ok: true });
    expect(resolvePlace).not.toHaveBeenCalled();
    expect(body).not.toHaveProperty('spaceName');
  });

  it("resolves them with the flag on for the owner and box, and puts the notes' space on the request", async () => {
    ld.on.add('automations-rework-enabled');
    const body: Record<string, unknown> = { userProjectId: 'up1', notes: 'project' };
    expect(await placeFor(user, box, body, null)).toEqual({ ok: true, userProjectId: 'up1', spaceName: 'me-termag-files' });
    expect(body.spaceName).toBe('me-termag-files');
  });

  it('reads no flag for a request that names neither', async () => {
    expect(await placeFor(user, box, { prompt: 'x' }, null)).toEqual({ ok: true });
    expect(resolvePlace).not.toHaveBeenCalled();
  });
});
