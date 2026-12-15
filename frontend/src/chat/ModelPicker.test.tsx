// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ModelPicker } from './ModelPicker';
import { chatModelOptions } from './composer';

vi.mock('../providers/useBackendChoices', () => ({ revalidateBackendChoices: () => {} }));
vi.mock('../launchpad/sprite', () => ({ ensureLaunchPadSprite: async () => {} }));

it('searches the gateway catalog and keeps the exact model ID when selected', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const options = chatModelOptions([], [], Array.from({ length: 260 }, (_, i) => ({
    id: `provider/model-${i}`, label: `Model ${i}`, context: 128_000,
    ...(i === 258 ? { vercel: { unavailableReason: 'no-zdr' as const } } : {}),
    ...(i === 259 ? { vercel: { description: 'A reasoning model.', maxOutput: 16_000, tags: ['reasoning'], pricing: { input: 0.2, output: 0.4 } } } : {}),
  })));
  const choose = vi.fn();
  const Harness = () => {
    const [open, setOpen] = useState(true);
    return <ModelPicker model="sonnet" options={options} open={open} onOpenChange={setOpen} onChange={choose} />;
  };
  try {
    await act(async () => { root.render(<Harness />); });
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(document.activeElement).toBe(search);
    const type = async (text: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, text);
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await type('missing model');
    expect(container.textContent).toContain('No models match your search.');
    await type('provider/model-258');
    const filter = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(filter.checked).toBe(true);
    expect(container.textContent).toContain('No models match your search.');
    await act(async () => { filter.click(); });
    const unavailable = container.querySelector<HTMLElement>('[role="option"]')!;
    expect(unavailable.getAttribute('aria-disabled')).toBe('true');
    expect(unavailable.textContent).toContain('No zero data retention route');
    await act(async () => {
      unavailable.click();
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(choose).not.toHaveBeenCalled();
    await act(async () => { filter.click(); });
    expect(container.textContent).not.toContain('provider/model-258');
    expect(container.textContent).toContain('No models match your search.');
    await type('provider/model-259');
    const results = [...container.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(results).toHaveLength(1);
    expect(results[0].textContent).toContain('A reasoning model.');
    expect(results[0].textContent).toContain('128K context16K max output');
    expect(results[0].textContent).toContain('$0.20 input$0.40 output');
    await act(async () => { results[0].click(); });
    expect(choose).toHaveBeenCalledWith('codex:provider/model-259');
    expect(container.querySelector('input[type="search"]')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('button'));
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it('keeps Codex, Claude, Fireworks and Vercel in order when sorting Vercel models', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const options = chatModelOptions(
    [{ id: 'fireworks-model', label: 'Fireworks model' }],
    [{ id: 'gpt-model', label: 'Native Codex model' }],
    [{ id: 'provider/z', label: 'Z Gateway model' }, { id: 'provider/a', label: 'A Gateway model' }],
  );
  const modelRows = () => [...container.querySelectorAll('[role="option"]')].map(row => row.textContent);
  const expectedRows = (gatewayLabels: string[]) => [
    'Native Codex model', ...chatModelOptions([]).map(option => option.label), 'Fireworks model',
    ...gatewayLabels.map(label => expect.stringContaining(label)),
  ];
  try {
    await act(async () => {
      root.render(<ModelPicker model="sonnet" options={options} open onOpenChange={vi.fn()} onChange={vi.fn()} />);
    });
    expect(modelRows()).toEqual(expectedRows(['Z Gateway model', 'A Gateway model']));

    const sort = container.querySelector<HTMLSelectElement>('select')!;
    await act(async () => {
      sort.value = 'name';
      sort.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(modelRows()).toEqual(expectedRows(['A Gateway model', 'Z Gateway model']));
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it('explains Fireworks Auto in its row', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const options = chatModelOptions([{
    id: 'auto',
    label: 'Fireworks Auto',
    kind: 'auto',
    description: 'Fireworks picks the model for each turn; that model handles the whole turn, including tool calls.',
  }]);
  try {
    await act(async () => {
      root.render(<ModelPicker model="fireworks:auto" options={options} open onOpenChange={vi.fn()} onChange={vi.fn()} />);
    });
    const row = [...container.querySelectorAll('[role="option"]')].find(el => el.textContent?.includes('Fireworks Auto'))!;
    expect(row).toBeTruthy();
    expect(row.textContent).toContain('Fireworks Auto');
    expect(row.textContent).toContain('Fireworks picks the model for each turn');
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
