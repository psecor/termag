import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  instance: { findUnique: vi.fn() },
}));
const boolVariation = vi.hoisted(() => vi.fn());
vi.mock('../db', () => ({ prisma }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), boolVariation }));

const { codexPaneThreadResumeOn, CODEX_PANE_THREAD_FLAG } = await import('./codexPaneThreadFlag');

beforeEach(() => {
  vi.clearAllMocks();
  prisma.user.findUnique.mockResolvedValue({ id: 'u1', googleEmail: 'ada@example.com', displayName: null, unixUsername: 'ada' });
  prisma.instance.findUnique.mockResolvedValue({ id: 'box1', name: 'ada-box', kind: 'owned' });
});

describe('codexPaneThreadResumeOn', () => {
  it('reads codex-pane-thread-resume-enabled for the pane\'s owner and box, falling back off', async () => {
    boolVariation.mockResolvedValue(true);
    expect(await codexPaneThreadResumeOn('u1', 'box1')).toBe(true);
    expect(boolVariation).toHaveBeenCalledWith(
      CODEX_PANE_THREAD_FLAG,
      { id: 'u1', googleEmail: 'ada@example.com', displayName: '', unixUsername: 'ada', defaultAgentProvider: '' },
      false,
      { id: 'box1', name: 'ada-box', kind: 'owned' },
    );
    expect(CODEX_PANE_THREAD_FLAG).toBe('codex-pane-thread-resume-enabled');
  });

  it('is off for an unknown user, and when a read fails', async () => {
    prisma.user.findUnique.mockResolvedValueOnce(null);
    expect(await codexPaneThreadResumeOn('nobody', 'box1')).toBe(false);
    prisma.user.findUnique.mockRejectedValueOnce(new Error('db down'));
    expect(await codexPaneThreadResumeOn('u1', 'box1')).toBe(false);
    boolVariation.mockRejectedValueOnce(new Error('ld down'));
    expect(await codexPaneThreadResumeOn('u1', null)).toBe(false);
  });
});
