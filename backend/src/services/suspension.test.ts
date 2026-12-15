import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  agentToken: { updateMany: vi.fn() },
  instance: { findMany: vi.fn() },
  cliSession: { updateMany: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock('../db', () => ({ prisma: db }));
vi.mock('./agentRegistry', () => ({ dropAgentsOwnedBy: vi.fn() }));
vi.mock('./boxPower', () => ({ requestPower: vi.fn() }));
vi.mock('./boxProvisioner', () => ({ getBoxConfig: vi.fn() }));
vi.mock('../routes/instances', () => ({ terminateOwnedBox: vi.fn() }));
vi.mock('./credentialStore', async orig => ({ ...await orig<object>(), deleteCredentials: vi.fn(), getCredentialStoreConfig: () => ({}) }));
vi.mock('./mcpConnectorStore', async orig => ({ ...await orig<object>(), deleteConnector: vi.fn(), forgetConnectorOAuth: vi.fn(), listConnectors: vi.fn() }));

import { defaultEffects, liftSuspension, purgeUser, suspendUser, type SuspensionEffects } from './suspension';

const admin = { id: 'u-admin', googleEmail: 'admin@example.com' };
const NOW = new Date('2026-12-03T21:00:00Z');
const riley = { id: 'u-riley', googleEmail: 'riley@example.com', suspendedAt: null as Date | null, suspendedReason: null as string | null };

function effects(over: Partial<SuspensionEffects> = {}): SuspensionEffects & { logged: string[] } {
  const logged: string[] = [];
  return {
    now: () => NOW,
    pendingTeardowns: async () => [],
    boxes: async () => [
      { id: 'b1', name: 'box-1', kind: 'ec2', status: 'ready' },
      { id: 'b2', name: 'box-2', kind: 'ec2', status: 'stopped' },
      { id: 'b3', name: 'laptop', kind: 'external', status: 'ready' },
    ],
    stopBox: vi.fn(async () => {}),
    terminateBox: vi.fn(async () => {}),
    canStopBoxes: () => true,
    dropSockets: vi.fn(() => 2),
    broadcastSuspend: vi.fn(async () => {}),
    abortSlackRuns: vi.fn(async () => 1),
    connectors: async () => [
      { id: 'c1', userId: 'u-riley', name: 'figma', authType: 'static' },
      { id: 'c2', userId: 'u-riley', name: 'slack', authType: 'oauth', oauthMetadata: { issuer: 'https://mcp.slack.com' } },
    ],
    forgetConnector: vi.fn(async () => {}),
    deleteConnector: vi.fn(async () => true),
    deleteCredentials: vi.fn(async () => {}),
    log: l => logged.push(l),
    logged,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(riley, { suspendedAt: null, suspendedReason: null });
  db.user.findUnique.mockImplementation(async () => ({ ...riley }));
  db.user.update.mockResolvedValue({});
  db.user.updateMany.mockResolvedValue({ count: 1 });
  db.agentToken.updateMany.mockResolvedValue({ count: 3 });
  db.cliSession.updateMany.mockResolvedValue({ count: 1 });
  db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === 'function' ? arg(db) : Promise.all(arg as Array<Promise<unknown>>)));
});

