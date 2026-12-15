// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PreviewAdoption, PreviewRecent } from '../../services/adminApi';

// The preview adoption tab (AdminPreviews.tsx): the headline numbers, the
// kinds, friction, the tables, and narrowing Recent shares to one sharer or project.
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));
// Recharts measures nothing in jsdom; the chart's data is the card's Data table.
vi.mock('recharts', async (orig) => {
  const real = await orig<typeof import('recharts')>();
  return { ...real, ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div className="chart">{children}</div> };
});
const NOW = Date.parse('2026-11-17T12:00:00Z');
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const stats = (o: Partial<PreviewAdoption['byKind']['all']> = {}) => ({ shares: 0, sharers: 0, projects: 0, prs: 0, opened: 0, opens: 0, medianFirstOpenSec: null, ...o });
const recent = (o: Partial<PreviewRecent>): PreviewRecent => ({
  id: 's1', kind: 'person', ownerId: 'u1', owner: 'ana', projectId: 'p1', project: 'web', pr: null, linkName: null, linkAudience: null,
  createdAt: iso(NOW - 2 * H), expiresAt: iso(NOW + 20 * H), endedAt: null, endReason: null, opens: 2, viewers: 1, firstOpenAt: iso(NOW - 2 * H + 30 * 60_000), ...o,
});
const REPORT: PreviewAdoption = {
  range: { id: '7d', since: '2026-11-11', until: '2026-11-17', bucket: 'day' },
  adoption: { sharers: 3, priorSharers: 2, activeUsers: 10, activeSharers: 2, registeredUsers: 14, projectsWithShares: 3, projectsPrLinksOn: 1, projectsWithPrLinks: 1, allTime: { sharers: 5, shares: 20 } },
  byKind: { all: stats({ shares: 4, sharers: 3, opened: 3, opens: 6, medianFirstOpenSec: 2700, prs: 1 }), person: stats({ shares: 2, opened: 2, opens: 4, medianFirstOpenSec: 1800 }), open: stats({ shares: 0 }), pr: stats({ shares: 1, prs: 1, opened: 1, opens: 2 }), preview: stats({ shares: 1 }) },
  priorShares: 2,
  trend: [{ bucket: '2026-11-15', person: 2, open: 0, pr: 1, preview: 1 }],
  reach: { opens: 7, ownerOpens: 2, viewers: 4, viewersByKind: { person: 2, open: 0, pr: 1, preview: 1 }, renewals: 1, wakes: 2, wakeAsks: 1, revocations: 1, viewerRemovals: 0, extensions: 3, ends: [{ key: 'expired', source: 'share', n: 2 }] },
  friction: { refused: [{ key: 'guest-stack', source: 'share', n: 3 }, { key: 'not-allowed', source: 'link', n: 1 }], blockedOrigins: [{ origin: 'https://cdn.example', n: 2 }], blockedTotal: 2 },
  topSharers: [
    { userId: 'u1', name: 'Ana', email: 'ana@example.com', shares: 3, person: 2, open: 0, pr: 1, preview: 0, projects: 1, opens: 6, opened: 3, viewers: 3, lastAt: iso(NOW - H) },
    { userId: 'u2', name: 'Ben', email: 'ben@example.com', shares: 1, person: 0, open: 0, pr: 0, preview: 1, projects: 1, opens: 0, opened: 0, viewers: 0, lastAt: iso(NOW - 3 * H) },
  ],
  topProjects: [{ projectId: 'p1', name: 'web', owner: 'ana', archived: false, prLinksEnabled: true, shares: 3, person: 2, open: 0, pr: 1, preview: 0, sharers: 1, opens: 6, viewers: 3, lastAt: iso(NOW - H) }],
  recent: [
    recent({}),
    recent({ id: 's2', kind: 'pr', pr: 'acme/web#7', createdAt: iso(NOW - H), firstOpenAt: iso(NOW - H + 5 * 60_000), endedAt: iso(NOW - 0.5 * H), endReason: 'merged' }),
    recent({ id: 'a1', kind: 'preview', ownerId: 'u2', owner: 'ben', projectId: 'p2', project: 'api', linkName: 'demo', linkAudience: 'link', opens: 0, viewers: 0, firstOpenAt: null, createdAt: iso(NOW - 3 * H) }),
  ],
  generatedAt: iso(NOW),
};
const api = vi.hoisted(() => ({ previews: vi.fn() }));
vi.mock('../../services/adminApi', async (orig) => ({ ...(await orig<typeof import('../../services/adminApi')>()), adminApi: api }));

import { AdminPreviews, fmtWait } from './AdminPreviews';

let root: Root;
let el: HTMLDivElement;
async function mount() {
  await act(async () => root.render(<MemoryRouter><AdminPreviews range="7d" now={NOW} /></MemoryRouter>));
}
beforeEach(() => {
  api.previews.mockReset();
  api.previews.mockImplementation(async () => REPORT);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

const card = (title: string) => [...el.querySelectorAll('section.dash-card')].find(s => s.querySelector('.dash-card-head span')?.textContent === title) as HTMLElement;
const rows = (title: string) => [...card(title).querySelectorAll('tbody tr')].map(tr => tr.textContent ?? '');

describe('the previews tab', () => {
  it('asks for the range and shows the headline numbers', async () => {
    await mount();
    expect(api.previews).toHaveBeenCalledWith('7d');
    const kpis = el.textContent ?? '';
    expect(kpis).toContain('People sharing');
    expect(kpis).toContain('Of active users20%2 of 10 active users');
    expect(kpis).toContain('Opened at least once');
    expect(kpis).toContain('3 of 4');
    expect(kpis).toContain('1 with PR links on');
    expect(kpis).toContain('45m');
  });

  it('splits the shares by kind, and lists refusals and blocked origins', async () => {
    await mount();
    const kinds = rows('By kind');
    expect(kinds[0]).toContain('per-person share');
    expect(kinds[0]).toContain('100% (2)');
    expect(kinds.map(r => r.split(/\d/)[0])).toEqual(['per-person share', 'open link', 'PR link', 'preview link']);
    expect(rows('Refused')[0]).toContain('guest-stack');
    expect(rows('Refused')[1]).toContain('preview link');
    expect(rows('Blocked origins')[0]).toContain('https://cdn.example');
    expect(card('Lifecycle').textContent).toContain('2 · 1 asked the owner to');
    expect(card('Lifecycle').textContent).toContain('2 expired');
  });

  it('lists recent shares, newest first, and narrows them to the sharer selected', async () => {
    await mount();
    let recentRows = rows('Recent shares');
    expect(recentRows).toHaveLength(3);
    expect(recentRows[0]).toContain('acme/web#7');
    expect(recentRows[0]).toContain('ended · merged');
    expect(recentRows[1]).toContain('after 30m');
    expect(recentRows[2]).toContain('demo');
    expect(recentRows[2]).toContain('never');
    const ben = [...card('Top sharers').querySelectorAll('tbody tr')].find(tr => tr.textContent?.includes('Ben'))!;
    await act(async () => { ben.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    recentRows = rows('Recent shares');
    expect(recentRows).toHaveLength(1);
    expect(recentRows[0]).toContain('demo');
    expect(card('Recent shares').textContent).toContain('by Ben');
  });

  it('carries no token anywhere it shows', async () => {
    await mount();
    expect(el.textContent).not.toMatch(/hash/i);
  });
});

describe('fmtWait', () => {
  it('seconds, minutes and hours, and a dash for none', () => {
    expect(fmtWait(null)).toBe('—');
    expect(fmtWait(42)).toBe('42s');
    expect(fmtWait(2700)).toBe('45m');
  });
});
