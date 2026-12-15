// The project list's `checkout` (services/chatGitState.ts): each repository's branch or detached
// HEAD at the chat's last turn end, which the branch line shows over Workstream.branch, the
// branch the session was created on. The stored record's other fields never reach the browser.
import { describe, expect, it, vi } from 'vitest';

const SHA = 'c55c59f8'.padEnd(40, '0');
const db = vi.hoisted(() => ({
  prisma: {
    project: { findMany: vi.fn() },
    projectShare: { findMany: vi.fn(async () => []) },
    workTimeEntry: { groupBy: vi.fn(async () => []) },
    spaceBox: { findMany: vi.fn(async () => []) },
    workstream: { updateMany: vi.fn(async () => ({ count: 0 })) },
  },
}));
vi.mock('../db', () => ({ prisma: db.prisma }));

import { listProjectsFor } from './projects';

describe('listProjectsFor: checkout', () => {
  it('lists the live checkout, and only it, and nothing before one was recorded', async () => {
    const checkout = [
      { repo: 'termag', branch: null, head: SHA, base: 'main', aheadOfBase: 0 },
      { repo: 'termag-desktop', branch: 'feat', head: SHA, base: 'main', aheadOfBase: 3 },
    ];
    const fixed = { spaceId: null, spaceFixedAt: new Date(1) };
    db.prisma.project.findMany.mockResolvedValue([{
      id: 'p1', name: 'termy', instanceId: 'box1', user: { unixUsername: 'u' }, workflows: [], repos: [],
      workstreams: [
        { id: 'w1', name: 'hello', branch: 'hello', ...fixed, _count: { chatTranscripts: 1 },
          chatTranscripts: [{ gitState: { at: 'x', branch: null, upstream: 'origin/secret', uncommitted: 4, checkout } }] },
        { id: 'w2', name: 'main', branch: 'main', ...fixed, _count: { chatTranscripts: 0 }, chatTranscripts: [] },
      ],
    }]);
    const [p] = await listProjectsFor('u1');
    const [w1, w2] = p.workstreams as unknown as Record<string, unknown>[];
    expect(w1.checkout).toEqual(checkout);
    expect(w1.branch).toBe('hello');
    expect(JSON.stringify(p)).not.toMatch(/secret|uncommitted|gitState|chatTranscripts/);
    expect(w2).not.toHaveProperty('checkout');
    const include = (db.prisma.project.findMany.mock.calls[0] as unknown as [{ include: { workstreams: { include: Record<string, unknown> } } }])[0]
      .include.workstreams.include;
    expect(include.chatTranscripts).toMatchObject({ where: { current: true }, select: { gitState: true }, take: 1 });
  });
});
