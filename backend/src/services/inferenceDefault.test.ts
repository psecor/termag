// fireworks-default (artifacts/fireworks-default/design.md §2.1): the parser, and every reason the resolver
// falls back to the Bedrock default, in the order it checks them.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ld = vi.hoisted(() => ({ bool: vi.fn(), json: vi.fn(), jsonOrUnknown: vi.fn() }));
const db = vi.hoisted(() => ({ user: vi.fn(), instance: vi.fn() }));
const key = vi.hoisted(() => ({ read: vi.fn() }));
const span = vi.hoisted(() => ({ setAttributes: vi.fn() }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), boolVariation: ld.bool, jsonVariation: ld.json, jsonVariationOrUnknown: ld.jsonOrUnknown }));
vi.mock('../db', () => ({ prisma: { user: { findUnique: db.user }, instance: { findUnique: db.instance } } }));
vi.mock('./fireworksKey', async (orig) => ({ ...(await orig<typeof import('./fireworksKey')>()), readFireworksKey: key.read }));
vi.mock('@opentelemetry/api', async (orig) => {
  const real = await orig<typeof import('@opentelemetry/api')>();
  return { ...real, trace: { ...real.trace, getActiveSpan: () => span } };
});

import { parseFireworksDefault, requiredCapabilities, resolveDefaultInference, narrowToDefault, type DefaultInferenceInput } from './inferenceDefault';
import { FIREWORKS_AUTO_MODEL_ID, parseFireworksModels } from './fireworksGateway';
import type { AskFireworksFacts } from './askModel';

const KIMI = 'accounts/fireworks/models/kimi-k3';
const GLM = 'accounts/fireworks/models/glm-5p3-flash';
const DEEP = 'accounts/fireworks/models/deepseek-v4p1-flash';
const MODELS = { default: KIMI, fast: DEEP, models: [{ id: KIMI, label: 'Kimi K3' }, { id: GLM, label: 'GLM 5.3 Flash' }, { id: DEEP }] };

// The variations fireworks-default has in the flag source, exactly.
const OFF = { surfaces: [] };
const INTERACTIVE = { surfaces: ['pane', 'chat'], model: GLM };
const ALL = { surfaces: ['pane', 'chat', 'automation'], model: GLM };

const OWNER = { id: 'u1', googleEmail: 'u@example.com', displayName: 'U', unixUsername: 'u', defaultAgentProvider: 'claude', earlyAccess: [], earlyAccessOff: [] };
const BOX = { id: 'i1', name: 'box-1', kind: 'ec2' };
const PANE_CAPS = ['fireworks-v1'];
const CHAT_CAPS = ['fireworks-v1', 'chat-backend-v1', 'chat-backend-fallback-v1'];
const ASK_CAPS = [...CHAT_CAPS, 'ask-chat-v1', 'ask-backend-v1', 'ask-backend-fallback-v1'];
const ASK_FACTS: AskFireworksFacts = { box: 'box-1', modelChoiceOn: true, fireworksOn: true, gatewayConfigured: true, caps: ASK_CAPS };

function input(over: Partial<DefaultInferenceInput> = {}): DefaultInferenceInput {
  return { surface: 'pane', provider: 'claude', ownerId: 'u1', instanceId: 'i1', capabilities: PANE_CAPS, ...over };
}

// The bool flags by key: own key required off, tool search on, unless a test says otherwise.
let bools: Record<string, boolean>;
let log: ReturnType<typeof vi.spyOn>;
const lastLine = () => String(log.mock.calls.at(-1)?.[0]);

beforeEach(() => {
  vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gw.example.com/fireworks');
  bools = { 'fireworks-own-key-required-enabled': false, 'fireworks-tool-search-enabled': true };
  ld.bool.mockReset().mockImplementation(async (k: string) => bools[k] ?? false);
  ld.json.mockReset().mockResolvedValue(MODELS);
  ld.jsonOrUnknown.mockReset().mockResolvedValue({ value: ALL });
  db.user.mockReset().mockResolvedValue({ ...OWNER, claudeGatewayEnabled: true });
  db.instance.mockReset().mockResolvedValue(BOX);
  key.read.mockReset().mockResolvedValue(null);
  span.setAttributes.mockReset();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  log.mockRestore();
});

