import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const adminUrl = process.env.TERMAG_TEST_PG_URL;
const dbName = `termag_voice_privacy_${process.pid}`;
const dbUrl = adminUrl?.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`);

describe.skipIf(!adminUrl)('managed box narration live privacy', () => {
  let admin: Client;
  let prisma: typeof import('../db').prisma;
  let privateBox: typeof import('./demoVoiceAccess').privateDemoVoiceBox;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const cwd = join(__dirname, '../..');
    const push = spawnSync(join(cwd, 'node_modules/.bin/prisma'), ['db', 'push', '--skip-generate'], {
      cwd, env: { ...process.env, DATABASE_URL: dbUrl }, encoding: 'utf8',
    });
    if (push.status !== 0) throw new Error(push.stderr || push.stdout);
    process.env.DATABASE_URL = dbUrl;
    ({ prisma } = await import('../db'));
    ({ privateDemoVoiceBox: privateBox } = await import('./demoVoiceAccess'));
    for (const id of ['owner', 'guest']) {
      await prisma.user.create({ data: { id, googleId: id, googleEmail: `${id}@example.test`, unixUsername: id, displayName: id } });
    }
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.end();
    }
  });

  const newBox = (name: string) => prisma.instance.create({ data: { name, status: 'ready', userId: 'owner' } });
  const projectOn = (instanceId: string, name: string) => prisma.project.create({ data: { instanceId, name, userId: 'owner' } });
  const allowed = (id: string) => privateBox('owner', id);

  it('allows an existing private owner box and denies other accounts', async () => {
    const box = await newBox('private-worker');
    await projectOn(box.id, 'private');
    expect(await allowed(box.id)).toBe(true);
    expect(await privateBox('guest', box.id)).toBe(false);
  });

  it('checks pending invitations and current shares across every checkout', async () => {
    const box = await newBox('shared');
    await projectOn(box.id, 'private');
    const other = await projectOn(box.id, 'shared checkout');
    const invite = await prisma.projectInvite.create({ data: { projectId: other.id, inviterId: 'owner', inviteeId: 'guest' } });
    expect(await allowed(box.id)).toBe(false);
    await prisma.projectInvite.update({ where: { id: invite.id }, data: { status: 'declined' } });
    expect(await allowed(box.id)).toBe(true);
    const share = await prisma.projectShare.create({ data: { projectId: other.id, userId: 'guest' } });
    await prisma.projectInvite.update({ where: { id: invite.id }, data: { status: 'accepted' } });
    expect(await allowed(box.id)).toBe(false);
    await prisma.projectShare.delete({ where: { id: share.id } });
    expect(await allowed(box.id)).toBe(true);
  });

  it('blocks invited and joined chat members until access ends', async () => {
    const box = await newBox('chat');
    const project = await projectOn(box.id, 'chat');
    const ws = await prisma.workstream.create({ data: { name: 'main', branch: 'main', projectId: project.id } });
    const member = await prisma.chatMember.create({ data: { projectId: project.id, workstreamId: ws.id, userId: 'guest', invitedById: 'owner' } });
    const status = (value: string) => prisma.chatMember.update({ where: { id: member.id }, data: { status: value } });
    expect(await allowed(box.id)).toBe(false);
    await status('withdrawn');
    expect(await allowed(box.id)).toBe(true);
    await status('invited');
    await status('joined');
    expect(await allowed(box.id)).toBe(false);
    await status('removed');
    expect(await allowed(box.id)).toBe(true);
  });

  it('blocks team checkouts and space orchestrators while they are attached', async () => {
    const box = await newBox('team');
    const team = await prisma.userProject.create({ data: { userId: 'owner', name: 'Team', nameKey: 'team', repoSetKey: '', teamAt: new Date() } });
    const project = await prisma.project.create({ data: { name: 'team', instanceId: box.id, userId: 'owner', userProjectId: team.id } });
    expect(await allowed(box.id)).toBe(false);
    await prisma.project.delete({ where: { id: project.id } });
    expect(await allowed(box.id)).toBe(true);
    await prisma.project.create({ data: { name: 'space chat', kind: 'space-orchestrator', instanceId: box.id, userId: 'owner' } });
    expect(await allowed(box.id)).toBe(false);
  });

  it('follows a live shared checkout when it moves to another box', async () => {
    const source = await newBox('move-source');
    const destination = await newBox('move-destination');
    const project = await projectOn(source.id, 'moving checkout');
    const share = await prisma.projectShare.create({ data: { projectId: project.id, userId: 'guest' } });
    await prisma.project.update({ where: { id: project.id }, data: { instanceId: destination.id } });
    expect(await allowed(source.id)).toBe(true);
    expect(await allowed(destination.id)).toBe(false);
    await prisma.projectShare.delete({ where: { id: share.id } });
    expect(await allowed(destination.id)).toBe(true);
  });
});
