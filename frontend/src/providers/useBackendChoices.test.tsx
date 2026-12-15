// @vitest-environment jsdom
// The shared model catalog: a refresh (a switch to the
// viewer's model access) keeps the last catalog on screen until, and if, the
// new request answers, so a failed refetch never leaves pickers empty.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ models: vi.fn() }));
vi.mock('../services/api', () => ({ providersApi: { models: api.models } }));

import { refreshBackendChoices, resetBackendChoicesForTests, useBackendChoices, useBackendChoicesAnswered } from './useBackendChoices';

const choices = (id: string) => ({ providers: { 'codex-chat': [{ id: null, label: 'Default', models: [{ id }] }] } });

let root: Root;
let host: HTMLDivElement;

function Models() {
  const all = useBackendChoices('codex-chat');
  const answered = useBackendChoicesAnswered();
  return <output>{answered ? 'answered' : 'loading'}:{all.flatMap(c => c.models.map(m => m.id)).join(',')}</output>;
}

const shown = () => host.querySelector('output')!.textContent;
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.models.mockReset();
  resetBackendChoicesForTests();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('backend choices', () => {
  it('keeps the last catalog while a refresh is out, and after it fails', async () => {
    api.models.mockResolvedValueOnce(choices('gpt-6.2-sol'));
    await act(async () => root.render(<Models />));
    await flush();
    expect(shown()).toBe('answered:gpt-6.2-sol');

    let fail!: (reason: unknown) => void;
    api.models.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    await act(async () => { refreshBackendChoices(); });
    await flush();
    // Not answered yet (a stale pick must not be dropped), but the menu does not blink to the defaults.
    expect(shown()).toBe('loading:gpt-6.2-sol');

    await act(async () => { fail(new Error('offline')); });
    await flush();
    // The failure leaves the last catalog up instead of wiping it until something remounts a subscriber.
    expect(shown()).toBe('loading:gpt-6.2-sol');

    api.models.mockResolvedValueOnce(choices('gpt-6.3-sol'));
    await act(async () => { refreshBackendChoices(); });
    await flush();
    expect(shown()).toBe('answered:gpt-6.3-sol');
  });
});