describe('parseFireworksDefault', () => {
  it('parses the three flag variations', () => {
    expect(parseFireworksDefault(OFF)).toBeNull();
    expect(parseFireworksDefault(INTERACTIVE)).toEqual({ surfaces: new Set(['pane', 'chat']), model: GLM, fast: null });
    expect(parseFireworksDefault(ALL)).toEqual({ surfaces: new Set(['pane', 'chat', 'automation']), model: GLM, fast: null });
  });

  it('is off for the fallback and anything malformed', () => {
    for (const v of [null, undefined, 'all', 1, true, [], {}, { surfaces: 'pane' }, { surfaces: null }]) {
      expect(parseFireworksDefault(v), JSON.stringify(v)).toBeNull();
    }
  });

  it('drops unknown surfaces, ask included, and is off when none are left', () => {
    expect(parseFireworksDefault({ surfaces: ['pane', 'slack', 7, 'ask'] })?.surfaces).toEqual(new Set(['pane']));
    expect(parseFireworksDefault({ surfaces: ['ask', 'slack'] })).toBeNull();
  });

  it('keeps model and fast only when they are Fireworks ids', () => {
    expect(parseFireworksDefault({ surfaces: ['chat'], model: GLM, fast: DEEP })).toMatchObject({ model: GLM, fast: DEEP });
    expect(parseFireworksDefault({ surfaces: ['chat'], model: 'kimi-k3', fast: 3 })).toMatchObject({ model: null, fast: null });
  });

  it('normalizes the documented `auto` alias so it matches the canonical listed id', () => {
    expect(parseFireworksDefault({ surfaces: ['chat'], model: 'auto', fast: 'auto' }))
      .toMatchObject({ model: FIREWORKS_AUTO_MODEL_ID, fast: FIREWORKS_AUTO_MODEL_ID });
  });
});

describe('narrowToDefault', () => {
  const fw = parseFireworksModels(MODELS)!;

  it('uses fireworks-models default and fast when model and fast are absent', () => {
    expect(narrowToDefault(fw, { model: null, fast: null })).toMatchObject({ defaultModel: KIMI, fastModel: DEEP });
  });

  it('takes a listed model and fast, keeping the list', () => {
    expect(narrowToDefault(fw, { model: GLM, fast: GLM })).toEqual({ ...fw, defaultModel: GLM, fastModel: GLM });
    expect(narrowToDefault(fw, { model: GLM, fast: null })).toMatchObject({ defaultModel: GLM, fastModel: DEEP });
  });

  it('substitutes the list default for an unlisted one, and says so', () => {
    const notes: string[] = [];
    const other = 'accounts/fireworks/models/other';
    expect(narrowToDefault(fw, { model: other, fast: other }, m => notes.push(m))).toMatchObject({ defaultModel: KIMI, fastModel: DEEP });
    expect(notes).toEqual([
      `fireworks-default model ${other} is not in fireworks-models; using ${KIMI}`,
      `fireworks-default fast ${other} is not in fireworks-models; using ${DEEP}`,
    ]);
  });
});

describe('requiredCapabilities', () => {
  it('asks a pane for fireworks-v1, a chat for the fallback runner, an ask for the ask chat too', () => {
    expect(requiredCapabilities('pane')).toEqual(PANE_CAPS);
    expect([...requiredCapabilities('chat')].sort()).toEqual([...CHAT_CAPS].sort());
    expect(requiredCapabilities('automation')).toEqual(requiredCapabilities('chat'));
    expect([...requiredCapabilities('ask')].sort()).toEqual([...ASK_CAPS].sort());
  });
});

