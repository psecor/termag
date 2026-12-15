import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ prisma: {} }));
vi.mock('../vercelGateway', () => ({ vercelAutomationSelectionFor: vi.fn() }));

import { launchChoiceFor, modelView, namesModelChoice, parseModelChoice, vercelAutomationChoice } from './model';
import { vercelAutomationSelectionFor } from '../vercelGateway';

const fireworks = {
  models: [{ id: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3' }],
  defaultModel: 'accounts/fireworks/models/kimi-k3',
  fastModel: 'accounts/fireworks/models/kimi-k3',
};

describe('namesModelChoice', () => {
  it('is a model change only when the body names backend or model', () => {
    expect(namesModelChoice({ prompt: 'x' })).toBe(false);
    expect(namesModelChoice({ model: 'opus' })).toBe(true);
    expect(namesModelChoice({ backend: null })).toBe(true);
  });
});

describe('parseModelChoice', () => {
  it('takes a Claude tier on the default backend, and null as Sonnet', () => {
    expect(parseModelChoice({ model: 'opus' }, 'claude-chat', null)).toEqual({ ok: true, choice: { backend: null, model: 'opus' } });
    expect(parseModelChoice({ backend: null, model: 'haiku' }, 'claude-chat', null)).toEqual({ ok: true, choice: { backend: null, model: 'haiku' } });
    expect(parseModelChoice({ backend: '', model: null }, 'claude-chat', null)).toEqual({ ok: true, choice: { backend: null, model: null } });
  });

  it('refuses a model that is not a tier on the default backend', () => {
    expect(parseModelChoice({ model: 'gpt-9' }, 'claude-chat', null)).toEqual({ ok: false, error: 'that model is not offered for that agent and backend' });
    expect(parseModelChoice({ model: 'accounts/fireworks/models/kimi-k3' }, 'claude-chat', fireworks).ok).toBe(false);
    expect(parseModelChoice({ model: 42 }, 'claude-chat', null).ok).toBe(false);
  });

  it('takes one of the owner\'s Fireworks models, or the flag default with none named', () => {
    expect(parseModelChoice({ backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' }, 'claude-chat', fireworks))
      .toEqual({ ok: true, choice: { backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' } });
    expect(parseModelChoice({ backend: 'fireworks' }, 'claude-chat', fireworks)).toEqual({ ok: true, choice: { backend: 'fireworks', model: null } });
  });

  it('stores Nexus Auto by its documented id when the canonical resource id is sent', () => {
    const withAuto = { ...fireworks, models: [{ id: 'auto', label: 'Fireworks Auto' }, ...fireworks.models] };
    expect(parseModelChoice({ backend: 'fireworks', model: 'accounts/fireworks/routers/auto' }, 'claude-chat', withAuto))
      .toEqual({ ok: true, choice: { backend: 'fireworks', model: 'auto' } });
  });

  it('refuses Fireworks while it is off for the owner, a model off their list, and a backend the agent cannot run on', () => {
    expect(parseModelChoice({ backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' }, 'claude-chat', null))
      .toEqual({ ok: false, error: 'Fireworks models are not on for you' });
    expect(parseModelChoice({ backend: 'fireworks', model: 'accounts/fireworks/models/glm-5p3' }, 'claude-chat', fireworks).ok).toBe(false);
    expect(parseModelChoice({ backend: 'fireworks', model: 'opus' }, 'claude-chat', fireworks).ok).toBe(false);
    expect(parseModelChoice({ backend: 'bedrock' }, 'claude-chat', fireworks)).toEqual({ ok: false, error: 'that agent cannot run on that model backend' });
  });
});

describe('vercelAutomationChoice', () => {
  it('keeps the validated model for a chat automation, with capability checks deferred on a parked box', async () => {
    vi.mocked(vercelAutomationSelectionFor).mockResolvedValueOnce({ ok: true, launch: { backend: 'vercel', model: 'meta/muse-ember', fastModel: 'meta/muse-ember', context: undefined, models: 'menu' } });
    expect(await vercelAutomationChoice('owner', 'box', 'meta/muse-ember', true, null))
      .toEqual({ ok: true, choice: { backend: 'vercel', model: 'meta/muse-ember' } });
    expect(vercelAutomationSelectionFor).toHaveBeenCalledWith('owner', 'box', 'meta/muse-ember');
    expect(await vercelAutomationChoice('owner', 'box', 'meta/muse-ember', true, [])).toMatchObject({ status: 409, body: { code: 'runner-outdated' } });
    expect(await vercelAutomationChoice('owner', 'box', 'meta/muse-ember', false, null)).toMatchObject({ status: 400 });
  });
});

describe('modelView', () => {
  it('reads main\'s row as the chat does: a non-tier on the default backend is no choice', () => {
    expect(modelView(null)).toEqual({ chatProvider: null, backend: null, model: null, effort: null });
    expect(modelView({ id: 'wf', provider: 'claude-chat', backend: null, model: 'opus' })).toEqual({ chatProvider: 'claude-chat', backend: null, model: 'opus', effort: null });
    expect(modelView({ id: 'wf', provider: 'claude-chat', backend: null, model: 'nonsense' })).toEqual({ chatProvider: 'claude-chat', backend: null, model: null, effort: null });
    expect(modelView({ id: 'wf', provider: 'claude-chat', backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' }))
      .toEqual({ chatProvider: 'claude-chat', backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3', effort: null });
    // A kept effort shows while its model takes it, and not once it moved to one that takes none.
    expect(modelView({ id: 'wf', provider: 'claude-chat', backend: null, model: 'opus', effort: 'high' }).effort).toBe('high');
    expect(modelView({ id: 'wf', provider: 'claude-chat', backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3', effort: 'high' }).effort).toBeNull();
  });

  it('reads the stored Vercel choice and clears unsupported effort from the view', () => {
    expect(modelView({ id: 'wf', provider: 'claude-chat', backend: 'vercel', model: 'anthropic/claude-sonnet-5.5' }))
      .toEqual({ chatProvider: 'claude-chat', backend: 'vercel', model: 'anthropic/claude-sonnet-5.5', effort: null });
    expect(modelView({ id: 'wf', provider: 'claude-chat', backend: 'vercel', model: 'anthropic/claude-sonnet-5.5', effort: 'high' }).effort).toBeNull();
    // The run launches on the same choice the view shows (services/automations/runner.ts).
    expect(launchChoiceFor({ id: 'wf', provider: 'claude-chat', backend: 'vercel', model: 'anthropic/claude-sonnet-5.5' }))
      .toEqual({ backend: 'vercel', model: 'anthropic/claude-sonnet-5.5' });
  });

  it('launches on the same choice it shows for every row', () => {
    const rows = [
      null,
      { id: 'wf', provider: 'claude-chat', backend: null, model: 'opus' },
      { id: 'wf', provider: 'claude-chat', backend: null, model: 'nonsense' },
      { id: 'wf', provider: 'claude-chat', backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' },
      { id: 'wf', provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol' },
    ];
    for (const row of rows) {
      const view = modelView(row);
      expect(launchChoiceFor(row)).toEqual({ backend: view.backend, model: view.model });
    }
  });
});
