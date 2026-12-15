/**
 * previewAdoptionReport against a real Postgres: the SQL behind /admin/previews.
 * The no-double-count cases: a person who made several kinds of share is one
 * sharer; a PR link shared twice is two shares of one PR; a preview link's
 * renew is a renewal, not a second link; an audience with no link is no share;
 * the owner's own looks are not opens; a revoke is an end.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as usageQueries.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_preview_adoption_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_preview_adoption_${process.pid}$1`); });

const NOW = new Date('2026-11-17T12:00:00Z');
const t = (s: string) => new Date(`2026-${s}Z`);
const H = 3_600_000;

describe.skipIf(!adminUrl)('preview adoption against Postgres', () => {
  let prisma: typeof import('../../db').prisma;
  let report: import('./previewAdoption').PreviewAdoptionReport;

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    // A non-UTC database timezone: the trend's buckets must still be UTC days.
    await admin.query(`ALTER DATABASE ${dbName} SET timezone TO 'America/Los_Angeles'`);
    await admin.end();
    const push = spawnSync(join(__dirname, '../../../node_modules/.bin/prisma'), ['db', 'push', '--skip-generate', '--accept-data-loss'],
      { cwd: join(__dirname, '../../..'), env: { ...process.env, DATABASE_URL: dbUrl }, encoding: 'utf8' });
    if (push.status !== 0) throw new Error(`db push failed: ${push.stderr}`);
    ({ prisma } = await import('../../db'));
    const { previewAdoptionReport } = await import('./previewAdoption');
    const { parseRange } = await import('./range');
    const range = parseRange({ range: '7d' }, NOW) as import('./range').Range;

    for (const id of ['ana', 'ben', 'cy', 'dee', 'eve']) {
      await prisma.user.create({ data: { id, googleId: `g-${id}`, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id.toUpperCase() } });
    }
    // Active in the range: ana by agent time, ben and cy by tokens. dee and eve are not.
    await prisma.workTimeEntry.create({ data: { username: 'ana', project: 'web', provider: 'claude', date: '2026-11-15', totalMs: 600_000 } });
    // cy has reasoning tokens only, which still makes cy active (as on Spend).
    for (const [userId, input, reasoning] of [['ben', 10n, 0n], ['cy', 0n, 10n]] as const) {
      await prisma.tokenUsageDay.create({ data: { userId, hostKey: 'box', provider: 'claude', date: '2026-11-15', sourceKey: 'd', scannedAt: NOW, input, output: 0n, cacheRead: 0n, cacheCreate: 0n, reasoning, calls: 1 } });
    }
    await prisma.project.create({ data: { id: 'p1', name: 'web', userId: 'ana' } });
    await prisma.project.create({ data: { id: 'p2', name: 'api', userId: 'ben' } });
    await prisma.project.create({ data: { id: 'p3', name: 'old', userId: 'dee', archived: true } });
    await prisma.previewShareSettings.create({ data: { projectId: 'p1', prLinksEnabled: true } });
    await prisma.previewShareSettings.create({ data: { projectId: 'p2', prLinksEnabled: false } });
    await prisma.previewShareSettings.create({ data: { projectId: 'p3', prLinksEnabled: true } }); // archived: not counted

    const share = (id: string, over: Record<string, unknown>) => prisma.previewShare.create({
      data: { id, projectId: 'p1', ownerId: 'ana', audience: 'user', originRecipe: { kind: 'webapp-dev-stack' }, expiresAt: new Date(NOW.getTime() + 24 * H), ...over } as never,
    });
    const ev = (shareId: string, kind: string, at: Date, over: Record<string, unknown> = {}) =>
      prisma.previewShareEvent.create({ data: { shareId, kind, at, ...over } as never });

    // ana: a per-person share, an open link and the same PR shared twice (one sharer, four shares, one PR).
    await share('s1', { granteeId: 'cy', createdAt: t('11-15T10:00:00') });
    await ev('s1', 'opened', t('11-15T10:05:00'), { actorId: 'ana' }); // the owner's own look
    await ev('s1', 'opened', t('11-15T10:30:00'), { actorId: 'cy' });
    await ev('s1', 'opened', t('11-15T11:00:00'), { actorId: 'cy' });
    await share('s2', { audience: 'link', linkTokenHash: 'hash-s2', createdAt: t('11-16T08:00:00') });
    // Just after midnight UTC on the range's first day: still the previous day in Los Angeles.
    await share('s3', { audience: 'link', prRepo: 'Acme/Web', prNumber: 7, linkTokenHash: 'hash-s3', createdAt: t('11-11T01:00:00'), endedAt: t('11-12T01:00:00'), endedReason: 'expired' });
    await ev('s3', 'opened', t('11-11T03:00:00'), { actorId: 'eve' });
    await ev('s3', 'ended', t('11-12T01:00:00'), { reason: 'expired' });
    await share('s4', { audience: 'link', prRepo: 'acme/web', prNumber: 7, linkTokenHash: 'hash-s4', createdAt: t('11-14T09:00:00') });
    await ev('s4', 'opened', t('11-14T10:00:00'), { actorId: 'cy' });
    await ev('s4', 'refused', t('11-14T10:10:00'), { actorId: 'eve', reason: 'guest-stack: the dev stack is down' });
    await ev('s4', 'refused', t('11-14T10:11:00'), { actorId: 'eve', reason: 'checkout-moved' });
    await ev('s4', 'blocked-origin', t('11-14T10:12:00'), { detail: { origin: 'https://evil.example' } });
    await ev('s4', 'blocked-origin', t('11-14T10:13:00'), { detail: { origin: 'https://evil.example' } });
    await ev('s4', 'woke', t('11-14T10:20:00'), { actorId: 'cy' });
    // dee, not active: a share on an archived project, revoked.
    await share('s5', { projectId: 'p3', ownerId: 'dee', granteeId: 'eve', createdAt: t('11-13T09:00:00'), revokedAt: t('11-13T12:00:00'), endedAt: t('11-13T12:00:00'), endedReason: 'revoked' });
    await ev('s5', 'revoked', t('11-13T12:00:00'), { actorId: 'dee' });
    // ben: an old share opened in the range (an open and a viewer, not a share of the range), and one in the prior week.
    await share('s0', { projectId: 'p2', ownerId: 'ben', granteeId: 'cy', createdAt: t('10-01T09:00:00') });
    await ev('s0', 'opened', t('11-15T12:00:00'), { actorId: 'cy' });
    await share('sp', { projectId: 'p2', ownerId: 'ben', granteeId: 'cy', createdAt: t('11-08T09:00:00') });

    // ben: a preview link, renewed once (a renewal, not a new link), extended, opened by eve and by ben himself.
    await prisma.previewAudience.create({ data: { id: 'a1', projectId: 'p2', ownerId: 'ben', kind: 'link', expiresAt: new Date(NOW.getTime() + 24 * H), createdAt: t('11-15T09:00:00') } });
    await prisma.previewLink.create({ data: { id: 'l1', audienceId: 'a1', name: 'demo', port: 3000, linkTokenHash: 'hash-l1', createdAt: t('11-15T09:00:00') } });
    const aev = (kind: string, at: Date, over: Record<string, unknown> = {}) =>
      prisma.previewAudienceEvent.create({ data: { audienceId: 'a1', kind, at, deliveryKind: 'link', deliveryId: 'l1', ...over } as never });
    await aev('created', t('11-15T09:00:00'), { actorId: 'ben', detail: { port: 3000, audience: 'link' } });
    await aev('created', t('11-16T09:00:00'), { actorId: 'ben', detail: { renewed: true, port: 3000, audience: 'link' } });
    await aev('opened', t('11-15T09:10:00'), { actorId: 'eve' });
    await aev('opened', t('11-15T09:20:00'), { actorId: 'ben' });
    await aev('extended', t('11-16T10:00:00'), { actorId: 'ben' });
    await aev('refused', t('11-16T11:00:00'), { actorId: 'dee', reason: 'not-allowed' });
    // An audience with no link is no preview link.
    await prisma.previewAudience.create({ data: { id: 'a2', projectId: 'p2', ownerId: 'eve', kind: 'people', expiresAt: NOW, createdAt: t('11-15T09:00:00') } });

    report = await previewAdoptionReport(range, NOW);
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    if (!adminUrl) return;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('counts each sharer, project and PR once, across kinds', () => {
    expect(report.adoption).toEqual({
      sharers: 3, priorSharers: 1, activeUsers: 3, activeSharers: 2, registeredUsers: 5,
      projectsWithShares: 3, projectsPrLinksOn: 1, projectsWithPrLinks: 1,
      allTime: { sharers: 3, shares: 8 },
    });
    expect(report.priorShares).toBe(1);
    const { all, person, open, pr, preview } = report.byKind;
    expect([all.shares, person.shares, open.shares, pr.shares, preview.shares]).toEqual([6, 2, 1, 2, 1]);
    expect(all.sharers).toBe(3);
    expect(pr.prs).toBe(1);
    expect(all.prs).toBe(1);
  });

  it('opens leave out the owner; opened-at-least-once and time to first open follow the range\'s shares', () => {
    const { all, person, preview, open } = report.byKind;
    expect(all.opened).toBe(4);
    expect(all.opens).toBe(5);
    expect(all.medianFirstOpenSec).toBe(2700); // 10 min, 30 min, 1 h, 2 h
    expect(person.medianFirstOpenSec).toBe(1800);
    expect(preview.medianFirstOpenSec).toBe(600);
    expect(open.medianFirstOpenSec).toBeNull();
    expect(report.reach.opens).toBe(6); // the old share's open is in the range too
    expect(report.reach.ownerOpens).toBe(2);
    expect(report.reach.viewers).toBe(2);
    expect(report.reach.viewersByKind).toEqual({ person: 1, open: 0, pr: 2, preview: 1 });
  });

  it('reads a renew as a renewal, and a revoke as an end', () => {
    expect(report.reach).toMatchObject({ renewals: 1, extensions: 1, wakes: 1, revocations: 1 });
    expect(report.reach.ends).toEqual([{ key: 'expired', source: 'share', n: 1 }, { key: 'revoked', source: 'share', n: 1 }]);
  });

  it('groups refusals by reason and blocked origins by origin', () => {
    expect(report.friction.refused).toEqual([
      { key: 'checkout-moved', source: 'share', n: 1 }, { key: 'guest-stack', source: 'share', n: 1 }, { key: 'not-allowed', source: 'link', n: 1 },
    ]);
    expect(report.friction.blockedOrigins).toEqual([{ origin: 'https://evil.example', n: 2 }]);
    expect(report.friction.blockedTotal).toBe(2);
  });

  it('a trend by day and kind, every day of the range', () => {
    expect(report.range.bucket).toBe('day');
    expect(report.trend.map(p => p.bucket)).toEqual(['2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15', '2026-11-16', '2026-11-17']);
    expect(report.trend.find(p => p.bucket === '2026-11-11')).toEqual({ bucket: '2026-11-11', person: 0, open: 0, pr: 1, preview: 0 });
    expect(report.trend.find(p => p.bucket === '2026-11-15')).toEqual({ bucket: '2026-11-15', person: 1, open: 0, pr: 0, preview: 1 });
    expect(report.trend.reduce((a, p) => a + p.person + p.open + p.pr + p.preview, 0)).toBe(6);
  });

  it('groups by the viewer’s day and excludes shares later than the cutoff', async () => {
    const { previewAdoptionReport } = await import('./previewAdoption');
    const { parseRange } = await import('./range');
    const cutoff = t('11-11T02:00:00');
    const range = parseRange({ range: 'today', tz: 'America/Los_Angeles' }, cutoff);
    if ('error' in range) throw new Error(range.error);
    const local = await previewAdoptionReport(range, cutoff);
    expect(local.trend).toEqual([{ bucket: '2026-11-10', person: 0, open: 0, pr: 1, preview: 0 }]);
    expect(local.reach.opens).toBe(0);
    expect(local.recent.map(r => r.id)).toEqual(['s3']);
  });

  it('top sharers and projects, and recent shares newest first', () => {
    expect(report.topSharers[0]).toMatchObject({ userId: 'ana', shares: 4, person: 1, open: 1, pr: 2, preview: 0, projects: 1, opens: 4, opened: 3, viewers: 2 });
    expect(report.topSharers.map(s => s.userId)).toEqual(['ana', 'ben', 'dee']);
    expect(report.topProjects.map(p => [p.projectId, p.shares, p.prLinksEnabled])).toEqual([['p1', 4, true], ['p2', 1, false], ['p3', 1, true]]);
    expect(report.topProjects[0]).toMatchObject({ name: 'web', owner: 'ana', viewers: 2, sharers: 1 });
    expect(report.recent.map(r => r.id)).toEqual(['s2', 's1', 'a1', 's4', 's5', 's3']);
    expect(report.recent.find(r => r.id === 'a1')).toMatchObject({ kind: 'preview', linkName: 'demo', linkAudience: 'link', opens: 1, viewers: 1, firstOpenAt: '2026-11-15T09:10:00.000Z' });
    expect(report.recent.find(r => r.id === 's4')).toMatchObject({ kind: 'pr', pr: 'acme/web#7' });
  });

  it('never carries a token or its hash', () => {
    const text = JSON.stringify(report);
    expect(text).not.toMatch(/hash-|token/i);
  });
});
