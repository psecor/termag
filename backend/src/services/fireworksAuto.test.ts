// Fireworks Nexus Auto: a model choice with mode
// semantics. The documented `auto` id is what is stored; Claude Code also
// uses it for its small/fast calls, while an exact model keeps the flag's fast one.
import { describe, expect, it } from 'vitest';
import { launchChoice } from './agentRuntime';
import { FIREWORKS_AUTO_MODEL_ID, parseFireworksModels } from './fireworksGateway';

const AUTO = FIREWORKS_AUTO_MODEL_ID;
const KIMI = 'accounts/fireworks/models/kimi-k3';
const FAST = 'accounts/fireworks/models/deepseek-v4p1-flash';
const fw = parseFireworksModels({
  default: KIMI,
  fast: FAST,
  models: [
    { id: AUTO, context: 262144 },
    { id: KIMI, label: 'Kimi K3', context: 1048576 },
    { id: FAST, label: 'DeepSeek V4.1 Flash', context: 1048576 },
  ],
});

describe('launchChoice on Nexus Auto', () => {
  it('uses Auto for Claude Code main and small/fast calls, with the configured window', () => {
    for (const provider of ['claude', 'claude-chat']) {
      expect(launchChoice(provider, 'fireworks', AUTO, fw)).toMatchObject({
        backend: 'fireworks', model: AUTO, fastModel: AUTO, context: 262144,
      });
    }
  });

  it('keeps the flag fast model for an exact model', () => {
    expect(launchChoice('claude', 'fireworks', KIMI, fw)).toMatchObject({ model: KIMI, fastModel: FAST, context: 1048576 });
  });

  it('is recognized by its documented id even when a caller builds the list directly', () => {
    const manual = { defaultModel: KIMI, fastModel: FAST, models: [{ id: AUTO, label: 'Auto', context: null }] };
    expect(launchChoice('claude', 'fireworks', AUTO, manual)).toMatchObject({ model: AUTO, fastModel: AUTO });
  });

  it('accepts the canonical resource id as an alias and launches Auto, not the flag default', () => {
    expect(launchChoice('claude', 'fireworks', 'accounts/fireworks/routers/auto', fw)).toMatchObject({
      model: AUTO, fastModel: AUTO, context: 262144,
    });
  });

  it('is a model choice for pi too, whose launcher ignores the Claude fast model', () => {
    expect(launchChoice('pi', 'fireworks', AUTO, fw)).toMatchObject({ model: AUTO, fastModel: FAST, context: 262144 });
  });
});
