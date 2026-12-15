// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ credentials: vi.fn(), models: vi.fn() }));
vi.mock('../services/api', () => ({
  credentialsApi: { get: api.credentials },
  providersApi: { models: api.models },
}));
vi.mock('../providers/useBackendChoices', () => ({ useBackendChoices: () => [] }));

import { resetVercelEligibilityForTests, useAutomationVercelModels } from './useChatModelOptions';

type Value = ReturnType<typeof useAutomationVercelModels>;

/** Renders the box-scoped hook, keeping its latest value as the effects settle. */
async function render(): Promise<{ latest: () => Value; root: ReturnType<typeof createRoot>; container: HTMLElement }> {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let latest: Value | undefined;
  function Probe() {
    latest = useAutomationVercelModels('box-1');
    return null;
  }
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  await act(async () => { root.render(<Probe />); });
  await act(async () => { await Promise.resolve(); });
  return { latest: () => latest!, root, container };
}

beforeEach(() => {
  resetVercelEligibilityForTests();
  api.credentials.mockReset();
  api.models.mockReset();
});

it('reports a failed eligibility lookup as failed, not ineligible, and offers the catalog again on reload', async () => {
  api.credentials.mockRejectedValueOnce(new Error('network'));
  const muse = { id: 'meta/muse-ember', label: 'Muse Ember' };
  api.models.mockResolvedValue({ providers: { 'claude-chat': [{ id: 'vercel', label: 'Vercel AI Gateway', models: [muse] }] } });
  const { latest, root, container } = await render();
  try {
    // The failed read offers nothing, but a pick must not look unavailable because of it.
    expect(latest().models).toEqual([]);
    expect(latest().failed).toBe(true);
    expect(latest().pending).toBe(false);
    // An eligible box can use a previously saved key even if the viewer-only flag is off.
    api.credentials.mockResolvedValue({ vercel: { available: false, key: { hint: '••••abcd' } } });
    await act(async () => { latest().reload(); });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(latest().failed).toBe(false);
    expect(latest().models).toEqual([muse]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('is not failed when the viewer simply has no access', async () => {
  api.credentials.mockResolvedValue({ vercel: { available: true, key: null } });
  const { latest, root, container } = await render();
  try {
    expect(latest().failed).toBe(false);
    expect(latest().models).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