describe('resolveDefaultInference', () => {
  it('resolves Fireworks on the default model, with tool search, and logs it', async () => {
    const out = await resolveDefaultInference(input());
    expect(out).toEqual({ backend: 'fireworks', fireworks: { ...parseFireworksModels(MODELS)!, defaultModel: GLM, fastModel: DEEP }, toolSearch: true });
    expect(ld.jsonOrUnknown).toHaveBeenCalledWith('fireworks-default', OWNER, null, BOX);
    expect(ld.json).toHaveBeenCalledWith('fireworks-models', OWNER, null, BOX);
    expect(ld.bool).toHaveBeenCalledWith('fireworks-tool-search-enabled', OWNER, false, BOX);
    expect(lastLine()).toBe(`[INFERENCE-DEFAULT] surface=pane user=u1 instance=i1 resolved=fireworks reason=ok model=${GLM} fast=${DEEP}`);
    expect(span.setAttributes).toHaveBeenCalledWith({ 'termag.inference.default.resolved': 'fireworks', 'termag.inference.default.reason': 'ok' });
  });

  it('serves chats and automations on a box with the fallback runner', async () => {
    expect((await resolveDefaultInference(input({ surface: 'chat', provider: 'claude-chat', capabilities: CHAT_CAPS }))).backend).toBe('fireworks');
    expect((await resolveDefaultInference(input({ surface: 'automation', provider: 'claude-chat', capabilities: CHAT_CAPS }))).backend).toBe('fireworks');
  });

  it('uses fireworks-models default and fast when the flag names no model', async () => {
    ld.jsonOrUnknown.mockResolvedValue({ value: { surfaces: ['pane'] } });
    expect(await resolveDefaultInference(input())).toMatchObject({ fireworks: { defaultModel: KIMI, fastModel: DEEP } });
  });

  it('substitutes and logs a flag model the person is not offered', async () => {
    ld.json.mockResolvedValue({ default: KIMI, models: [{ id: KIMI }] });
    expect(await resolveDefaultInference(input())).toMatchObject({ backend: 'fireworks', fireworks: { defaultModel: KIMI, fastModel: KIMI } });
    expect(lastLine()).toContain(`fireworks-default model ${GLM} is not in fireworks-models; using ${KIMI}`);
  });

  it('stays on Fireworks with tool search off, and notes it (design §1.3)', async () => {
    bools['fireworks-tool-search-enabled'] = false;
    expect(await resolveDefaultInference(input())).toMatchObject({ backend: 'fireworks', toolSearch: false });
    expect(lastLine()).toContain('tool-search=off');
  });

  // Each "no", in the order the resolver checks them: Bedrock with that reason, logged and on the span.
  async function fallsBack(reason: string, over: Partial<DefaultInferenceInput> = {}) {
    const out = await resolveDefaultInference(input(over));
    expect(out).toEqual({ backend: null, reason });
    expect(lastLine()).toMatch(new RegExp(`^\\[INFERENCE-DEFAULT\\] surface=\\w+ user=u1 instance=\\S+ resolved=bedrock reason=${reason}\\b`));
    expect(span.setAttributes).toHaveBeenLastCalledWith({ 'termag.inference.default.resolved': 'bedrock', 'termag.inference.default.reason': reason });
  }

  it('provider: not Claude Code', async () => {
    await fallsBack('provider', { provider: 'pi' });
    await fallsBack('provider', { provider: 'codex-chat' });
    expect(db.user).not.toHaveBeenCalled();
  });

  it('no-box: no instance, or its row is gone', async () => {
    await fallsBack('no-box', { instanceId: null });
    db.instance.mockResolvedValue(null);
    await fallsBack('no-box');
  });

  it('gateway-unconfigured: FIREWORKS_GATEWAY_URL unset, before any database or flag read', async () => {
    vi.stubEnv('FIREWORKS_GATEWAY_URL', '');
    await fallsBack('gateway-unconfigured');
    expect(db.user).not.toHaveBeenCalled();
    expect(ld.jsonOrUnknown).not.toHaveBeenCalled();
  });

  it('no-owner: the owner row is gone', async () => {
    db.user.mockResolvedValue(null);
    await fallsBack('no-owner');
  });

  it('claude-gateway-off: the owner turned the Claude gateway off', async () => {
    db.user.mockResolvedValue({ ...OWNER, claudeGatewayEnabled: false });
    await fallsBack('claude-gateway-off');
    expect(ld.jsonOrUnknown).not.toHaveBeenCalled();
  });

  it('sticky-claude: a resumed Bedrock conversation stays on Bedrock; a fresh one resolves', async () => {
    await fallsBack('sticky-claude', { sticky: 'claude', resume: true });
    expect(ld.jsonOrUnknown).not.toHaveBeenCalled();
    expect((await resolveDefaultInference(input({ sticky: 'claude', resume: false }))).backend).toBe('fireworks');
  });

  it('sticky fireworks is re-checked, so the kill switch wins', async () => {
    expect((await resolveDefaultInference(input({ sticky: 'fireworks', resume: true }))).backend).toBe('fireworks');
    ld.jsonOrUnknown.mockResolvedValue({ value: OFF });
    await fallsBack('flag-off', { sticky: 'fireworks', resume: true });
  });

  it('flag-off: the off variation, the fallback, or a malformed value; no key read', async () => {
    for (const value of [OFF, null, { surfaces: 'all' }]) {
      ld.jsonOrUnknown.mockResolvedValue({ value });
      await fallsBack('flag-off');
    }
    expect(key.read).not.toHaveBeenCalled();
    expect(ld.json).not.toHaveBeenCalled();
  });

  it('surface-off: interactive serves panes and chats, not automations', async () => {
    ld.jsonOrUnknown.mockResolvedValue({ value: INTERACTIVE });
    await fallsBack('surface-off', { surface: 'automation', provider: 'claude-chat', capabilities: CHAT_CAPS });
    expect((await resolveDefaultInference(input({ surface: 'chat', provider: 'claude-chat', capabilities: CHAT_CAPS }))).backend).toBe('fireworks');
  });

  it('flag-unreadable: the flag source could not answer', async () => {
    ld.jsonOrUnknown.mockResolvedValue(null);
    await fallsBack('flag-unreadable');
  });

  it('box-outdated: a missing capability, named in the log', async () => {
    await fallsBack('box-outdated', { capabilities: [] });
    expect(lastLine()).toContain('missing=fireworks-v1');
    await fallsBack('box-outdated', { surface: 'chat', provider: 'claude-chat', capabilities: ['fireworks-v1', 'chat-backend-v1'] });
    expect(lastLine()).toContain('missing=chat-backend-fallback-v1');
  });

  it('asks: decided by the caller (no fireworks-default read); box-outdated and ask-flags-off', async () => {
    const ask = { surface: 'ask' as const, provider: 'claude-chat', capabilities: ASK_CAPS, askFacts: ASK_FACTS };
    expect(await resolveDefaultInference(input(ask))).toMatchObject({ backend: 'fireworks', fireworks: { defaultModel: KIMI } });
    expect(ld.jsonOrUnknown).not.toHaveBeenCalled();
    await fallsBack('box-outdated', { ...ask, capabilities: CHAT_CAPS });
    await fallsBack('ask-flags-off', { ...ask, askFacts: { ...ASK_FACTS, fireworksOn: false } });
    await fallsBack('ask-flags-off', { ...ask, askFacts: { ...ASK_FACTS, modelChoiceOn: false } });
    await fallsBack('ask-flags-off', { ...ask, askFacts: undefined });
  });

  it('no-models: fireworks-models lists none for the owner and box', async () => {
    ld.json.mockResolvedValue(null);
    await fallsBack('no-models');
    ld.json.mockResolvedValue({ models: [] });
    await fallsBack('no-models');
  });

  it('own key: none is fine unless required; invalid or expired never is; unreadable falls back', async () => {
    const valid = { key: 'fw_x', accountId: 'a', accountName: null, owner: null, keyId: null, expireTime: null, invalidAt: null };
    key.read.mockResolvedValue(valid);
    bools['fireworks-own-key-required-enabled'] = true;
    expect((await resolveDefaultInference(input())).backend).toBe('fireworks');

    key.read.mockResolvedValue(null);
    await fallsBack('own-key-missing');
    expect(ld.bool).toHaveBeenCalledWith('fireworks-own-key-required-enabled', OWNER, false, BOX);
    bools['fireworks-own-key-required-enabled'] = false;
    expect((await resolveDefaultInference(input())).backend).toBe('fireworks');

    key.read.mockResolvedValue({ ...valid, invalidAt: '2026-11-01T00:00:00Z' });
    await fallsBack('own-key-invalid');
    key.read.mockResolvedValue({ ...valid, expireTime: '2020-01-01T00:00:00Z' });
    await fallsBack('own-key-invalid');

    key.read.mockRejectedValue(new Error('KMS AccessDenied'));
    await fallsBack('own-key-unreadable');
    expect(lastLine()).toContain('KMS AccessDenied');
  });

  it('error: anything else that throws is Bedrock, never a refusal', async () => {
    db.user.mockRejectedValue(new Error('connection reset'));
    await fallsBack('error');
    expect(lastLine()).toContain('connection reset');
  });

  it('error: a rejection that is no Error (a string, null) is Bedrock too, and still logged', async () => {
    db.user.mockRejectedValue('socket hang up');
    await fallsBack('error');
    expect(lastLine()).toContain('error="socket hang up"');
    db.user.mockRejectedValue(null);
    await fallsBack('error');
    expect(lastLine()).toContain('error="null"');
  });
});