describe('suspendUser', () => {
  it('marks the user first, then revokes tokens and sign-ins, stops running boxes and closes sockets', async () => {
    const fx = effects();
    const r = await suspendUser('u-riley', 'left the company', admin, fx);
    expect(db.user.update).toHaveBeenCalledWith({ where: { id: 'u-riley' }, data: { suspendedAt: NOW, suspendedReason: 'left the company', suspendedBy: 'admin@example.com' } });
    expect(db.agentToken.updateMany).toHaveBeenCalledWith({ where: { userId: 'u-riley', revokedAt: null }, data: { revokedAt: NOW, revokedBySuspension: true } });
    expect(db.cliSession.updateMany).toHaveBeenCalledWith({ where: { userId: 'u-riley', revokedAt: null }, data: { revokedAt: NOW } });
    expect(fx.stopBox).toHaveBeenCalledTimes(1);
    expect(fx.stopBox).toHaveBeenCalledWith('b1');
    expect(fx.abortSlackRuns).toHaveBeenCalledWith('u-riley');
    expect(fx.dropSockets).toHaveBeenCalledWith('u-riley');
    expect(fx.broadcastSuspend).toHaveBeenCalledWith('u-riley');
    expect(r!.steps.map(s => `${s.step}=${s.outcome}`)).toEqual(['mark=done', 'tokens=done', 'sessions=done', 'sockets=done', 'boxes=done']);
  });

  it('tells every process before it stops any box', async () => {
    const order: string[] = [];
    const fx = effects({
      broadcastSuspend: vi.fn(async () => { order.push('broadcast'); }),
      stopBox: vi.fn(async () => { order.push('stop'); }),
    });
    await suspendUser('u-riley', 'left', admin, fx);
    expect(order).toEqual(['broadcast', 'stop']);
  });

  it('deletes nothing: no connector, credential or box is touched', async () => {
    const fx = effects();
    await suspendUser('u-riley', 'left', admin, fx);
    expect(fx.deleteConnector).not.toHaveBeenCalled();
    expect(fx.forgetConnector).not.toHaveBeenCalled();
    expect(fx.deleteCredentials).not.toHaveBeenCalled();
    expect(fx.terminateBox).not.toHaveBeenCalled();
  });

  it('keeps the first time and reason on a repeat, and runs the steps again', async () => {
    Object.assign(riley, { suspendedAt: new Date('2026-12-01T00:00:00Z'), suspendedReason: 'first' });
    const fx = effects();
    const r = await suspendUser('u-riley', 'second', admin, fx);
    expect(db.user.update).not.toHaveBeenCalled();
    expect(r).toMatchObject({ alreadySuspended: true, reason: 'first' });
    expect(db.agentToken.updateMany).toHaveBeenCalled();
  });

  it("an admin's suspension takes over one Okta set: the owner and reason become the admin's, so Okta cannot lift it", async () => {
    Object.assign(riley, { suspendedAt: new Date('2026-12-01T00:00:00Z'), suspendedReason: 'deprovisioned by Okta (SCIM)', suspendedBy: 'okta-scim' });
    db.user.updateMany.mockResolvedValue({ count: 1 });
    const r = await suspendUser('u-riley', 'incident', admin, effects());
    expect(db.user.updateMany).toHaveBeenCalledWith({ where: { id: 'u-riley', suspendedBy: 'okta-scim' }, data: { suspendedBy: 'admin@example.com', suspendedReason: 'incident' } });
    expect(r).toMatchObject({ alreadySuspended: true, reason: 'incident' });
  });
  it("a takeover of a linked second account keeps the link in the reason, so a reactivation still names it", async () => {
    Object.assign(riley, { suspendedAt: new Date('2026-12-01T00:00:00Z'), suspendedReason: 'deprovisioned by Okta (SCIM); same person as u-1', suspendedBy: 'okta-scim' });
    db.user.updateMany.mockResolvedValue({ count: 1 });
    await suspendUser('u-riley', 'incident', admin, effects());
    expect(db.user.updateMany).toHaveBeenCalledWith({ where: { id: 'u-riley', suspendedBy: 'okta-scim' }, data: { suspendedBy: 'admin@example.com', suspendedReason: 'deprovisioned by Okta (SCIM); same person as u-1; incident' } });
  });
  it('a takeover of a linked account that loses to a lift suspends afresh with the link kept', async () => {
    Object.assign(riley, { suspendedAt: new Date('2026-12-01T00:00:00Z'), suspendedReason: 'deprovisioned by Okta (SCIM); same person as u-1', suspendedBy: 'okta-scim' });
    db.user.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    await suspendUser('u-riley', 'incident', admin, effects());
    expect(db.user.updateMany).toHaveBeenNthCalledWith(2, { where: { id: 'u-riley', suspendedAt: null }, data: { suspendedAt: expect.any(Date), suspendedReason: 'deprovisioned by Okta (SCIM); same person as u-1; incident', suspendedBy: 'admin@example.com' } });
  });
  it('a takeover that loses to a lift suspends the user afresh, so the admin\'s suspension holds and the steps run over a suspended user', async () => {
    Object.assign(riley, { suspendedAt: new Date('2026-12-01T00:00:00Z'), suspendedReason: 'deprovisioned by Okta (SCIM)', suspendedBy: 'okta-scim' });
    db.user.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const fx = effects();
    const r = await suspendUser('u-riley', 'incident', admin, fx);
    expect(db.user.updateMany).toHaveBeenNthCalledWith(2, { where: { id: 'u-riley', suspendedAt: null }, data: { suspendedAt: expect.any(Date), suspendedReason: 'incident', suspendedBy: 'admin@example.com' } });
    expect(r).toMatchObject({ reason: 'incident' });
  });
  it("Okta's repeat suspension leaves an existing one as it is", async () => {
    Object.assign(riley, { suspendedAt: new Date('2026-12-01T00:00:00Z'), suspendedReason: 'first', suspendedBy: 'okta-scim' });
    await suspendUser('u-riley', 'again', { id: 'x', googleEmail: 'okta-scim' }, effects());
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it('a failing step does not stop the rest, and a failed box stop is reported', async () => {
    const fx = effects({ stopBox: vi.fn(async () => { throw new Error('EC2 said no'); }) });
    const r = await suspendUser('u-riley', 'left', admin, fx);
    expect(r!.steps.find(s => s.step === 'boxes')).toMatchObject({ outcome: 'failed' });
    expect(r!.steps.find(s => s.step === 'sockets')!.outcome).toBe('done');
  });

  it('skips the box stop where provisioning is not configured, and still closes sockets', async () => {
    const fx = effects({ canStopBoxes: () => false });
    const r = await suspendUser('u-riley', 'left', admin, fx);
    expect(r!.steps.find(s => s.step === 'boxes')!.outcome).toBe('skipped');
    expect(fx.stopBox).not.toHaveBeenCalled();
    expect(fx.dropSockets).toHaveBeenCalled();
  });

  it('drops sockets by owner when the box listing fails, and reports sockets=failed when other processes could not be told', async () => {
    const fx = effects({ boxes: async () => { throw new Error('db down'); }, broadcastSuspend: vi.fn(async () => { throw new Error('notify failed'); }) });
    const r = await suspendUser('u-riley', 'left', admin, fx);
    expect(fx.dropSockets).toHaveBeenCalledWith('u-riley');
    expect(r!.steps.find(s => s.step === 'boxes')!.outcome).toBe('failed');
    expect(r!.steps.find(s => s.step === 'sockets')).toMatchObject({ outcome: 'failed' });
  });

  it('answers null for an unknown user', async () => {
    db.user.findUnique.mockResolvedValue(null);
    expect(await suspendUser('nobody', 'x', admin, effects())).toBeNull();
  });
});

describe('liftSuspension', () => {
  it('with onlyBy, puts the owner in the write and refuses a suspension another actor set since the read', async () => {
    Object.assign(riley, { suspendedAt: NOW, suspendedReason: 'r', suspendedBy: 'okta-scim' });
    // The write matches nothing: an admin suspended in between.
    db.user.updateMany.mockResolvedValueOnce({ count: 0 });
    db.user.findUnique.mockResolvedValueOnce({ ...riley }).mockResolvedValueOnce({ suspendedAt: NOW, suspendedBy: 'admin@example.com' });
    const r = await liftSuspension('u-riley', { googleEmail: 'okta-scim' }, effects(), { onlyBy: 'okta-scim' });
    expect(db.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ suspendedBy: 'okta-scim' }) }));
    expect(r).toEqual({ refused: 'not-owner' });
  });

  it('clears the mark and brings back the box tokens a suspension revoked, for boxes that still exist', async () => {
    Object.assign(riley, { suspendedAt: NOW, suspendedReason: 'r' });
    db.agentToken.updateMany.mockResolvedValueOnce({ count: 2 }).mockResolvedValue({ count: 3 });
    const fx = effects();
    const r = await liftSuspension('u-riley', admin, fx);
    expect(db.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'u-riley', suspendedAt: { not: null } }), data: { suspendedAt: null, suspendedReason: null, suspendedBy: null } }));
    expect(db.agentToken.updateMany).toHaveBeenNthCalledWith(1, {
      where: { userId: 'u-riley', revokedBySuspension: true, scope: 'agent', instance: { status: { notIn: ['terminated', 'quarantined'] } }, instanceId: { not: null } },
      data: { revokedAt: null },
    });
    expect(r).toMatchObject({ wasSuspended: true, boxTokensRestored: 2 });
  });

  it('restores the box tokens on a retry after a failure left the mark cleared and the tokens revoked', async () => {
    Object.assign(riley, { suspendedAt: NOW, suspendedReason: 'r' });
    // The mark is cleared, then the token write fails; the user row keeps the cleared mark.
    db.user.updateMany.mockImplementation(async (a: { data: Partial<typeof riley> }) => { Object.assign(riley, a.data); return { count: 1 }; });
    db.agentToken.updateMany.mockRejectedValueOnce(new Error('db blip')).mockResolvedValue({ count: 2 });
    await liftSuspension('u-riley', admin, effects()).catch(() => {});
    db.agentToken.updateMany.mockClear();
    const r = await liftSuspension('u-riley', admin, effects());
    expect(riley.suspendedAt).toBeNull();
    expect(db.agentToken.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ userId: 'u-riley', revokedBySuspension: true }), data: { revokedAt: null },
    }));
    expect(r).toMatchObject({ boxTokensRestored: 2 });
  });

  it('never leaves the mark cleared while the token restore failed: both are written together', async () => {
    Object.assign(riley, { suspendedAt: NOW, suspendedReason: 'r' });
    db.$transaction.mockRejectedValueOnce(new Error('tx failed'));
    await expect(liftSuspension('u-riley', admin, effects())).rejects.toThrow('tx failed');
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a user who is not suspended', async () => {
    db.agentToken.updateMany.mockResolvedValue({ count: 0 });
    expect(await liftSuspension('u-riley', admin, effects())).toMatchObject({ wasSuspended: false, boxTokensRestored: 0 });
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it('refuses while a purge of the user runs, and restores no token', async () => {
    Object.assign(riley, { suspendedAt: NOW, suspendedReason: 'r' });
    db.user.updateMany.mockResolvedValue({ count: 0 });
    expect(await liftSuspension('u-riley', admin, effects())).toEqual({ refused: 'purge-in-progress' });
    // The refusal is the transaction's first write, so no token write runs.
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.agentToken.updateMany).not.toHaveBeenCalled();
  });

  it('is not refused when a concurrent lift already cleared the mark', async () => {
    Object.assign(riley, { suspendedAt: NOW, suspendedReason: 'r' });
    db.user.updateMany.mockImplementation(async () => { riley.suspendedAt = null; return { count: 0 }; });
    expect(await liftSuspension('u-riley', admin, effects())).toMatchObject({ wasSuspended: true });
  });
});

