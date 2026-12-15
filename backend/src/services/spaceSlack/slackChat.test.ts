import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { ensureSlackChat, isSlackChatWorkstreamName, slackChatWorkstreamName, type SlackChatDb } from './slackChat';

function fakeDb(opts: { raceOnCreate?: boolean; existing?: { id: string; name: string; spaceId: string | null } } = {}) {
  const rows = new Map<string, { id: string; name: string; spaceId: string | null }>();
  if (opts.existing) rows.set(opts.existing.name, opts.existing);
  const creates: unknown[] = [];
  const db: SlackChatDb = {
    workstream: {
      async findUnique(args) {
        const name = (args as { where: { projectId_name: { name: string } } }).where.projectId_name.name;
        return rows.get(name) ?? null;
      },
      async create(args) {
        const data = (args as { data: { name: string; spaceId: string } }).data;
        creates.push(args);
        if (opts.raceOnCreate) {
          rows.set(data.name, { id: 'ws-raced', name: data.name, spaceId: data.spaceId });
          throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
        }
        const row = { id: `ws${rows.size + 1}`, name: data.name, spaceId: data.spaceId };
        rows.set(data.name, row);
        return row;
      },
    },
  };
  return { db, creates };
}

describe('slackChatWorkstreamName', () => {
  it('is slack- and 13 base36 digits, stable per binding and different per route seq', () => {
    const a = slackChatWorkstreamName('C1', '1700000000.000100', 0);
    expect(a).toMatch(/^slack-[a-z0-9]{13}$/);
    expect(isSlackChatWorkstreamName(a)).toBe(true);
    expect(slackChatWorkstreamName('C1', '1700000000.000100', 0)).toBe(a);
    expect(slackChatWorkstreamName('C1', '1700000000.000100', 1)).not.toBe(a);
    expect(slackChatWorkstreamName('C2', '1700000000.000100', 0)).not.toBe(a);
  });
});

describe('a chat per profile (review 4569168179)', () => {
  it("gives a guest a chat of its own, and keeps the owner's name as it was", () => {
    const owner = slackChatWorkstreamName('C1', '1.0', 0);
    expect(slackChatWorkstreamName('C1', '1.0', 0, 'owner')).toBe(owner);
    const guest = slackChatWorkstreamName('C1', '1.0', 0, 'guest');
    expect(guest).not.toBe(owner);
    // Still a space chat to the relay.
    expect(isSlackChatWorkstreamName(guest)).toBe(true);
  });

  it('ensureSlackChat makes the guest chat under its own name', async () => {
    const { db, creates } = fakeDb();
    const chat = await ensureSlackChat({ spaceId: 'sp1', projectId: 'p1' }, 'C1', '1.0', 0, db, 'guest');
    expect(chat.workstream).toBe(slackChatWorkstreamName('C1', '1.0', 0, 'guest'));
    expect(creates[0]).toMatchObject({ data: { name: slackChatWorkstreamName('C1', '1.0', 0, 'guest'), spaceId: 'sp1' } });
  });
});

describe('ensureSlackChat', () => {
  const ss = { spaceId: 'sp1', projectId: 'p1' };

  it('makes a claude-chat workstream with no worktree, fixed to the space', async () => {
    const { db, creates } = fakeDb();
    const chat = await ensureSlackChat(ss, 'C1', '1.0', 0, db);
    expect(chat).toEqual({ chatKey: 'p1--ws1', projectId: 'p1', workstream: slackChatWorkstreamName('C1', '1.0', 0), workstreamId: 'ws1' });
    expect(creates[0]).toMatchObject({
      data: {
        projectId: 'p1', branch: 'main', spaceId: 'sp1', spaceFixedAt: expect.any(Date),
        workflows: { create: { type: 'agent', provider: 'claude-chat', projectId: 'p1' } },
      },
    });
  });

  it('reuses the binding\'s chat, and survives two first turns at once', async () => {
    const { db } = fakeDb({ raceOnCreate: true });
    expect((await ensureSlackChat(ss, 'C1', '1.0', 0, db)).workstreamId).toBe('ws-raced');
    expect((await ensureSlackChat(ss, 'C1', '1.0', 0, db)).workstreamId).toBe('ws-raced');
  });

  it('never hands out a chat fixed to another space', async () => {
    const name = slackChatWorkstreamName('C1', '1.0', 0);
    const { db } = fakeDb({ existing: { id: 'wsX', name, spaceId: 'sp-other' } });
    await expect(ensureSlackChat(ss, 'C1', '1.0', 0, db)).rejects.toThrow(/another space/);
  });

  it('needs the orchestrator project', async () => {
    await expect(ensureSlackChat({ spaceId: 'sp1', projectId: null }, 'C1', '1.0', 0, fakeDb().db)).rejects.toThrow(/no project/);
  });
});
