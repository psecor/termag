// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ModelChoice } from '../services/api';

// The box catalog the field reloads: an answer with no models, or a lookup that failed.
const catalog = vi.hoisted(() => ({
  scoped: { models: [] as ModelChoice[], pending: false, failed: false, reload: () => {} },
}));
// The shared viewer catalog a new or replacement box's picker refreshes (no box id yet).
const shared = vi.hoisted(() => ({ revalidate: vi.fn() }));
vi.mock('../providers/useBackendChoices', () => ({ revalidateBackendChoices: () => shared.revalidate() }));
vi.mock('../chat/useChatModelOptions', async () => {
  const { chatModelOptions } = await import('../chat/composer');
  return {
    useAutomationVercelModels: () => catalog.scoped,
    // As the real hook does when a box is scoped: the box's catalog replaces the viewer's, before
    // `automationModelOptions` re-adds the current pick.
    useChatModelOptions: ({ vercelModels, vercelHarness }: { vercelModels?: ModelChoice[]; vercelHarness?: 'claude' | 'codex' } = {}) => chatModelOptions([], [], vercelModels ?? [], vercelHarness),
  };
});

import { AutomationModelField } from './AutomationModelField';

// Automations run Gateway models on Claude Code, including at Read only.
const MUSE = 'vercel:meta/muse-ember';

/** A create form's field: a Vercel pick, for the box that will run it, whose catalog no longer offers it. */
async function render(onPick: (model: string, label: string) => void) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  await act(async () => {
    root.render(<AutomationModelField value={MUSE} full vercelBox="box-1" fallbackUnavailable onPick={onPick} />);
  });
  return { container, root };
}

beforeEach(() => {
  catalog.scoped = { models: [], pending: false, failed: false, reload: () => {} };
  shared.revalidate.mockClear();
});

it('falls back to Sonnet when the box catalog answers without the selected Vercel model', async () => {
  const onPick = vi.fn();
  const { container, root } = await render(onPick);
  try {
    expect(onPick).toHaveBeenCalledWith('sonnet', 'Sonnet 5.5');
    // The controlled value stays the parent's until it applies the fallback.
    expect(container.querySelector('select')?.value).toBe(MUSE);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps the current selection when the box catalog lookup fails', async () => {
  catalog.scoped = { models: [], pending: false, failed: true, reload: () => {} };
  const onPick = vi.fn();
  const { container, root } = await render(onPick);
  try {
    expect(onPick).not.toHaveBeenCalled();
    expect(container.querySelector('select')?.value).toBe(MUSE);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

/** A new or replacement box's field: no box id yet, so the picker refreshes the shared viewer catalog. */
async function renderNewBox(onPick: (model: string, label: string) => void) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  await act(async () => {
    root.render(<AutomationModelField value={MUSE} full fallbackUnavailable onPick={onPick} />);
  });
  return { container, root };
}

it('revalidates the shared catalog and the viewer\'s eligibility when a new box\'s picker opens', async () => {
  // A key added or removed since the last open changes what a box with no id yet is offered, so the
  // eligibility read must refresh with the shared catalog, not only the catalog.
  const reload = vi.fn();
  catalog.scoped = { models: [], pending: false, failed: false, reload };
  const onPick = vi.fn();
  const { container, root } = await renderNewBox(onPick);
  try {
    const select = container.querySelector('select')!;
    await act(async () => { select.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); });
    expect(shared.revalidate).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('reloads the box\'s own catalog when a scoped picker opens', async () => {
  const reload = vi.fn();
  catalog.scoped = { models: [], pending: false, failed: false, reload };
  const onPick = vi.fn();
  const { container, root } = await render(onPick);
  try {
    const select = container.querySelector('select')!;
    await act(async () => { select.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(shared.revalidate).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('offers Gateway models once in the Read only native selector', async () => {
  const model = { id: 'meta/muse-ember', label: 'Muse Ember' };
  catalog.scoped.models = [model];
  const onPick = vi.fn();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<AutomationModelField value="sonnet" full={false} onPick={onPick} />); });
    const select = container.querySelector('select')!;
    expect(Array.from(select.options).filter(option => option.value === MUSE)).toHaveLength(1);
    await act(async () => { select.value = MUSE; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(onPick).toHaveBeenCalledWith(MUSE, 'Muse Ember');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
