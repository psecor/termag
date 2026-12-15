import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ gatewayEnabled: true as boolean | null, asked: [] as unknown[] }));
vi.mock('../db', () => ({
  prisma: {
    user: {
      findUnique: async (q: unknown) => {
        state.asked.push(q);
        return state.gatewayEnabled === null ? null : { claudeGatewayEnabled: state.gatewayEnabled };
      },
    },
  },
}));

// The Fireworks path's flags and the owner's key, as the gateway's check would read them.
const fw = vi.hoisted(() => ({ refusal: null as string | null }));
vi.mock('./fireworksFlag', async () => {
  const { parseFireworksModels } = await import('./fireworksGateway');
  const models = parseFireworksModels({ default: 'accounts/fireworks/models/kimi-k3', fast: 'accounts/fireworks/models/kimi-k3', models: [{ id: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3' }] });
  return { fireworksModelsForBox: vi.fn(async () => models), fireworksToolSearchForBox: vi.fn(async () => false) };
});
vi.mock('./fireworksKeyRefusal', () => ({ FIREWORKS_KEY_CODE: 'fireworks-key', fireworksKeyRefusal: vi.fn(async () => fw.refusal) }));

import { chatLaunchFor } from './chatLaunch';
import { fireworksKeyRefusal } from './fireworksKeyRefusal';

const box = { ownerId: 'u1', instanceId: 'box1', capabilities: [] as string[] };
const PINS = {
  CLAUDE_GATEWAY_URL: 'https://gateway.example/bedrock',
  CLAUDE_BEDROCK_REGION: 'us-east-2',
  CLAUDE_BEDROCK_MODELS: 'opus=us.anthropic.claude-opus-5-5,sonnet=us.anthropic.claude-sonnet-5-5,haiku=us.anthropic.claude-haiku-4-5-20251001-v1:0',
  CLAUDE_DEFAULT_MODEL: 'opus',
};

beforeEach(() => { state.gatewayEnabled = true; state.asked = []; fw.refusal = null; vi.mocked(fireworksKeyRefusal).mockClear(); });

describe('chatLaunchFor on the default backend', () => {
  it('launches a stored tier as itself, and no tier (or the retired "auto") on Sonnet, never without a model', async () => {
    expect(await chatLaunchFor({ backend: null, model: 'opus' }, box)).toEqual({ ok: true, launch: { model: 'opus' } });
    expect(await chatLaunchFor({ backend: null, model: null }, box)).toEqual({ ok: true, launch: { model: 'sonnet' } });
    expect(await chatLaunchFor({ backend: null, model: 'auto' }, box)).toEqual({ ok: true, launch: { model: 'sonnet' } });
  });

  describe('with the gateway configured', () => {
    beforeEach(() => { for (const [k, v] of Object.entries(PINS)) vi.stubEnv(k, v); });
    afterEach(() => { vi.unstubAllEnvs(); });

    it("pins the tier's profile while the owner has the gateway on", async () => {
      expect(await chatLaunchFor({ backend: null, model: 'opus' }, box)).toEqual({ ok: true, launch: { model: 'us.anthropic.claude-opus-5-5' } });
      expect(await chatLaunchFor({ backend: null, model: 'haiku' }, box)).toEqual({ ok: true, launch: { model: 'us.anthropic.claude-haiku-4-5-20251001-v1:0' } });
      expect(await chatLaunchFor({ backend: null, model: null }, box)).toEqual({ ok: true, launch: { model: 'us.anthropic.claude-sonnet-5-5' } });
      expect(state.asked).toContainEqual({ where: { id: 'u1' }, select: { claudeGatewayEnabled: true } });
    });

    it('sends the alias for an owner who turned the gateway off, Sonnet when no tier is stored', async () => {
      state.gatewayEnabled = false;
      expect(await chatLaunchFor({ backend: null, model: 'opus' }, box)).toEqual({ ok: true, launch: { model: 'opus' } });
      expect(await chatLaunchFor({ backend: null, model: 'sonnet' }, box)).toEqual({ ok: true, launch: { model: 'sonnet' } });
      expect(await chatLaunchFor({ backend: null, model: 'haiku' }, box)).toEqual({ ok: true, launch: { model: 'haiku' } });
      expect(await chatLaunchFor({ backend: null, model: null }, box)).toEqual({ ok: true, launch: { model: 'sonnet' } });
    });

    it('sends the alias when the owner cannot be read', async () => {
      state.gatewayEnabled = null;
      expect(await chatLaunchFor({ backend: null, model: 'opus' }, box)).toEqual({ ok: true, launch: { model: 'opus' } });
    });
  });
});

describe('chatLaunchFor on Fireworks', () => {
  const fwBox = { ownerId: 'u1', instanceId: 'box1', capabilities: ['chat-backend-v1', 'fireworks-v1'] };
  const KIMI = { backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' } as const;
  const NO_KEY = 'Add your Fireworks API key in termag Settings (Credentials on your boxes) to use Fireworks through the termag gateway.';

  it("refuses the turn with the gateway's reason when the owner's key would be refused, so it never starts to retry", async () => {
    fw.refusal = NO_KEY;
    expect(await chatLaunchFor(KIMI, fwBox)).toEqual({ ok: false, status: 403, body: { error: NO_KEY, code: 'fireworks-key' } });
    expect(fireworksKeyRefusal).toHaveBeenCalledWith('u1', 'box1');
  });

  it('launches as before when the key is fine', async () => {
    expect(await chatLaunchFor(KIMI, fwBox)).toMatchObject({ ok: true, launch: { backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' } });
  });

  it('never reads the key where no model call follows (a Lab resume, the model a history reports)', async () => {
    fw.refusal = NO_KEY;
    expect(await chatLaunchFor(KIMI, fwBox, { checkKey: false })).toMatchObject({ ok: true, launch: { backend: 'fireworks' } });
    expect(fireworksKeyRefusal).not.toHaveBeenCalled();
  });

  it('never reads the key for another backend', async () => {
    fw.refusal = NO_KEY;
    expect(await chatLaunchFor({ backend: null, model: 'opus' }, fwBox)).toEqual({ ok: true, launch: { model: 'opus' } });
    expect(fireworksKeyRefusal).not.toHaveBeenCalled();
  });
});
