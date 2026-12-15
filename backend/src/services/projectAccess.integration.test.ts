/**
 * Team projects T9-3 against a real Postgres: the lookups and writes the other
 * routes make reach a team project by membership (services/projectAccess.ts).
 * A member's checkout joins their personal project for its repo set first,
 * then the team project, and an explicit pick wins; a create naming a team
 * project is any member's; its repositories are an editor's; an automation
 * in it is shared with its members and placed there by an editor; a session
 * move is an editor's; Slack finds it by the member's own name; an owner's
 * archive archives the other members' checkouts straight after, without
 * them listing, and tries again what won't archive.
 *
 * Needs TERMAG_TEST_PG_URL, a superuser URL (as db.integration.test.ts).
 * Skipped without it. Each run creates and drops its own database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { Client } from 'pg';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_project_access_${process.pid}`;
const dbUrl = adminUrl ? adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`) : '';
vi.hoisted(() => { if (process.env.TERMAG_TEST_PG_URL) process.env.DATABASE_URL = process.env.TERMAG_TEST_PG_URL.replace(/\/[^/?]*(\?|$)/, `/termag_project_access_${process.pid}$1`); });

vi.mock('./featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./featureFlags')>()),
  boolVariation: vi.fn(async () => true),
}));
// The archives a list sets off stand in for routes/chats.ts and routes/projects.ts: they talk to boxes.
// A chat archive that may power its box (no `powerBox: false`) stops it, as routes/chats.ts's does a box nothing else uses.
const stopped = vi.hoisted(() => [] as string[]);
vi.mock('../routes/chats', () => ({
  archiveChatFor: async (_u: unknown, id: string, opts: { powerBox?: boolean } = {}) => {
    const { prisma } = await import('../db');
    const p = await prisma.project.update({ where: { id }, data: { archived: true }, select: { instanceId: true } });
    if (opts.powerBox === false || !p.instanceId) return { status: 200, body: { archived: true, box: { action: null, reason: 'kept' } } };
    stopped.push(p.instanceId);
    return { status: 200, body: { archived: true, box: { action: 'stop', status: 'stopping' } } };
  },
}));
// A checkout id in `refused` won't archive (a turn that won't stop), as many times as it says.
const refused = vi.hoisted(() => new Map<string, number>());
// A checkout id in `gated` waits on its promise before it archives (a box that's slow to answer).
const gated = vi.hoisted(() => new Map<string, { entered: () => void; wait: Promise<void> }>());
vi.mock('../routes/projects', () => ({
  archiveOwnedProject: async (_u: unknown, id: string) => {
    const gate = gated.get(id);
    if (gate) { gate.entered(); await gate.wait; }
    const times = refused.get(id) ?? 0;
    if (times > 0) {
      refused.set(id, times - 1);
      return { status: 409, body: { error: 'A turn is still running' } };
    }
    const { prisma } = await import('../db');
    await prisma.project.update({ where: { id }, data: { archived: true } });
    return { status: 200, body: { ok: true } };
  },
}));
const pushed = vi.hoisted(() => [] as Array<[string, string]>);
vi.mock('./workspaceEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./workspaceEvents')>()),
  notifyWorkspaceChange: (userId: string, what: string) => { pushed.push([userId, what]); },
}));

const TERMAG = 'https://github.com/example-org/termag';
const T = 'up-team';

describe.skipIf(!adminUrl)('a team project reached by membership', () => {
  let prisma: typeof import('../db').prisma;
  let up: typeof import('./userProjects');
  let access: typeof import('./projectAccess');

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const push = spawnSync(join(__dirname, '../../node_modules/.bin/prisma'), ['db', 'push', '--skip-generate', '--accept-data-loss'],
      { cwd: join(__dirname, '../..'), env: { ...process.env, DATABASE_URL: dbUrl }, encoding: 'utf8' });
    if (push.status !== 0) throw new Error(`db push failed: ${push.stderr}`);
    ({ prisma } = await import('../db'));
    up = await import('./userProjects');
    access = await import('./projectAccess');
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  beforeEach(async () => {
    refused.clear();
    gated.clear();
    stopped.length = 0;
    pushed.length = 0;
    await prisma.$executeRawUnsafe('TRUNCATE "users", "user_projects", "spaces", "projects" CASCADE');
    for (const id of ['alice', 'eddie', 'vera', 'nora']) {
      await prisma.user.create({ data: { id, googleId: `g-${id}`, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id } });
    }
    await prisma.userProject.create({
      data: {
        id: T, userId: 'alice', name: 'Termag', nameKey: 'termag', repoSetKey: 'example-org/termag', origin: 'person', teamAt: new Date(),
        createdAt: new Date('2026-01-01'),
        repos: { create: [{ repoKey: 'example-org/termag', url: TERMAG, position: 0 }] },
        members: {
          create: [
            { userId: 'alice', role: 'owner', name: 'Termag', nameKey: 'termag', addedById: 'alice' },
            { userId: 'eddie', role: 'editor', name: 'Termag', nameKey: 'termag', addedById: 'alice' },
            { userId: 'vera', role: 'viewer', name: 'Team termag', nameKey: 'team termag', addedById: 'alice' },
          ],
        },
      },
    });
  });

  const checkout = (userId: string, id: string, repoUrl: string | null = TERMAG) =>
    prisma.project.create({ data: { id, userId, name: id, kind: 'normal', layout: 'repo', repoUrl } });
  const projectOf = async (id: string) => (await prisma.project.findUniqueOrThrow({ where: { id } })).userProjectId;

  it('reads a role from the member row, the creator of a project with no rows as owner, and no role otherwise', async () => {
    expect(await access.ownedProject('vera', T, 'viewer')).toMatchObject({ ok: true, project: { role: 'viewer', myName: 'Team termag', userId: 'alice' } });
    expect(await access.ownedProject('vera', T, 'editor')).toMatchObject({ ok: false, status: 403 });
    expect(await access.ownedProject('nora', T, 'viewer')).toMatchObject({ ok: false, status: 404 });
    expect(await access.ownedProject('nora', 'no-such', 'viewer')).toMatchObject({ ok: false, status: 404 });
    await prisma.userProject.create({ data: { id: 'up-old', userId: 'nora', name: 'Old', nameKey: 'old', repoSetKey: '' } });
    expect(await access.ownedProject('nora', 'up-old', 'owner')).toMatchObject({ ok: true, project: { role: 'owner' } });
    // The creator who left a team project has no role in it, though it's still `userId`'s.
    await prisma.userProjectMember.delete({ where: { userProjectId_userId: { userProjectId: T, userId: 'alice' } } });
    expect(await access.ownedProject('alice', T, 'viewer')).toMatchObject({ ok: false, status: 404 });
    expect(await prisma.userProject.count({ where: access.memberOf('eddie', 'editor') })).toBe(1);
    expect(await prisma.userProject.count({ where: access.memberOf('vera', 'editor') })).toBe(0);
  });

  it("joins a member's checkout to the team project for its set, unless they have a personal one; an explicit pick wins", async () => {
    await checkout('eddie', 'c1');
    expect(await up.attachCheckout('eddie', 'c1')).toBe(T);
    // A personal project of theirs for the same set comes first, though the team one is older.
    const mine = await up.createPersonUserProject('vera', { name: 'Mine', repoSetKey: 'example-org/termag', repos: [{ repoKey: 'example-org/termag', url: TERMAG, defaultBranch: null }] } as never);
    expect(mine.ok).toBe(true);
    const mineId = (mine as { id: string }).id;
    await checkout('vera', 'c2');
    expect(await up.attachCheckout('vera', 'c2')).toBe(mineId);
    await checkout('vera', 'c3');
    expect(await up.attachCheckout('vera', 'c3', T)).toBe(T);
    // A pick of a project they aren't in counts for nothing.
    await checkout('nora', 'c4');
    const joined = await up.attachCheckout('nora', 'c4', T);
    expect(joined).not.toBe(T);
    expect(await prisma.userProject.findUniqueOrThrow({ where: { id: joined! } })).toMatchObject({ userId: 'nora', teamAt: null });
    // The backfill's path too: an unattached checkout of a member's joins the team project.
    await checkout('eddie', 'c5');
    expect(await up.ensureUserProjects('eddie')).toEqual({ attached: 1, created: 0 });
    expect(await projectOf('c5')).toBe(T);
    // A pick of an archived team project by a member who isn't an owner leaves it archived, and their checkout joins a live project of theirs.
    await prisma.userProject.update({ where: { id: T }, data: { archivedAt: new Date() } });
    await checkout('eddie', 'c6');
    const away = await up.attachCheckout('eddie', 'c6', T);
    expect(away).not.toBe(T);
    expect(await prisma.userProject.findUniqueOrThrow({ where: { id: away! } })).toMatchObject({ userId: 'eddie', archivedAt: null, teamAt: null });
    expect((await prisma.userProject.findUniqueOrThrow({ where: { id: T } })).archivedAt).not.toBeNull();
    // An owner's pick brings it back.
    await checkout('alice', 'c7');
    expect(await up.attachCheckout('alice', 'c7', T)).toBe(T);
    expect((await prisma.userProject.findUniqueOrThrow({ where: { id: T } })).archivedAt).toBeNull();
  });

  it("never joins a creator who left a team project to it again, and names their new project around the name they still hold for it (Devin)", async () => {
    await prisma.userProjectMember.update({ where: { userProjectId_userId: { userProjectId: T, userId: 'eddie' } }, data: { role: 'owner' } });
    await prisma.userProjectMember.delete({ where: { userProjectId_userId: { userProjectId: T, userId: 'alice' } } });
    // The same repository set: the team project is the oldest match, and theirs no longer.
    await checkout('alice', 'c-same');
    const same = await up.attachCheckout('alice', 'c-same');
    expect(same).not.toBe(T);
    // Another repository called termag: its name is the team project's, which alice still holds (`(userId, nameKey)`).
    await checkout('alice', 'c-other', 'https://github.com/other-org/termag');
    const other = await up.attachCheckout('alice', 'c-other');
    expect(other).not.toBeNull();
    expect(other).not.toBe(T);
    const names = (await prisma.userProject.findMany({ where: { userId: 'alice', id: { not: T } }, orderBy: { createdAt: 'asc' } })).map(p => p.name);
    expect(names).toHaveLength(2);
    expect(names.every(n => n.toLowerCase() !== 'termag')).toBe(true);
    // And the backfill's path for a checkout left without a project.
    await checkout('alice', 'c-later', 'https://github.com/third-org/termag');
    expect(await up.ensureUserProjects('alice')).toMatchObject({ attached: 1, created: 1 });
  });

  it("changes a team project's repositories under every member's lock, so no member's checkout reads its old sets meanwhile", async () => {
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let locked!: () => void;
    const lockTaken = new Promise<void>(r => { locked = r; });
    // vera's attachCheckout, mid-way: her lock held.
    const attach = prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'user-projects:vera'}))`;
      locked();
      await held;
    });
    await lockTaken;
    let done = false;
    const add = up.addUserProjectRepo('eddie', T, { url: 'https://github.com/example-org/webapp' }).then(r => { done = true; return r; });
    await new Promise(r => setTimeout(r, 300));
    expect(done).toBe(false);
    release();
    await attach;
    expect(await add).toEqual({ ok: true });
  });

  it("lets any member name a team project for a new session, and only an editor change its repositories", async () => {
    expect(await up.checkRequestedUserProject('vera', T, [TERMAG])).toEqual({ ok: true, id: T });
    expect(await up.checkRequestedUserProject('nora', T, [TERMAG])).toMatchObject({ ok: false, status: 404 });
    expect(await up.addUserProjectRepo('vera', T, { url: 'https://github.com/example-org/webapp' })).toMatchObject({ ok: false, status: 403 });
    expect(await up.addUserProjectRepo('eddie', T, { url: 'https://github.com/example-org/webapp' })).toEqual({ ok: true });
    expect(await up.removeUserProjectRepo('vera', T, 'example-org/webapp')).toMatchObject({ ok: false, status: 403 });
    expect(await up.removeUserProjectRepo('nora', T, 'example-org/webapp')).toMatchObject({ ok: false, status: 404 });
    expect(await up.removeUserProjectRepo('eddie', T, 'example-org/webapp')).toEqual({ ok: true });
  });

  it("shares a team project's automations with its members, read only, and places one there only for an editor", async () => {
    const box = await prisma.instance.create({ data: { id: 'box-alice', name: 'box-alice', userId: 'alice', status: 'ready', kind: 'ec2' } });
    const home = await prisma.project.create({ data: { userId: 'alice', name: 'nightly', kind: 'automation', instanceId: box.id } });
    await prisma.automation.create({ data: { id: 'a1', projectId: home.id, userId: 'alice', prompt: 'p', userProjectId: T } });
    const { automationsFor, automationFor, automationView } = await import('./automations/store');
    expect((await automationsFor('vera')).map(a => a.id)).toEqual(['a1']);
    expect(await automationsFor('nora')).toEqual([]);
    const a = await automationFor('vera', 'a1');
    expect(a).not.toBeNull();
    expect(await automationFor('nora', 'a1')).toBeNull();
    expect(await automationView(a!, 'vera')).toMatchObject({ owner: false, userProjectId: T, userProjectName: 'Termag' });
    const { resolvePlace } = await import('./automations/projectPlace');
    expect(await resolvePlace('eddie', { userProjectId: T }, null)).toEqual({ ok: true, userProjectId: T });
    expect(await resolvePlace('vera', { userProjectId: T }, null)).toMatchObject({ ok: false, code: 'bad_project' });
  });

  it("shows every member a team project's automation runs, but its transcript and webhook payloads only to its creator and sharees", async () => {
    // Made while the project was still personal: once it's a team project, its members see it too.
    await prisma.userProject.update({ where: { id: T }, data: { teamAt: null } });
    const box = await prisma.instance.create({ data: { id: 'box-alice', name: 'box-alice', userId: 'alice', status: 'ready', kind: 'ec2' } });
    const home = await prisma.project.create({ data: { userId: 'alice', name: 'nightly', kind: 'automation', instanceId: box.id } });
    await prisma.automation.create({ data: { id: 'a1', projectId: home.id, userId: 'alice', prompt: 'p', userProjectId: T } });
    const ws = await prisma.workstream.create({ data: { projectId: home.id, name: 'run-1', branch: 'main' } });
    const started = new Date('2026-12-01T10:00:00Z');
    await prisma.automationRun.create({
      data: { id: 'r1', automationId: 'a1', trigger: 'webhook', scheduledFor: started, state: 'succeeded', startedAt: started, finishedAt: new Date('2026-12-01T10:05:00Z'),
        workstreamId: ws.id, chatSessionId: 'sess-1', summary: 'read the secret repo', executionProjectId: home.id,
        prUrl: 'https://github.com/alice-private/secret/pull/7', branch: 'termag/secret-fix' },
    });
    await prisma.automationEvent.create({ data: { automationId: 'a1', kind: 'webhook', dedupeKey: 'd1', payload: { token: 'only-alice' }, bytes: 20, state: 'ran', runId: 'r1' } });
    await prisma.userProject.update({ where: { id: T }, data: { teamAt: new Date() } });
    // Nora isn't a member: the checkout is shared with her.
    await prisma.projectShare.create({ data: { projectId: home.id, userId: 'nora' } });
    const routes = await import('../routes/automations');
    const { automationsFor } = await import('./automations/store');
    const { projectSessionAccess } = await import('./sessionAccess');
    const me = async (id: string) => (await prisma.user.findUniqueOrThrow({ where: { id } })) as Express.User;
    for (const id of ['vera', 'eddie']) {
      expect((await automationsFor(id)).map(a => a.id)).toEqual(['a1']);
      const detail = await routes.automationDetailFor(await me(id), 'a1');
      expect(detail.status).toBe(200);
      const body = detail.body as { runDetails: boolean; runs: Array<Record<string, unknown>> };
      expect(body.runDetails).toBe(false);
      // The run, its trigger kind, times and outcome; nothing that leads to what it read or wrote.
      expect(body.runs[0]).toMatchObject({ id: 'r1', trigger: 'webhook', state: 'succeeded', startedAt: started.toISOString(), durationSec: 300,
        chatSessionId: null, summary: null, workstream: null, workstreamId: null, executionProjectId: null });
      // The agent picks the PR it reports, in any repository its owner reaches (Devin): not the team's to see.
      expect(body.runs[0]).toMatchObject({ prUrl: null, branch: null });
      expect(await routes.eventsListFor(await me(id), 'a1', {})).toMatchObject({ status: 404 });
      await expect(projectSessionAccess(id, home.id)).rejects.toMatchObject({ status: 404 });
    }
    for (const id of ['nora', 'alice']) {
      const body = (await routes.automationDetailFor(await me(id), 'a1')).body as { runDetails: boolean; runs: Array<Record<string, unknown>> };
      expect(body.runDetails).toBe(true);
      expect(body.runs[0]).toMatchObject({ chatSessionId: 'sess-1', summary: 'read the secret repo', workstream: 'run-1' });
      const events = await routes.eventsListFor(await me(id), 'a1', { full: '1' });
      expect(events.status).toBe(200);
      expect(JSON.stringify(events.body)).toContain('only-alice');
    }
  });

  it("moves an editor's own sessions between a team project's spaces, and nobody else's", async () => {
    const { projectOf: moveProject } = await import('./projectSessionMove');
    expect(await moveProject('eddie', T)).toMatchObject({ id: T, name: 'Termag' });
    expect(await moveProject('vera', T)).toBeNull();
    expect(await moveProject('nora', T)).toBeNull();
  });

  it("finds a team project in Slack by the member's own name, and calls it theirs for its owners", async () => {
    const { prismaTargetStore, linkChoices } = await import('./spaceSlack/target');
    expect(await prismaTargetStore.projectByName('vera', 'team termag')).toMatchObject({ id: T });
    expect(await prismaTargetStore.projectByName('vera', 'termag')).toBeNull();
    expect(await prismaTargetStore.projectByName('nora', 'termag')).toBeNull();
    const space = await prisma.space.create({ data: { name: 'alice-termag', createdById: 'alice' } });
    await prisma.userProject.update({ where: { id: T }, data: { filesSpaceId: space.id } });
    await prisma.userProjectMember.update({ where: { userProjectId_userId: { userProjectId: T, userId: 'eddie' } }, data: { role: 'owner' } });
    expect(await linkChoices(prismaTargetStore, 'eddie', [space])).toEqual({ projects: [{ spaceName: 'alice-termag', label: 'Termag' }], spaces: [] });
    expect(await linkChoices(prismaTargetStore, 'vera', [space])).toEqual({ projects: [{ spaceName: 'alice-termag', label: "alice's Termag" }], spaces: [] });
  });

  it("tells a non-creator owner to link a team project by their own name for it, which the lookup finds", async () => {
    const { prismaTargetStore, linkChoices, linkArgument, slackTargetWords } = await import('./spaceSlack/target');
    const space = await prisma.space.create({ data: { name: 'alice-termag', createdById: 'alice' } });
    await prisma.userProject.update({ where: { id: T }, data: { filesSpaceId: space.id } });
    await prisma.userProjectMember.update({ where: { userProjectId_userId: { userProjectId: T, userId: 'eddie' } }, data: { role: 'owner', name: 'Edsproject', nameKey: 'edsproject', renamedAt: new Date() } });
    const words = await slackTargetWords(prismaTargetStore, space);
    expect(linkArgument(words, 'eddie')).toBe('Edsproject');
    expect(await prismaTargetStore.projectByName('eddie', linkArgument(words, 'eddie'))).toMatchObject({ id: T });
    expect(linkArgument(words, 'alice')).toBe('Termag');
    expect(linkArgument(words, 'vera')).toBe('alice/Termag');
    expect(await linkChoices(prismaTargetStore, 'eddie', [space])).toEqual({ projects: [{ spaceName: 'alice-termag', label: 'Edsproject' }], spaces: [] });
    // Its creator, no longer an owner, isn't told it's theirs, and nobody is told `alice/…`, which needs her owner row.
    await prisma.userProjectMember.update({ where: { userProjectId_userId: { userProjectId: T, userId: 'alice' } }, data: { role: 'editor' } });
    const after = await slackTargetWords(prismaTargetStore, space);
    expect(linkArgument(after, 'alice')).toBe('alice-termag');
    expect(linkArgument(after, 'vera')).toBe('alice-termag');
    expect(linkArgument(after, 'eddie')).toBe('Edsproject');
    expect(await linkChoices(prismaTargetStore, 'alice', [space])).toEqual({ projects: [{ spaceName: 'alice-termag', label: "alice's Termag" }], spaces: [] });
  });

  it("archives every other member's checkouts when an owner archives a team project, without them listing, on their boxes and told", async () => {
    await checkout('alice', 'c-alice');
    await checkout('eddie', 'c-eddie');
    await checkout('vera', 'c-vera');
    await checkout('nora', 'c-nora');
    await prisma.project.updateMany({ where: { id: { not: 'c-nora' } }, data: { userProjectId: T } });
    const alice = await prisma.user.findUniqueOrThrow({ where: { id: 'alice' } });
    const { patchUserProjectFor } = await import('../routes/userProjectWrites');
    expect((await patchUserProjectFor(alice as Express.User, T, { archived: true })).status).toBe(200);
    // Off the owner's request: nobody else lists or opens termag.
    await vi.waitFor(async () => {
      expect((await prisma.project.findMany({ orderBy: { id: 'asc' } })).map(p => [p.id, p.archived]))
        .toEqual([['c-alice', true], ['c-eddie', true], ['c-nora', false], ['c-vera', true]]);
    }, { timeout: 5_000 });
    await vi.waitFor(() => expect(pushed).toEqual(expect.arrayContaining([['eddie', 'projects'], ['vera', 'projects']])));
  });

  /** A chat checkout of the team project on its member's own box, with `sessions` live sessions and one archived. */
  const chatCheckout = async (userId: string, id: string, sessions: number) => {
    await prisma.instance.create({ data: { id: `box-${id}`, userId, name: `box-${id}`, status: 'running' } });
    await prisma.project.create({ data: { id, userId, name: id, kind: 'normal', layout: 'repo', repoUrl: TERMAG, userProjectId: T, instanceId: `box-${id}` } });
    for (let i = 0; i < sessions; i++) {
      await prisma.workstream.create({
        data: { projectId: id, name: i === 0 ? 'main' : `s${i}`, branch: 'main', workflows: { create: { type: 'agent', provider: 'claude-chat', projectId: id } } },
      });
    }
    await prisma.workstream.create({ data: { projectId: id, name: 'old', branch: 'main', archived: true } });
  };

  it("leaves another member's box running when an owner archives a team project, and stops only the owner's own", async () => {
    await chatCheckout('alice', 'c-alice', 1);
    await chatCheckout('eddie', 'c-eddie', 2);
    const alice = await prisma.user.findUniqueOrThrow({ where: { id: 'alice' } });
    const { patchUserProjectFor } = await import('../routes/userProjectWrites');
    expect((await patchUserProjectFor(alice as Express.User, T, { archived: true })).status).toBe(200);
    await vi.waitFor(async () => expect(await prisma.project.count({ where: { archived: false } })).toBe(0), { timeout: 5_000 });
    expect(stopped).toEqual(['box-c-alice']);
  });

  it("counts every other member's live sessions in the archive plan, so the owner's dialog says what else goes", async () => {
    await chatCheckout('alice', 'c-alice', 1);
    await chatCheckout('eddie', 'c-eddie', 2);
    await chatCheckout('vera', 'c-vera', 3);
    // Not in the project: not counted.
    await chatCheckout('nora', 'c-nora', 4);
    await prisma.project.update({ where: { id: 'c-nora' }, data: { userProjectId: null } });
    const alice = await prisma.user.findUniqueOrThrow({ where: { id: 'alice' } });
    const { archivePlanFor } = await import('../routes/userProjectWrites');
    const plan = await archivePlanFor(alice as Express.User, T);
    expect(plan).toMatchObject({ status: 200, body: { sessions: 1, otherSessions: 5 } });
    // Their boxes aren't the owner's to stop: only hers is in the plan.
    expect((plan.body as { boxes: Array<{ boxId: string }> }).boxes.map(b => b.boxId)).toEqual(['box-c-alice']);
  });

  it("stops archiving members' checkouts once an owner brings the project back, and counts none left", async () => {
    await checkout('eddie', 'c-e1');
    await checkout('eddie', 'c-e2');
    await prisma.project.updateMany({ data: { userProjectId: T } });
    await prisma.userProject.update({ where: { id: T }, data: { archivedAt: new Date() } });
    let entered!: () => void;
    const inFlight = new Promise<void>(r => { entered = r; });
    let release!: () => void;
    gated.set('c-e1', { entered, wait: new Promise<void>(r => { release = r; }) });
    const writes = await import('../routes/userProjectWrites');
    const sweep = writes.sweepArchivedTeamProject(T, [0]);
    await inFlight;
    // The owner unarchives while c-e1's box is still answering: it waits for that one, then lands before c-e2's.
    const alice = await prisma.user.findUniqueOrThrow({ where: { id: 'alice' } });
    const unarchive = writes.patchUserProjectFor(alice as Express.User, T, { archived: false });
    await new Promise(r => setTimeout(r, 200));
    release();
    expect((await unarchive).status).toBe(200);
    expect(await sweep).toBe(1);
    expect((await prisma.project.findMany({ orderBy: { id: 'asc' } })).map(p => [p.id, p.archived])).toEqual([['c-e1', true], ['c-e2', false]]);
    expect((await prisma.userProject.findUniqueOrThrow({ where: { id: T } })).archivedAt).toBeNull();
  });

  it("tries a member's checkout that won't archive again, and the leader's sweep and their list pick up what's left", async () => {
    await checkout('eddie', 'c-eddie');
    await checkout('vera', 'c-vera');
    await prisma.project.updateMany({ data: { userProjectId: T } });
    await prisma.userProject.update({ where: { id: T }, data: { archivedAt: new Date() } });
    const writes = await import('../routes/userProjectWrites');
    // Refused once: the retry takes it.
    refused.set('c-eddie', 1);
    expect(await writes.sweepArchivedTeamProject(T, [0])).toBe(2);
    expect(await prisma.project.count({ where: { archived: false } })).toBe(0);
    // Refused past the retries (a restart between them, say): the leader's sweep takes it, then a list.
    await prisma.project.updateMany({ data: { archived: false } });
    refused.set('c-eddie', 2);
    refused.set('c-vera', 1);
    expect(await writes.sweepArchivedTeamProject(T, [])).toBe(0);
    expect(await writes.sweepArchivedTeamCheckouts()).toBe(1);
    expect((await prisma.project.findMany({ orderBy: { id: 'asc' } })).map(p => [p.id, p.archived])).toEqual([['c-eddie', false], ['c-vera', true]]);
    expect(await writes.archiveLeftCheckouts({ id: 'eddie' } as Express.User)).toBe(1);
    expect(await writes.archiveLeftCheckouts({ id: 'eddie' } as Express.User)).toBe(0);
  });
});
