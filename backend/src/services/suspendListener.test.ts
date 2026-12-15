import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ user: { findMany: vi.fn(), findUnique: vi.fn() }, $executeRaw: vi.fn() }));
vi.mock('../db', () => ({ prisma: db }));
const reg = vi.hoisted(() => ({ dropAgentsOwnedBy: vi.fn(() => 1), connectedOwnerIds: vi.fn(() => ['u-riley', 'u-sam']) }));
vi.mock('./agentRegistry', () => reg);
const forgets = vi.hoisted(() => ({ claude: vi.fn(), fireworks: vi.fn() }));
vi.mock('./claudeAuthz', () => ({ forgetClaudeAllowsFor: forgets.claude }));
vi.mock('./fireworksAuthz', () => ({ forgetFireworksAllowsFor: forgets.fireworks }));
const sockets = vi.hoisted(() => ({ dropUserSockets: vi.fn(() => 3), connectedUserIds: vi.fn((): string[] => []) }));
vi.mock('./userSockets', () => sockets);
const slack = vi.hoisted(() => ({ abortSlackRunsFor: vi.fn(() => 1), activeSlackRunUsers: vi.fn((): string[] => []) }));
vi.mock('../slack/session/claims', () => slack);
const handlers = vi.hoisted(() => ({ h: null as null | { onPayload: (p: string) => void; onListening?: () => void } }));
vi.mock('./pgListener', () => ({ listen: (_c: string, h: any) => { handlers.h = h; return () => {}; } }));

import { startSuspendListener } from './suspendListener';
import { suspendPayload } from './suspendBus';

beforeEach(() => vi.clearAllMocks());

describe('startSuspendListener', () => {
  it('drops the named user\'s sockets and forgets their allows when a process announces an suspension', () => {
    startSuspendListener();
    handlers.h!.onPayload(suspendPayload('u-riley'));
    expect(reg.dropAgentsOwnedBy).toHaveBeenCalledWith('u-riley', 'owner suspended');
    expect(sockets.dropUserSockets).toHaveBeenCalledWith('u-riley', 'owner suspended');
    expect(forgets.claude).toHaveBeenCalledWith('u-riley');
    expect(forgets.fireworks).toHaveBeenCalledWith('u-riley');
    handlers.h!.onPayload('garbage');
    expect(reg.dropAgentsOwnedBy).toHaveBeenCalledTimes(1);
  });

  it('after a (re)connect, closes the sockets of held owners the database marks suspended', async () => {
    db.user.findMany.mockResolvedValue([{ id: 'u-sam' }]);
    startSuspendListener();
    handlers.h!.onListening!();
    await new Promise(r => setTimeout(r, 0));
    expect(db.user.findMany).toHaveBeenCalledWith({ where: { id: { in: ['u-riley', 'u-sam'] }, suspendedAt: { not: null } }, select: { id: true } });
    expect(reg.dropAgentsOwnedBy).toHaveBeenCalledTimes(1);
    expect(reg.dropAgentsOwnedBy).toHaveBeenCalledWith('u-sam', 'owner suspended');
  });

  it('after a (re)connect, also closes browser and CLI sockets of suspended users who hold no agent socket here', async () => {
    reg.connectedOwnerIds.mockReturnValueOnce([]);
    sockets.connectedUserIds.mockReturnValueOnce(['u-ada']);
    db.user.findMany.mockResolvedValue([{ id: 'u-ada' }]);
    startSuspendListener();
    handlers.h!.onListening!();
    await new Promise(r => setTimeout(r, 0));
    expect(db.user.findMany).toHaveBeenCalledWith({ where: { id: { in: ['u-ada'] }, suspendedAt: { not: null } }, select: { id: true } });
    expect(sockets.dropUserSockets).toHaveBeenCalledWith('u-ada', 'owner suspended');
  });

  it('aborts the suspended user\'s in-flight Slack runs, found by their Slack id', async () => {
    db.user.findUnique.mockResolvedValue({ slackUserId: 'U-SLACK' });
    startSuspendListener();
    handlers.h!.onPayload(suspendPayload('u-riley'));
    await new Promise(r => setTimeout(r, 0));
    expect(db.user.findUnique).toHaveBeenCalledWith({ where: { id: 'u-riley' }, select: { slackUserId: true } });
    expect(slack.abortSlackRunsFor).toHaveBeenCalledWith(['U-SLACK']);
  });

  it('after a (re)connect, aborts Slack runs whose user the database marks suspended', async () => {
    reg.connectedOwnerIds.mockReturnValueOnce([]);
    sockets.connectedUserIds.mockReturnValueOnce([]);
    slack.activeSlackRunUsers.mockReturnValueOnce(['U-SLACK', 'U-OK']);
    db.user.findMany.mockResolvedValue([{ id: 'u-x', slackUserId: 'U-SLACK' }]);
    startSuspendListener();
    handlers.h!.onListening!();
    await new Promise(r => setTimeout(r, 0));
    expect(db.user.findMany).toHaveBeenCalledWith({ where: { slackUserId: { in: ['U-SLACK', 'U-OK'] }, suspendedAt: { not: null } }, select: { id: true, slackUserId: true } });
    expect(slack.abortSlackRunsFor).toHaveBeenCalledWith(['U-SLACK']);
  });
});
