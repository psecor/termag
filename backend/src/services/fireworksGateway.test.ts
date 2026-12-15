import { describe, it, expect } from 'vitest';
import {
  FIREWORKS_AUTO_DESCRIPTION, FIREWORKS_AUTO_MODEL_ID, fireworksCodexLaunch, fireworksContext,
  fireworksDelivery, fireworksMenuArg, getFireworksGatewayConfig, parseFireworksModels,
} from './fireworksGateway';

const KIMI = 'accounts/fireworks/models/kimi-k3';
const FAST = 'accounts/fireworks/routers/kimi-k3-fast';
const DS = 'accounts/fireworks/models/deepseek-v4p1-flash';
const AUTO = FIREWORKS_AUTO_MODEL_ID;

describe('getFireworksGatewayConfig and fireworksDelivery', () => {
  it('needs an https base, and a box gets only that: no model list', () => {
    const cfg = getFireworksGatewayConfig({ FIREWORKS_GATEWAY_URL: 'https://claude-gateway.termag.example.com/fireworks/' });
    expect(cfg).toEqual({ baseUrl: 'https://claude-gateway.termag.example.com/fireworks' });
    expect(fireworksDelivery(cfg!)).toEqual({ baseUrl: 'https://claude-gateway.termag.example.com/fireworks' });
    expect(getFireworksGatewayConfig({ FIREWORKS_GATEWAY_URL: 'http://x/fireworks' })).toBeNull();
    expect(getFireworksGatewayConfig({})).toBeNull();
  });
});

describe('fireworksCodexLaunch', () => {
  it('keeps the exact listed model or router and refuses a removed choice', () => {
    const cfg = { baseUrl: 'https://gateway.example/fireworks' };
    const offered = parseFireworksModels({ models: [{ id: KIMI }, { id: FAST, context: 64_000 }] });
    const codexGateway = `${cfg.baseUrl}/inference/v1`;
    expect(fireworksCodexLaunch(cfg, offered, FAST)).toEqual({ model: FAST, codexGateway, context: 64_000 });
    expect(fireworksCodexLaunch(cfg, offered, null)).toEqual({ model: KIMI, codexGateway });
    expect(fireworksCodexLaunch(cfg, offered, DS)).toBeNull();
    expect(fireworksCodexLaunch(cfg, null, FAST)).toBeNull();
    expect(fireworksCodexLaunch({ baseUrl: 'https://gateway.example' }, offered, FAST)).toBeNull();
    // Nexus Auto is a listed choice like any other: Codex gets the same `auto` the gateway and Fireworks take
    // (no resource-id rewrite), and the box carries Auto's context window (review on #2366).
    expect(fireworksCodexLaunch(cfg, parseFireworksModels({ models: [{ id: AUTO, context: 262_144 }, { id: KIMI }] }), AUTO))
      .toEqual({ model: AUTO, codexGateway, context: 262_144 });
  });
});

describe('parseFireworksModels (the fireworks-models flag)', () => {
  it('reads models, routers included, with labels and context windows, and the default and fast picks', () => {
    expect(parseFireworksModels({
      default: KIMI, fast: DS,
      models: [{ id: KIMI, label: 'Kimi K3', context: 1048576 }, { id: FAST }, { id: DS, context: 512000 }],
    })).toEqual({
      models: [
        { id: KIMI, label: 'Kimi K3', context: 1048576 },
        { id: FAST, label: 'kimi-k3-fast', context: null },
        { id: DS, label: 'deepseek-v4p1-flash', context: 512000 },
      ],
      defaultModel: KIMI, fastModel: DS,
    });
  });

  it('drops what it cannot use, and fills default and fast from the list', () => {
    const got = parseFireworksModels({
      default: 'accounts/fireworks/models/glm-9', fast: 7,
      models: [{ id: 'gpt-5' }, { id: KIMI, context: 'big' }, { id: KIMI }, { id: DS, context: 12.5 }, null, 'x'],
    });
    expect(got).toEqual({
      models: [{ id: KIMI, label: 'kimi-k3', context: null }, { id: DS, label: 'deepseek-v4p1-flash', context: null }],
      defaultModel: KIMI, fastModel: KIMI,
    });
  });

  it('is null, so nothing is allowed, for the flag off (its fallback) or a value with no usable model', () => {
    for (const v of [null, undefined, 'x', {}, { models: [] }, { models: [{ id: 'gpt-5' }] }]) expect(parseFireworksModels(v)).toBeNull();
  });

  it('looks a context window up by id', () => {
    const fw = parseFireworksModels({ models: [{ id: KIMI, context: 1048576 }, { id: DS }] })!;
    expect([fireworksContext(fw, KIMI), fireworksContext(fw, DS), fireworksContext(fw, FAST)]).toEqual([1048576, null, null]);
  });

  it('recognizes Nexus Auto by its documented id and gives it mode metadata', () => {
    const fw = parseFireworksModels({ models: [{ id: AUTO, context: 262144 }, { id: KIMI }] })!;
    expect(fw.models[0]).toEqual({
      id: AUTO, label: 'Fireworks Auto', context: 262144, kind: 'auto', description: FIREWORKS_AUTO_DESCRIPTION,
    });
    expect(fw.models[1]).toEqual({ id: KIMI, label: 'kimi-k3', context: null });
  });

  it('accepts the canonical resource id and stores the documented `auto` id once', () => {
    const fw = parseFireworksModels({ default: 'accounts/fireworks/routers/auto', fast: 'auto', models: [{ id: 'auto' }, { id: 'accounts/fireworks/routers/auto' }] })!;
    expect(fw.models).toEqual([{
      id: 'auto', label: 'Fireworks Auto', context: null, kind: 'auto', description: FIREWORKS_AUTO_DESCRIPTION,
    }]);
    expect(fw.defaultModel).toBe('auto');
    expect(fw.fastModel).toBe('auto');
  });

  it('carries the Auto explanation to the box /model menu, and leaves exact models as they are', () => {
    const fw = parseFireworksModels({ models: [{ id: AUTO }, { id: KIMI }] })!;
    const menu = JSON.parse(Buffer.from(fireworksMenuArg(fw.models), 'base64').toString('utf8'));
    expect(menu).toEqual([
      { id: AUTO, label: 'Fireworks Auto', description: FIREWORKS_AUTO_DESCRIPTION },
      { id: KIMI, label: 'kimi-k3' },
    ]);
  });

  it("keeps a model's imageInput: false, and says nothing of the rest", () => {
    const fw = parseFireworksModels({ models: [{ id: KIMI }, { id: DS, imageInput: false }, { id: FAST, imageInput: true }, { id: AUTO, imageInput: false }] })!;
    expect(fw.models[0]).toEqual({ id: KIMI, label: 'kimi-k3', context: null });
    expect(fw.models[1]).toEqual({ id: DS, label: 'deepseek-v4p1-flash', context: null, imageInput: false });
    expect(fw.models[2]).toEqual({ id: FAST, label: 'kimi-k3-fast', context: null });
    // A text-only Auto is refused its images like any model: the launch reads the entry.
    expect(fw.models[3]).toEqual({ id: AUTO, label: 'Fireworks Auto', context: null, imageInput: false, kind: 'auto', description: FIREWORKS_AUTO_DESCRIPTION });
  });
});