describe('purgeUser', () => {
  it('refuses a user who is not suspended and touches nothing', async () => {
    const fx = effects();
    expect(await purgeUser('u-riley', admin, fx)).toEqual({ refused: 'not-suspended' });
    expect(fx.deleteConnector).not.toHaveBeenCalled();
    expect(fx.deleteCredentials).not.toHaveBeenCalled();
    expect(fx.terminateBox).not.toHaveBeenCalled();
  });

  it('claims the purge while the user is suspended, and lets go of the claim when it ends', async () => {
    Object.assign(riley, { suspendedAt: NOW });
    await purgeUser('u-riley', admin, effects());
    expect(db.user.updateMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: expect.objectContaining({ id: 'u-riley', suspendedAt: { not: null } }), data: { purgeStartedAt: NOW },
    }));
    expect(db.user.updateMany).toHaveBeenLastCalledWith({ where: { id: 'u-riley', purgeStartedAt: NOW }, data: { purgeStartedAt: null } });
  });

  it('lets go of the claim when a step throws out of the purge', async () => {
    Object.assign(riley, { suspendedAt: NOW });
    const fx = effects({ log: () => { throw new Error('log down'); } });
    await expect(purgeUser('u-riley', admin, fx)).rejects.toThrow('log down');
    expect(db.user.updateMany).toHaveBeenLastCalledWith({ where: { id: 'u-riley', purgeStartedAt: NOW }, data: { purgeStartedAt: null } });
  });

  it('stops deleting once its claim is gone (a lift or another purge took over), and releases only a claim it holds', async () => {
    Object.assign(riley, { suspendedAt: NOW });
    // The claim holds; every renewal after it finds the claim gone.
    db.user.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
    const fx = effects();
    const r = await purgeUser('u-riley', admin, fx) as { steps: Array<{ step: string; outcome: string }> };
    expect(fx.deleteConnector).not.toHaveBeenCalled();
    expect(fx.deleteCredentials).not.toHaveBeenCalled();
    expect(fx.terminateBox).not.toHaveBeenCalled();
    expect(r.steps.every(s => s.outcome === 'failed')).toBe(true);
    expect(db.user.updateMany).toHaveBeenLastCalledWith({ where: { id: 'u-riley', purgeStartedAt: NOW }, data: { purgeStartedAt: null } });
  });

  it('refuses a second purge while one runs, and touches nothing', async () => {
    Object.assign(riley, { suspendedAt: NOW });
    db.user.updateMany.mockResolvedValue({ count: 0 });
    const fx = effects();
    expect(await purgeUser('u-riley', admin, fx)).toEqual({ refused: 'purge-in-progress' });
    expect(fx.deleteConnector).not.toHaveBeenCalled();
    expect(fx.terminateBox).not.toHaveBeenCalled();
  });

  it('terminates through the owner path with the offline-chat check off: the suspension keeps an external box\'s agent from reconnecting', async () => {
    const { terminateOwnedBox } = await import('../routes/instances');
    vi.mocked(terminateOwnedBox).mockResolvedValue({ status: 200, body: { ok: true } });
    await defaultEffects.terminateBox({ id: 'u-riley' } as never, 'b3');
    expect(terminateOwnedBox).toHaveBeenCalledWith({ id: 'u-riley' }, 'b3', true, { agentMayBeOffline: true });
  });

  it('returns the terminate\'s manual-teardown instruction only when the terminate asks for one, not an external box\'s agent hint', async () => {
    const { terminateOwnedBox } = await import('../routes/instances');
    vi.mocked(terminateOwnedBox).mockResolvedValue({ status: 200, body: { ok: true, manualTeardown: true, hint: 'Run `terraform destroy` in terraform/box/ to remove the EC2' } });
    await expect(defaultEffects.terminateBox({ id: 'u-riley' } as never, 'b1')).resolves.toBe('Run `terraform destroy` in terraform/box/ to remove the EC2');
    vi.mocked(terminateOwnedBox).mockResolvedValue({ status: 200, body: { ok: true, hint: 'Token revoked. Stop the termag agent on this machine' } });
    await expect(defaultEffects.terminateBox({ id: 'u-riley' } as never, 'b3')).resolves.toBeUndefined();
  });

  it('reports a box whose EC2 needs a manual teardown as terminated with the teardown pending, a failed step', async () => {
    Object.assign(riley, { suspendedAt: NOW });
    const fx = effects({ terminateBox: vi.fn(async (_u, id) => (id === 'b1' ? 'Run `terraform destroy`' : undefined)) });
    const r = await purgeUser('u-riley', admin, fx) as { steps: Array<{ step: string; outcome: string; detail: string }> };
    const boxes = r.steps.find(s => s.step === 'boxes')!;
    expect(boxes.outcome).toBe('failed');
    expect(boxes.detail).toContain('box-1: terminated; its EC2 still needs a manual teardown: Run `terraform destroy`');
  });

  it('lists a terminated box as pending by how it was launched, and not one whose teardown ran', async () => {
    const { getBoxConfig } = await import('./boxProvisioner');
    vi.mocked(getBoxConfig).mockReturnValue(null);
    const row = (over: object) => ({ id: 'x', name: 'x', kind: 'ec2', status: 'terminated', ec2InstanceId: null, cleanedUpAt: null, readyAt: null, ...over });
    db.instance.findMany.mockResolvedValue([
      row({ id: 'sdk', name: 'sdk', ec2InstanceId: 'i-1' }),
      row({ id: 'cleaned', name: 'cleaned', ec2InstanceId: 'i-2', cleanedUpAt: NOW }),
      row({ id: 'tf', name: 'tf', readyAt: NOW }),
      row({ id: 'never', name: 'never' }),
    ]);
    const pending = await defaultEffects.pendingTeardowns('u-riley');
    expect(pending.map(p => p.name)).toEqual(['sdk', 'tf']);
    expect(pending[0].hint).toContain('i-1');
    expect(pending[0].hint).not.toContain('terraform');
    expect(pending[1].hint).toContain('terraform destroy');
    vi.mocked(getBoxConfig).mockReset();
  });

  it('names a box once when this purge terminated it and it is also pending', async () => {
    Object.assign(riley, { suspendedAt: NOW });
    const fx = effects({
      terminateBox: vi.fn(async (_u, id) => (id === 'b1' ? 'Run `terraform destroy`' : undefined)),
      pendingTeardowns: async () => [{ id: 'b1', name: 'box-1', kind: 'ec2', status: 'terminated', hint: 'Run `terraform destroy`' }],
    });
    const r = await purgeUser('u-riley', admin, fx) as { steps: Array<{ step: string; detail: string }> };
    expect(r.steps.find(s => s.step === 'boxes')!.detail.match(/box-1: terminated/g)).toHaveLength(1);
  });

  it('keeps a pending manual teardown in the result of a retry, after the box row is already terminated', async () => {
    Object.assign(riley, { suspendedAt: NOW });
    const fx = effects({
      boxes: async () => [],
      pendingTeardowns: async () => [{ id: 'b1', name: 'box-1', kind: 'ec2', status: 'terminated', hint: 'Run `terraform destroy`' }],
    });
    const r = await purgeUser('u-riley', admin, fx) as { steps: Array<{ step: string; outcome: string; detail: string }> };
    const boxes = r.steps.find(s => s.step === 'boxes')!;
    expect(boxes.outcome).toBe('failed');
    expect(boxes.detail).toContain('box-1: terminated; its EC2 still needs a manual teardown');
    expect(fx.terminateBox).not.toHaveBeenCalled();
  });

  it('tells the admin that an external box\'s chat sessions are still on its host', async () => {
    Object.assign(riley, { suspendedAt: NOW });
    const r = await purgeUser('u-riley', admin, effects()) as { steps: Array<{ step: string; detail: string }> };
    expect(r.steps.find(s => s.step === 'boxes')!.detail).toContain('laptop: terminated; its chat sessions on the host are left running, stop them there');
  });

  it('refuses an unknown user', async () => {
    db.user.findUnique.mockResolvedValue(null);
    expect(await purgeUser('nobody', admin, effects())).toEqual({ refused: 'not-found' });
  });

  it('revokes oauth connectors upstream, deletes every connector and the GitHub and Fireworks credentials, and terminates every box', async () => {
    Object.assign(riley, { suspendedAt: NOW });
    const fx = effects();
    const r = await purgeUser('u-riley', admin, fx);
    expect(fx.forgetConnector).toHaveBeenCalledTimes(1);
    expect(fx.forgetConnector).toHaveBeenCalledWith(expect.objectContaining({ id: 'c2' }));
    expect(fx.deleteConnector).toHaveBeenCalledWith('u-riley', 'c1');
    expect(fx.deleteConnector).toHaveBeenCalledWith('u-riley', 'c2');
    expect(fx.deleteCredentials).toHaveBeenCalledWith('u-riley', ['github', 'fireworks']);
    expect(fx.terminateBox).toHaveBeenCalledTimes(3);
    expect(r).toMatchObject({ steps: [{ step: 'connectors', outcome: 'done' }, { step: 'credentials', outcome: 'done' }, { step: 'boxes', outcome: 'done' }] });
  });

  it('deletes a connector even when the upstream revocation fails', async () => {
    Object.assign(riley, { suspendedAt: NOW });
    const fx = effects({ forgetConnector: vi.fn(async () => { throw new Error('slack down'); }) });
    await purgeUser('u-riley', admin, fx);
    expect(fx.deleteConnector).toHaveBeenCalledWith('u-riley', 'c2');
  });

  it('reports a box that would not terminate and still does the rest', async () => {
    Object.assign(riley, { suspendedAt: NOW });
    const fx = effects({ terminateBox: vi.fn(async () => { throw new Error('quarantined'); }) });
    const r = await purgeUser('u-riley', admin, fx);
    expect(r).toMatchObject({ steps: expect.arrayContaining([{ step: 'boxes', outcome: 'failed', detail: expect.stringContaining('quarantined') }]) });
    expect(fx.deleteCredentials).toHaveBeenCalled();
  });
});
