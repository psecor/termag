/**
 * A process's hidden automation and its checkout (backing.ts ensure) against a real Postgres: which of the creator's
 * checkouts a step may run in, and when it is refused. The project create (routes/projects.ts createProjectFor) is
 * faked: it makes the row, and records what it was asked.
 *
 *   - a multi-repo checkout is refused with a reason a person can act on, never cloned as an empty checkout;
 *   - the checkout is made on a parked box too, which the create wakes (wakesParkedBox);
 *   - a creator who left the process's project gets no run, new or on the automation it already has;
 *   - the hidden automation belongs to the process's project, so the scheduler's membership check covers its runs.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts). Skipped without it. Each run creates and
 * drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';
import type { StepProcess } from './attempts';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_backing_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_backing_${process.pid}$1`); });

const created = vi.hoisted(() => [] as { input: Record<string, unknown>; opts: Record<string, unknown> | undefined }[]);
vi.mock('../../routes/projects', () => ({
  createProjectFor: vi.fn(async (user: { id: string }, input: Record<string, unknown>, opts?: Record<string, unknown>) => {
    created.push({ input, opts });
    const { prisma } = await import('../../db');
    const row = await prisma.project.create({ data: { name: input.name as string, userId: user.id, instanceId: input.instanceId as string, kind: 'automation', repoUrl: (input.repoUrl as string | null) ?? null, chatTrustedAt: input.chatTrusted === true ? new Date() : null } });
    return { status: 201, body: { id: row.id } };
  }),
}));
vi.mock('../agentRegistry', () => ({ sendForProject: vi.fn(async () => ({ ok: true })) }));
vi.mock('../automations/scheduler', () => ({ decideRunNow: vi.fn(async () => undefined) }));
vi.mock('../automations/notices', () => ({ finishRunWithEvent: vi.fn(async () => 0) }));
vi.mock('../runLedger/store', () => ({ ledgerWritesSettled: vi.fn(async () => undefined) }));

describe.skipIf(!adminUrl)("a process's checkout, against Postgres", () => {
  let prisma: typeof import('../../db').prisma;
  let runs: typeof import('./backing').prismaRunPath;
  let untrustedCheckoutMessage: typeof import('./backing').untrustedCheckoutMessage;

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const push = spawnSync(join(__dirname, '../../../node_modules/.bin/prisma'), ['db', 'push', '--skip-generate', '--accept-data-loss'],
      { cwd: join(__dirname, '../../..'), env: { ...process.env, DATABASE_URL: dbUrl }, encoding: 'utf8' });
    if (push.status !== 0) throw new Error(`db push failed: ${push.stderr}`);
    ({ prisma } = await import('../../db'));
    ({ prismaRunPath: runs, untrustedCheckoutMessage } = await import('./backing'));
    for (const u of ['u1', 'u2']) await prisma.user.create({ data: { id: u, googleId: `g-${u}`, googleEmail: `${u}@example.com`, unixUsername: u, displayName: u } });
    await prisma.instance.create({ data: { id: 'box1', name: 'box1', userId: 'u1', status: 'ready', kind: 'ec2' } });
    await prisma.instance.create({ data: { id: 'box2', name: 'box2', userId: 'u1', status: 'hibernated', kind: 'ec2' } });
    // up1: u1's own project (no member rows: its creator is its owner). up2: u2's team project u1 has left.
    await prisma.userProject.create({ data: { id: 'up1', userId: 'u1', name: 'shop', nameKey: 'shop', repoSetKey: 'shop' } });
    await prisma.userProject.create({ data: { id: 'up2', userId: 'u2', name: 'team', nameKey: 'team', repoSetKey: 'team', members: { create: [{ userId: 'u2', role: 'owner', name: 'team', nameKey: 'team', addedById: 'u2' }] } } });
    // The processes alone: their space doesn't matter to ensure.
    const db = new Client({ connectionString: dbUrl });
    await db.connect();
    await db.query('SET session_replication_role = replica');
    for (const [id, up] of [['ap1', 'up1'], ['ap2', 'up2']]) {
      await db.query(`INSERT INTO agent_processes (id, "userProjectId", "spaceId", slug, "engineKey", "tenantId", "createdById", "updatedAt") VALUES ($1, $2, 's1', $1, 'ap_' || $1, $2, 'u1', now())`, [id, up]);
    }
    await db.end();
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  beforeEach(async () => {
    created.length = 0;
    await prisma.agentProcess.updateMany({ data: { automationId: null } });
    await prisma.automation.deleteMany({});
    await prisma.project.deleteMany({});
  });

  const proc = (id: 'ap1' | 'ap2'): StepProcess => ({ id, slug: id, spaceId: 's1', engineKey: `ap_${id}`, tenantId: id === 'ap1' ? 'up1' : 'up2', createdById: 'u1', identity: 'owner', suspendedAt: null });
  const checkout = (id: string, up: string, instanceId: string, layout: 'repo' | 'workspace', trusted = true) => prisma.project.create({
    data: { id, name: id, userId: 'u1', userProjectId: up, instanceId, kind: 'normal', layout, repoUrl: layout === 'repo' ? 'https://github.com/x/shop' : null, chatTrustedAt: trusted ? new Date() : null },
  });

  it("refuses a multi-repo checkout with a reason, rather than running the step in an empty one", async () => {
    await checkout('c-ws', 'up1', 'box1', 'workspace');
    await expect(runs.ensureAutomation(proc('ap1'))).rejects.toMatchObject({ message: expect.stringMatching(/several repositories/), retryable: false });
    expect(created).toEqual([]);
    // A single-repository checkout of it is used.
    await checkout('c-repo', 'up1', 'box1', 'repo');
    await runs.ensureAutomation(proc('ap1'));
    expect(created).toHaveLength(1);
    expect(created[0].input).toMatchObject({ repoUrl: 'https://github.com/x/shop', kind: 'automation' });
  });

  it('makes the checkout on a parked box, which the create wakes', async () => {
    await checkout('c-parked', 'up1', 'box2', 'repo');
    const made = await runs.ensureAutomation(proc('ap1'));
    expect(made.instanceId).toBe('box2');
    expect(created[0].opts).toMatchObject({ wakesParkedBox: true });
  });

  it('makes no clone of an untrusted checkout, and a trusted clone of a trusted one', async () => {
    await checkout('c-untrusted', 'up1', 'box1', 'repo', false);
    await expect(runs.ensureAutomation(proc('ap1'))).rejects.toMatchObject({ message: expect.stringMatching(/^trust u1's checkout c-untrusted of shop to run agent steps/), retryable: false, exact: true });
    expect(created).toEqual([]);
    await prisma.project.update({ where: { id: 'c-untrusted' }, data: { chatTrustedAt: new Date() } });
    await runs.ensureAutomation(proc('ap1'));
    expect(created).toHaveLength(1);
    expect(created[0].input).toMatchObject({ chatTrusted: true });
  });

  it('refuses steps in the clone it has once the creator stops trusting the checkout, and runs them again in it once trusted', async () => {
    await checkout('c-repo', 'up1', 'box1', 'repo');
    const { automationId, projectId } = await runs.ensureAutomation(proc('ap1'));
    await prisma.project.update({ where: { id: 'c-repo' }, data: { chatTrustedAt: null } });
    await expect(runs.ensureAutomation(proc('ap1'))).rejects.toMatchObject({ message: expect.stringMatching(/^trust u1's checkout c-repo of shop/), retryable: false });
    expect((await prisma.project.findUniqueOrThrow({ where: { id: projectId } })).chatTrustedAt).toBeNull();
    await prisma.project.update({ where: { id: 'c-repo' }, data: { chatTrustedAt: new Date() } });
    expect(await runs.ensureAutomation(proc('ap1'))).toMatchObject({ automationId, projectId });
    expect((await prisma.project.findUniqueOrThrow({ where: { id: projectId } })).chatTrustedAt).not.toBeNull();
    expect(created).toHaveLength(1);
  });

  it("trusts the clone only for the repository and box it was cloned from, not for the creator's newest checkout", async () => {
    await checkout('c-shop', 'up1', 'box1', 'repo');
    const { projectId } = await runs.ensureAutomation(proc('ap1'));
    await prisma.project.update({ where: { id: 'c-shop' }, data: { chatTrustedAt: null } });
    // A newer, trusted checkout of another repository, and of the same one on another box.
    await prisma.project.create({ data: { id: 'c-other', name: 'c-other', userId: 'u1', userProjectId: 'up1', instanceId: 'box1', kind: 'normal', repoUrl: 'https://github.com/x/other', chatTrustedAt: new Date() } });
    await prisma.project.create({ data: { id: 'c-box2', name: 'c-box2', userId: 'u1', userProjectId: 'up1', instanceId: 'box2', kind: 'normal', repoUrl: 'https://github.com/x/shop', chatTrustedAt: new Date() } });
    await expect(runs.ensureAutomation(proc('ap1'))).rejects.toMatchObject({ message: expect.stringMatching(/checkout c-shop of shop/) });
    expect((await prisma.project.findUniqueOrThrow({ where: { id: projectId } })).chatTrustedAt).toBeNull();
    // The one it was cloned from, trusted while a newer untrusted checkout of another repository exists.
    await prisma.project.update({ where: { id: 'c-shop' }, data: { chatTrustedAt: new Date(), updatedAt: new Date(Date.now() - 60_000) } });
    await prisma.project.update({ where: { id: 'c-other' }, data: { chatTrustedAt: null } });
    await runs.ensureAutomation(proc('ap1'));
    expect((await prisma.project.findUniqueOrThrow({ where: { id: projectId } })).chatTrustedAt).not.toBeNull();
  });

  // The rule: the clone is trusted exactly while its creator has a trusted,
  // unarchived, single-repository checkout of the clone's repository on the clone's box; otherwise its steps are refused.
  describe('clone trust, as a table', () => {
    type Co = { id: string; repo?: string; box?: string; trusted?: boolean; user?: string; archived?: boolean; layout?: 'repo' | 'workspace'; age?: number };
    const add = (c: Co) => prisma.project.create({
      data: {
        id: c.id, name: c.id, userId: c.user ?? 'u1', userProjectId: 'up1', instanceId: c.box ?? 'box1', kind: 'normal', layout: c.layout ?? 'repo',
        repoUrl: (c.layout ?? 'repo') === 'repo' ? `https://github.com/x/${c.repo ?? 'shop'}` : null, chatTrustedAt: c.trusted ? new Date() : null,
        archived: c.archived ?? false, updatedAt: new Date(Date.now() - (c.age ?? 0) * 60_000),
      },
    });
    const trustOf = async (projectId: string) => (await prisma.project.findUniqueOrThrow({ where: { id: projectId } })).chatTrustedAt !== null;
    const untrust = (id: string) => async () => { await prisma.project.update({ where: { id }, data: { chatTrustedAt: null } }); };
    const refusal = (checkout: string | null) => ({ message: untrustedCheckoutMessage('u1', 'shop', checkout), retryable: false, exact: true });
    // `later` runs once a clone was made from `source`; `refused` names the checkout the incident says to trust.
    const rows: { name: string; source: Co[]; later?: () => Promise<void>; trusted: boolean; refused?: string | null }[] = [
      { name: 'made from an untrusted checkout: no clone, and the incident names it', source: [{ id: 'c1' }], trusted: false, refused: 'c1' },
      { name: 'made from a trusted checkout', source: [{ id: 'c1', trusted: true }], trusted: true },
      { name: 'made from the newest checkout, untrusted, beside an older trusted one of the same repository and box', source: [{ id: 'c1' }, { id: 'c0', trusted: true, age: 60 }], trusted: true },
      { name: 'the creator stops trusting the checkout it was made from', source: [{ id: 'c1', trusted: true }], later: untrust('c1'), trusted: false, refused: 'c1' },
      { name: 'then a trusted checkout of the same repository on its box appears', source: [{ id: 'c1', trusted: true }], later: async () => { await untrust('c1')(); await add({ id: 'c2', trusted: true, age: 60 }); }, trusted: true },
      { name: 'then a trusted checkout of another repository on its box', source: [{ id: 'c1', trusted: true }], later: async () => { await untrust('c1')(); await add({ id: 'c2', repo: 'other', trusted: true }); }, trusted: false, refused: 'c1' },
      { name: 'then a trusted checkout of the same repository on another box', source: [{ id: 'c1', trusted: true }], later: async () => { await untrust('c1')(); await add({ id: 'c2', box: 'box2', trusted: true }); }, trusted: false, refused: 'c1' },
      { name: "then another user's trusted checkout of the same repository on its box", source: [{ id: 'c1', trusted: true }], later: async () => { await untrust('c1')(); await add({ id: 'c2', user: 'u2', trusted: true }); }, trusted: false, refused: 'c1' },
      { name: 'then an archived trusted checkout of the same repository on its box', source: [{ id: 'c1', trusted: true }], later: async () => { await untrust('c1')(); await add({ id: 'c2', archived: true, trusted: true }); }, trusted: false, refused: 'c1' },
      { name: 'then the creator archives the checkout it was made from: no checkout to name', source: [{ id: 'c1', trusted: true }], later: async () => { await prisma.project.update({ where: { id: 'c1' }, data: { archived: true } }); await add({ id: 'c2', box: 'box2' }); }, trusted: false, refused: null },
      { name: 'then the same repository by another spelling (case, .git, trailing slash)', source: [{ id: 'c1', trusted: true }], later: async () => { await untrust('c1')(); await add({ id: 'c2', trusted: true }); await prisma.project.update({ where: { id: 'c2' }, data: { repoUrl: 'https://GitHub.com/x/shop.git/' } }); }, trusted: true },
    ];
    for (const row of rows) {
      it(row.name, async () => {
        for (const c of row.source) await add(c);
        if (!row.later) {
          if (row.refused !== undefined) {
            await expect(runs.ensureAutomation(proc('ap1'))).rejects.toMatchObject(refusal(row.refused));
            expect(created).toEqual([]);
            return;
          }
          const { projectId } = await runs.ensureAutomation(proc('ap1'));
          expect(await trustOf(projectId)).toBe(row.trusted);
          return;
        }
        const { projectId } = await runs.ensureAutomation(proc('ap1'));
        await row.later();
        if (row.refused !== undefined) await expect(runs.ensureAutomation(proc('ap1'))).rejects.toMatchObject(refusal(row.refused));
        else expect(await runs.ensureAutomation(proc('ap1'))).toMatchObject({ projectId });
        expect(await trustOf(projectId)).toBe(row.trusted);
      });
    }

    it('makes the clone once the checkout the incident named is trusted', async () => {
      await add({ id: 'c1' });
      await expect(runs.ensureAutomation(proc('ap1'))).rejects.toMatchObject(refusal('c1'));
      await prisma.project.update({ where: { id: 'c1' }, data: { chatTrustedAt: new Date() } });
      const { projectId } = await runs.ensureAutomation(proc('ap1'));
      expect(await trustOf(projectId)).toBe(true);
    });
  });

  it("puts the hidden automation in the process's project", async () => {
    await checkout('c-repo', 'up1', 'box1', 'repo');
    const { automationId } = await runs.ensureAutomation(proc('ap1'));
    expect(await prisma.automation.findUniqueOrThrow({ where: { id: automationId } })).toMatchObject({ userProjectId: 'up1', kind: 'process' });
  });

  it("gives a creator who left the process's project no run, on a new automation or the one it has", async () => {
    await checkout('c-team', 'up2', 'box1', 'repo');
    await expect(runs.ensureAutomation(proc('ap2'))).rejects.toMatchObject({ message: expect.stringMatching(/no longer a member/), retryable: false });
    expect(created).toEqual([]);
    // Made while they were a member: its box is live, and it is still refused.
    const project = await prisma.project.create({ data: { name: 'ap-ap2', userId: 'u1', instanceId: 'box1', kind: 'automation' } });
    const a = await prisma.automation.create({ data: { projectId: project.id, userId: 'u1', kind: 'process', prompt: 'steps', schedule: '0 0 31 2 *', timezone: 'UTC' } });
    await prisma.agentProcess.update({ where: { id: 'ap2' }, data: { automationId: a.id } });
    await expect(runs.ensureAutomation(proc('ap2'))).rejects.toMatchObject({ message: expect.stringMatching(/no longer a member/) });
  });
});
