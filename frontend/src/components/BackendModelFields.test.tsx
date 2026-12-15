// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { BackendModelFields } from './BackendModelFields';
import type { BackendChoice } from '../services/api';

const AUTO = 'auto';
const KIMI = 'accounts/fireworks/models/kimi-k3';
const DESCRIPTION = 'Fireworks picks the model for each turn.';
const choices: BackendChoice[] = [
  { id: null, label: 'Default', models: [] },
  {
    id: 'fireworks', label: 'Fireworks', models: [
      { id: AUTO, label: 'Fireworks Auto', kind: 'auto', description: DESCRIPTION },
      { id: KIMI, label: 'Kimi K3' },
    ],
  },
];

it('explains Fireworks Auto only while it is the selected model', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const props = { idPrefix: 'test', choices, backend: 'fireworks', onBackend: vi.fn(), onModel: vi.fn() };
  try {
    await act(async () => { root.render(<BackendModelFields {...props} model={AUTO} />); });
    expect(container.textContent).toContain(DESCRIPTION);
    await act(async () => { root.render(<BackendModelFields {...props} model={KIMI} />); });
    expect(container.textContent).not.toContain(DESCRIPTION);
    await act(async () => { root.render(<BackendModelFields {...props} model={null} />); });
    expect(container.textContent).not.toContain(DESCRIPTION);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
