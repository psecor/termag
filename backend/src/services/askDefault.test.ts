import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({ workflow: { findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() } }));
vi.mock('../db', () => ({ prisma }));
vi.mock('./inferenceDefault', async (orig) => ({
  ...(await orig<typeof import('./inferenceDefault')>()),
  resolveDefaultInference: vi.fn(),
}));

import { askChatDefaultBackend, askDefaultFallbackNote, askDefaultLaunch, saveAskDefault } from './askDefault';
import { requiredCapabilities, resolveDefaultInference } from './inferenceDefault';

const GLM = 'accounts/fireworks/models/glm-5p3-flash';
const KIMI = 'accounts/fireworks/models/kimi-k3';
const LISTED = { models: [{ id: GLM, label: 'GLM 5.3 Flash', context: 202752 }, { id: KIMI, label: 'Kimi K3', context: 262144 }], defaultModel: GLM, fastModel: GLM };
const CAPS = ['ask-v1', ...requiredCapabilities('ask'), 'fireworks-menu-v1'];
const facts = { box: 'devbox', modelChoiceOn: true, fireworksOn: true, gatewayConfigured: true, caps: CAPS };
const input = (over: Partial<Parameters<typeof askDefaultLaunch>[0]> = {}) => ({
  ownerId: 'u-ada', instanceId: 'box1', capabilities: CAPS, askFacts: facts, model: null, sticky: null, resume: false, ...over,
});

describe('askDefaultLaunch', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("resolves the ask surface, and on Fireworks launches with the fallback (no model: the box's default Claude)", async () => {
    vi.mocked(resolveDefaultInference).mockResolvedValue({ backend: 'fireworks', fireworks: LISTED, toolSearch: true });
    const r = await askDefaultLaunch(input({ model: `fireworks:${KIMI}`, sticky: 'fireworks', resume: true }));
    expect(vi.mocked(resolveDefaultInference).mock.calls[0][0]).toEqual({
      surface: 'ask', provider: 'claude-chat', ownerId: 'u-ada', instanceId: 'box1', capabilities: CAPS, sticky: 'fireworks', resume: true, askFacts: facts,
    });
    // Narrowed to the default's model, listed; the fast model stays the list's.
    expect(r).toMatchObject({ ok: true, tier: `fireworks:${KIMI}`, launch: { backend: 'fireworks', model: KIMI, fastModel: GLM, toolSearch: true, backendFallback: { model: null } } });
  });

  it("a model the owner's list no longer has starts on the list's default (soft, unlike an asked-for one)", async () => {
    vi.mocked(resolveDefaultInference).mockResolvedValue({ backend: 'fireworks', fireworks: LISTED, toolSearch: false });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await askDefaultLaunch(input({ model: 'fireworks:accounts/other/models/gone' }))).toMatchObject({ ok: true, tier: `fireworks:${GLM}` });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('is not in fireworks-models'));
    log.mockRestore();
    expect(await askDefaultLaunch(input({ model: 'fireworks' }))).toMatchObject({ ok: true, tier: `fireworks:${GLM}` });
  });

  it('any fallback reason is Claude, never a refusal', async () => {
    vi.mocked(resolveDefaultInference).mockResolvedValue({ backend: null, reason: 'own-key-invalid' });
    expect(await askDefaultLaunch(input())).toEqual({ ok: false, reason: 'own-key-invalid' });
  });

  it('never sends the fallback to a box without ask-backend-fallback-v1', async () => {
    vi.mocked(resolveDefaultInference).mockResolvedValue({ backend: 'fireworks', fireworks: LISTED, toolSearch: false });
    expect(await askDefaultLaunch(input({ capabilities: CAPS.filter(c => c !== 'ask-backend-fallback-v1') }))).toEqual({ ok: false, reason: 'box-outdated' });
  });
});

describe('askDefaultFallbackNote', () => {
  it('names the default, the box and why, and that the turn ran on Claude', () => {
    expect(askDefaultFallbackNote(`fireworks:${GLM}`, 'ask-flags-off', 'devbox')).toBe(
      `termag's default for your asks (fireworks:${GLM}, flag ask-default-model) did not run on Fireworks on devbox: `
      + "asks on Fireworks are not on for you on this box (flag ask-fireworks-enabled); this turn ran on devbox's default Claude model",
    );
    expect(askDefaultFallbackNote(null, 'error', 'devbox')).toContain("this thread's default, Fireworks, did not run on Fireworks on devbox: Fireworks was not available (error)");
  });
});

describe("the thread chat's default (Workflow.defaultBackend)", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('saves no pick and what it resolved to, and writes nothing when it is already so', async () => {
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf1', backend: null, model: 'opus', defaultBackend: null });
    await saveAskDefault('ws1', 'fireworks');
    // Only the row as read: a pick saved since (routes/chat.ts turnTarget) matches nothing and stays.
    expect(prisma.workflow.updateMany).toHaveBeenCalledWith({ where: { id: 'wf1', backend: null, model: 'opus', defaultBackend: null }, data: { backend: null, model: null, defaultBackend: 'fireworks' } });
    prisma.workflow.updateMany.mockClear();
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf1', backend: null, model: null, defaultBackend: 'fireworks' });
    await saveAskDefault('ws1', 'fireworks');
    expect(prisma.workflow.updateMany).not.toHaveBeenCalled();
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it("onlyFrom writes only while the chat still follows that default, and then only the row as read", async () => {
    prisma.workflow.findFirst.mockResolvedValue({ id: 'wf1', backend: null, model: null, defaultBackend: 'fireworks' });
    await saveAskDefault('ws1', 'claude', 'fireworks');
    expect(prisma.workflow.updateMany).toHaveBeenCalledWith({ where: { id: 'wf1', backend: null, model: null, defaultBackend: 'fireworks' }, data: { backend: null, model: null, defaultBackend: 'claude' } });
    for (const row of [{ backend: null, model: 'opus', defaultBackend: null }, { backend: 'fireworks', model: KIMI, defaultBackend: null }, { backend: null, model: null, defaultBackend: null }]) {
      prisma.workflow.updateMany.mockClear();
      prisma.workflow.findFirst.mockResolvedValue({ id: 'wf1', ...row });
      await saveAskDefault('ws1', 'claude', 'fireworks');
      expect(prisma.workflow.updateMany).not.toHaveBeenCalled();
    }
  });

  it('reads it only on a row with no explicit backend or model', async () => {
    prisma.workflow.findFirst.mockResolvedValue({ backend: null, model: null, defaultBackend: 'fireworks' });
    expect(await askChatDefaultBackend('ws1')).toBe('fireworks');
    prisma.workflow.findFirst.mockResolvedValue({ backend: 'fireworks', model: KIMI, defaultBackend: 'fireworks' });
    expect(await askChatDefaultBackend('ws1')).toBeNull();
    prisma.workflow.findFirst.mockResolvedValue({ backend: null, model: null, defaultBackend: 'bogus' });
    expect(await askChatDefaultBackend('ws1')).toBeNull();
    prisma.workflow.findFirst.mockResolvedValue(null);
    expect(await askChatDefaultBackend('ws1')).toBeNull();
  });
});
