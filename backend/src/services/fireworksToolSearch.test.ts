// fireworks-tool-search-enabled: read
// for the box's owner and the box, kept for Claude Code on Fireworks only, and
// typed to the box script as TERMAG_TOOL_SEARCH=1 (launchCommand.test.ts). The
// box half is deploy/termag-credentials launch-settings, tested in its .test.sh.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ld = vi.hoisted(() => ({ bool: vi.fn(), json: vi.fn() }));
const db = vi.hoisted(() => ({ user: vi.fn(), instance: vi.fn() }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), boolVariation: ld.bool, jsonVariation: ld.json }));
vi.mock('../db', () => ({ prisma: { user: { findUnique: db.user }, instance: { findUnique: db.instance } } }));

import { launchChoice, resolveLaunch } from './agentRuntime';
import { fireworksToolSearchForBox } from './fireworksFlag';
import { parseFireworksModels } from './fireworksGateway';

const KIMI = 'accounts/fireworks/models/kimi-k3';
const FLAG = { default: KIMI, models: [{ id: KIMI, label: 'Kimi K3' }] };
const OWNER = { id: 'u1', googleEmail: 'u@example.com', displayName: 'U', unixUsername: 'u', defaultAgentProvider: 'claude' };
const BOX = { id: 'i1', name: 'box-1', kind: 'ec2' };

describe('launchChoice: tool search', () => {
  const fw = parseFireworksModels(FLAG);

  it('is kept for Claude Code on Fireworks, panes and chats alike', () => {
    expect(launchChoice('claude', 'fireworks', null, fw, true).toolSearch).toBe(true);
    expect(launchChoice('claude-chat', 'fireworks', null, fw, true).toolSearch).toBe(true);
  });

  it('is left out with the flag off, for pi, off Fireworks, and where Fireworks is refused', () => {
    expect(launchChoice('claude', 'fireworks', null, fw).toolSearch).toBeUndefined();
    expect(launchChoice('claude', 'fireworks', null, fw, false).toolSearch).toBeUndefined();
    expect(launchChoice('pi', 'fireworks', null, fw, true).toolSearch).toBeUndefined();
    expect(launchChoice('claude', null, null, fw, true).toolSearch).toBeUndefined();
    const refused = launchChoice('claude', 'fireworks', null, null, true);
    expect(refused.refusal).toBeDefined();
    expect(refused.toolSearch).toBeUndefined();
  });
});

describe('fireworksToolSearchForBox and resolveLaunch', () => {
  beforeEach(() => {
    ld.bool.mockReset().mockResolvedValue(true);
    ld.json.mockReset().mockResolvedValue(FLAG);
    db.user.mockReset().mockResolvedValue(OWNER);
    db.instance.mockReset().mockResolvedValue(BOX);
  });

  it('reads the flag for the owner and the box, falling back off', async () => {
    expect(await fireworksToolSearchForBox('u1', 'i1')).toBe(true);
    expect(ld.bool).toHaveBeenCalledWith('fireworks-tool-search-enabled', OWNER, false, BOX);
  });

  it('is off for a box or owner that is gone, without asking the flag source', async () => {
    db.instance.mockResolvedValueOnce(null);
    expect(await fireworksToolSearchForBox('u1', 'gone')).toBe(false);
    expect(ld.bool).not.toHaveBeenCalled();
  });

  it("a pane's Claude Code launch on Fireworks carries it while the flag is on", async () => {
    expect((await resolveLaunch('claude', 'fireworks', KIMI, 'u1', 'i1')).toolSearch).toBe(true);
    ld.bool.mockResolvedValue(false);
    expect((await resolveLaunch('claude', 'fireworks', KIMI, 'u1', 'i1')).toolSearch).toBeUndefined();
  });

  it('a failed read launches as before, without tool search', async () => {
    ld.bool.mockRejectedValue(new Error('flag source unreachable'));
    const l = await resolveLaunch('claude', 'fireworks', KIMI, 'u1', 'i1');
    expect(l.model).toBe(KIMI);
    expect(l.toolSearch).toBeUndefined();
  });

  it('is not read for pi, the default backend, or a launch with no box', async () => {
    await resolveLaunch('pi', 'fireworks', KIMI, 'u1', 'i1');
    await resolveLaunch('claude', null, null, 'u1', 'i1');
    await resolveLaunch('claude', 'fireworks', KIMI, 'u1', null);
    expect(ld.bool).not.toHaveBeenCalled();
  });
});
