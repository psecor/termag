import { describe, expect, it, vi } from 'vitest';
vi.mock('../db', () => ({ prisma: {} }));
vi.mock('./fireworksFlag', () => ({ fireworksOfferedTo: async () => null }));
import type { BackendChoice } from './modelChoices';
import type { FlagUser } from './featureFlags';
import { comparisonTargets, comparisonTargetsFor, MAX_TARGETS } from './spendCompare';

const PINS = { opus: 'us.anthropic.claude-opus-5-5', sonnet: 'us.anthropic.claude-sonnet-5-5', haiku: 'us.anthropic.claude-haiku-5-5' };
const CHOICES: BackendChoice[] = [
  { id: null, label: 'Default', models: [{ id: 'opus', label: 'Opus 5.5' }, { id: 'sonnet', label: 'Sonnet 5.5' }, { id: 'haiku', label: 'Haiku 5.5' }] },
  { id: 'fireworks', label: 'Fireworks', models: [
    { id: 'accounts/fireworks/models/glm-5p3-flash', label: 'GLM 5.3 Flash' },
    { id: 'accounts/fireworks/models/glm-5p3', label: 'GLM 5.3' },
    { id: 'auto', label: 'Fireworks Auto' },
  ] },
];

describe('comparisonTargets', () => {
  it('names the picker\'s models by the model each prices as, in the picker\'s order, Auto left out', () => {
    expect(comparisonTargets(CHOICES, PINS)).toEqual([
      { model: PINS.opus, label: 'Opus 5.5', backend: null },
      { model: PINS.sonnet, label: 'Sonnet 5.5', backend: null },
      { model: PINS.haiku, label: 'Haiku 5.5', backend: null },
      { model: 'accounts/fireworks/models/glm-5p3-flash', label: 'GLM 5.3 Flash', backend: 'fireworks' },
      { model: 'accounts/fireworks/models/glm-5p3', label: 'GLM 5.3', backend: 'fireworks' },
    ]);
  });

  it('leaves out the tiers when there are no pins: an alias names no version to price', () => {
    expect(comparisonTargets(CHOICES, null).map(t => t.backend)).toEqual(['fireworks', 'fireworks']);
  });

  it('leaves out Vercel models and duplicates, and caps the list', () => {
    const many: BackendChoice[] = [
      { id: 'vercel', label: 'Vercel AI Gateway', models: [{ id: 'anthropic/claude-sonnet-5-5', label: 'Sonnet', vercel: {} as never }] },
      { id: 'fireworks', label: 'Fireworks', models: Array.from({ length: 12 }, () => ({ id: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3' })) },
      ...CHOICES,
    ];
    const out = comparisonTargets(many, PINS);
    expect(out.filter(t => t.model.endsWith('kimi-k3'))).toHaveLength(1);
    expect(out.some(t => t.backend === 'vercel')).toBe(false);
    expect(out.length).toBeLessThanOrEqual(MAX_TARGETS);
  });
});

describe('comparisonTargetsFor', () => {
  const ENV = {
    CLAUDE_GATEWAY_URL: 'https://gateway.example.test', CLAUDE_BEDROCK_REGION: 'us-east-1',
    CLAUDE_BEDROCK_MODELS: `opus=${PINS.opus},sonnet=${PINS.sonnet},haiku=${PINS.haiku}`,
  };
  const user = { id: 'u1' } as FlagUser;

  it('prices the default tiers at the gateway\'s pins only for someone on the gateway (Bugbot, #2662)', async () => {
    const on = await comparisonTargetsFor(user, ENV, async () => true);
    expect(on.map(t => t.model)).toEqual(expect.arrayContaining([PINS.opus, PINS.sonnet, PINS.haiku]));
    // On their own login the alias picks the version: no guessed one.
    const off = await comparisonTargetsFor(user, ENV, async () => false);
    expect(off.filter(t => t.backend === null)).toEqual([]);
  });

  it('never reads the setting where there is no gateway', async () => {
    const gateway = vi.fn(async () => true);
    expect((await comparisonTargetsFor(user, {}, gateway)).filter(t => t.backend === null)).toEqual([]);
    expect(gateway).not.toHaveBeenCalled();
  });
});
