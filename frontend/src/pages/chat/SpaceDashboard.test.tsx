// @vitest-environment jsdom
// A dashboard file that changes keeps the view's own state.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpaceDashboard } from './SpaceDashboard';

vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));

type Els = Record<string, object>;
const board = (state: Record<string, unknown>, tabs = [{ id: 'board', label: 'Board' }, { id: 'table', label: 'Table' }]) => JSON.stringify({
  root: 'main',
  elements: {
    main: { type: 'Stack', props: {}, children: ['running', 'note', 'tabs'] },
    running: { type: 'Stat', props: { label: 'Running', value: { $state: '/running' } } },
    note: { type: 'TextField', props: { label: 'Note', value: { $bindState: '/note' } } },
    tabs: { type: 'Tabs', props: { tabs }, children: tabs.map(t => `panel-${t.id}`) },
    ...Object.fromEntries(tabs.map(t => [`panel-${t.id}`, { type: 'Text', props: { text: `${t.label} panel` } }])),
  } as Els,
  state,
});

let root: Root;
let host: HTMLDivElement;
beforeAll(() => {
  // React Aria reads a CSP nonce through CSS.escape, which jsdom lacks.
  const css = globalThis as { CSS?: { escape?: (s: string) => string } };
  css.CSS ??= {};
  css.CSS.escape ??= (v: string) => v.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);
});
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

/** Draws the file's text, as SpaceFileView does on open and on each live reload, and lets the lazy surface load. */
async function draw(text: string) {
  await act(async () => { root.render(<SpaceDashboard path="board.ui.json" text={text} />); });
  for (let i = 0; i < 25 && !host.querySelector('.genui-surface'); i++) await act(async () => { await new Promise(r => setTimeout(r, 20)); });
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
const tab = (label: string) => [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(t => t.textContent === label);
const selectedTab = () => host.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
const statText = () => host.querySelector('.genui-surface')?.textContent ?? '';
function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('SpaceDashboard: a live update', () => {
  it('keeps the open tab when only the data changes, and shows the new data', async () => {
    await draw(board({ running: 2 }));
    expect(selectedTab()).toBe('Board');
    await act(async () => { tab('Table')!.click(); });
    expect(selectedTab()).toBe('Table');
    await draw(board({ running: 7 }));
    expect(statText()).toContain('Running7');
    expect(selectedTab()).toBe('Table');
  });

  it('keeps what was typed into an input the file does not supply', async () => {
    await draw(board({ running: 2 }));
    const input = host.querySelector<HTMLInputElement>('input')!;
    await act(async () => { type(input, 'checked T3'); });
    expect(input.value).toBe('checked T3');
    await draw(board({ running: 3 }));
    expect(statText()).toContain('Running3');
    expect(host.querySelector<HTMLInputElement>('input')!.value).toBe('checked T3');
  });

  it('falls back to the first tab when the open one is gone, for that piece only', async () => {
    await draw(board({ running: 2 }, [{ id: 'board', label: 'Board' }, { id: 'table', label: 'Table' }, { id: 'you', label: 'You' }]));
    await act(async () => { tab('You')!.click(); });
    const input = host.querySelector<HTMLInputElement>('input')!;
    await act(async () => { type(input, 'kept'); });
    await draw(board({ running: 2 }, [{ id: 'board', label: 'Board' }, { id: 'table', label: 'Table' }]));
    expect(selectedTab()).toBe('Board');
    expect(host.querySelector<HTMLInputElement>('input')!.value).toBe('kept');
  });

  it('keeps the last good view, with the error, when the file stops parsing', async () => {
    await draw(board({ running: 2 }));
    await act(async () => { tab('Table')!.click(); });
    await draw('{ "root": "main", "elements": { oops');
    expect(statText()).toContain('Running2');
    expect(selectedTab()).toBe('Table');
    expect(host.querySelector('.genui-stale')?.textContent).toMatch(/can't be drawn as it is now \(.+\); this is the last version that could be/);
    // Fixed again: the note goes, and the view is still the same one.
    await draw(board({ running: 4 }));
    expect(host.querySelector('.genui-stale')).toBeNull();
    expect(statText()).toContain('Running4');
    expect(selectedTab()).toBe('Table');
  });

  it('Source shows the current text, Formatted the view again', async () => {
    await draw(board({ running: 2 }));
    const choice = (label: string) => [...host.querySelectorAll<HTMLElement>('.fv-dash-head button')].find(b => b.textContent === label)!;
    await act(async () => { choice('Source').click(); });
    // Hidden under Source, not unmounted.
    expect(host.querySelector('.genui-surface')!.closest('[hidden]')).not.toBeNull();
    expect(host.querySelector('.cv')?.textContent).toContain('"running": 2'.replace(' ', ''));
    await act(async () => { choice('Formatted').click(); });
    expect(host.querySelector('.cv')).toBeNull();
    expect(host.querySelector('.genui-surface')!.closest('[hidden]')).toBeNull();
  });

  it('keeps choices in a CheckboxGroup whose list the file did not change (a new array on each read)', async () => {
    const file = (running: number) => JSON.stringify({
      root: 'm', state: { regions: ['eu'], running },
      elements: {
        m: { type: 'Stack', props: {}, children: ['s', 'cg'] },
        s: { type: 'Stat', props: { label: 'Running', value: { $state: '/running' } } },
        cg: { type: 'CheckboxGroup', props: { label: 'Regions', value: { $bindState: '/regions' }, options: [{ value: 'eu', label: 'EU' }, { value: 'us', label: 'US' }] } },
      },
    });
    const checked = () => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].filter(i => i.checked).map(i => i.value);
    await draw(file(2));
    expect(checked()).toEqual(['eu']);
    const us = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(i => i.value === 'us')!;
    await act(async () => { us.click(); });
    expect(checked()).toEqual(['eu', 'us']);
    await draw(file(3));
    expect(statText()).toContain('Running3');
    expect(checked()).toEqual(['eu', 'us']);
  });

  it('updates a value whose state key holds a "/"', async () => {
    const file = (n: number) => JSON.stringify({
      root: 's', state: { counts: { 'acme/api': n } },
      elements: { s: { type: 'Stat', props: { label: 'acme/api', value: { $state: '/counts/acme~1api' } } } },
    });
    await draw(file(2));
    expect(statText()).toContain('acme/api2');
    await draw(file(5));
    expect(statText()).toContain('acme/api5');
  });

  it('Source then Formatted finds the view as it was: its tab and the last good version of a broken file', async () => {
    await draw(board({ running: 2 }));
    await act(async () => { tab('Table')!.click(); });
    await draw('{ "root": "main", "elements": { oops');
    const choice = (label: string) => [...host.querySelectorAll<HTMLElement>('.fv-dash-head button')].find(b => b.textContent === label)!;
    await act(async () => { choice('Source').click(); });
    expect(host.querySelector('.cv')?.textContent).toContain('oops');
    await act(async () => { choice('Formatted').click(); });
    expect(host.querySelector('.cv')).toBeNull();
    expect(statText()).toContain('Running2');
    expect(selectedTab()).toBe('Table');
    expect(host.querySelector('.genui-stale')).not.toBeNull();
  });

  it('keeps the drawn file and its source out of session replay', async () => {
    const { REPLAY_BLOCK_CLASS } = await import('../../observability');
    await draw(board({ running: 2 }));
    const root = host.querySelector('.fv-dash')!;
    expect(root.classList.contains(REPLAY_BLOCK_CLASS)).toBe(true);
    const choice = [...host.querySelectorAll<HTMLElement>('.fv-dash-head button')].find(b => b.textContent === 'Source')!;
    await act(async () => { choice.click(); });
    expect(host.querySelector('.cv')!.closest(`.${REPLAY_BLOCK_CLASS}`)).toBe(root);
  });

  it('drops a choice whose checkbox option the file removed, though the file\'s default list is unchanged', async () => {
    const file = (options: string[]) => JSON.stringify({
      root: 'cg', state: { regions: ['eu'] },
      elements: { cg: { type: 'CheckboxGroup', props: { label: 'Regions', value: { $bindState: '/regions' }, options: options.map(v => ({ value: v, label: v.toUpperCase() })) } } },
    });
    const checked = () => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].filter(i => i.checked).map(i => i.value);
    await draw(file(['eu', 'us']));
    const us = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(i => i.value === 'us')!;
    await act(async () => { us.click(); });
    expect(checked()).toEqual(['eu', 'us']);
    await draw(file(['eu']));
    expect(checked()).toEqual(['eu']);
    // The option back: it was cleared from the state, not merely hidden.
    await draw(file(['eu', 'us']));
    expect(checked()).toEqual(['eu']);
  });

  it('takes the file\'s new default when it removes the checked option and changes the default together', async () => {
    const file = (options: string[], regions: string[]) => JSON.stringify({
      root: 'cg', state: { regions },
      elements: { cg: { type: 'CheckboxGroup', props: { label: 'Regions', value: { $bindState: '/regions' }, options: options.map(v => ({ value: v, label: v.toUpperCase() })) } } },
    });
    const checked = () => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].filter(i => i.checked).map(i => i.value);
    await draw(file(['eu', 'us'], ['eu']));
    const us = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(i => i.value === 'us')!;
    await act(async () => { us.click(); });
    await draw(file(['eu', 'fr'], ['fr']));
    expect(checked()).toEqual(['fr']);
  });

  it('keeps a choice two groups split between them, on open and when an unrelated option changes', async () => {
    const file = (europe: string[]) => JSON.stringify({
      root: 'm', state: { regions: ['us'] },
      elements: {
        m: { type: 'Stack', props: {}, children: ['am', 'eu'] },
        am: { type: 'CheckboxGroup', props: { label: 'Americas', value: { $bindState: '/regions' }, options: [{ value: 'us', label: 'US' }] } },
        eu: { type: 'CheckboxGroup', props: { label: 'Europe', value: { $bindState: '/regions' }, options: europe.map(v => ({ value: v, label: v.toUpperCase() })) } },
      },
    });
    const checked = () => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].filter(i => i.checked).map(i => i.value);
    await draw(file(['eu']));
    expect(checked()).toEqual(['us']);
    await draw(file(['eu', 'fr']));
    expect(checked()).toEqual(['us']);
  });

  it('hides what shows only while a state object exists once the file drops that object', async () => {
    const file = (state: Record<string, unknown>) => JSON.stringify({
      root: 'm', state,
      elements: {
        m: { type: 'Stack', props: {}, children: ['t'] },
        t: { type: 'Text', props: { text: 'Filtered' }, visible: { $state: '/filters' } },
      },
    });
    await draw(file({ filters: { team: 'core' } }));
    expect(host.textContent).toContain('Filtered');
    await draw(file({}));
    expect(host.textContent).not.toContain('Filtered');
  });

  describe('a checked choice when the options change', () => {
    const opt = (v: string) => ({ value: v, label: v.toUpperCase() });
    const group = (options: unknown, bind = '/regions') => ({ type: 'CheckboxGroup', props: { label: 'Regions', value: { $bindState: bind }, options } });
    const file = (elements: Record<string, unknown>, state: Record<string, unknown>, children = Object.keys(elements).filter(k => k !== 'm')) =>
      JSON.stringify({ root: 'm', state, elements: { m: { type: 'Stack', props: {}, children }, ...elements } });
    const boxes = () => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    const checked = () => boxes().filter(i => i.checked).map(i => i.value);
    const tick = async (value: string) => { await act(async () => { boxes().find(i => i.value === value)!.click(); }); };

    it('keeps the selection when a CheckboxGroup becomes a multi-select list on the same binding', async () => {
      const options = [opt('eu'), opt('us')];
      await draw(file({ g: group(options) }, { regions: ['eu'] }));
      await tick('us');
      await draw(file({ g: { type: 'SelectList', props: { label: 'Regions', selectionMode: 'multiple', value: { $bindState: '/regions' }, options } } }, { regions: ['eu'] }));
      const selected = [...host.querySelectorAll('[role="option"][aria-selected="true"]')].map(o => o.textContent);
      expect(selected.sort()).toEqual(['EU', 'US']);
    });

    it('counts only the groups the root reaches: a detached group does not keep a removed option', async () => {
      const detached = group([opt('us')]);
      await draw(file({ g: group([opt('eu'), opt('us')]), lost: detached }, { regions: ['eu'] }, ['g']));
      await tick('us');
      await draw(file({ g: group([opt('eu')]), lost: detached }, { regions: ['eu'] }, ['g']));
      await draw(file({ g: group([opt('eu'), opt('us')]), lost: detached }, { regions: ['eu'] }, ['g']));
      expect(checked()).toEqual(['eu']);
    });

    it('keeps the selection when the same options move into the file\'s state', async () => {
      const options = [opt('eu'), opt('us')];
      await draw(file({ g: group(options) }, { regions: ['eu'] }));
      await tick('us');
      await draw(file({ g: group({ $state: '/offered' }) }, { regions: ['eu'], offered: options }));
      expect(checked()).toEqual(['eu', 'us']);
    });

    it('does not bring back a nested selection the file dropped along with its object', async () => {
      await draw(file({ g: group([opt('eu'), opt('us')], '/filters/regions') }, { filters: { regions: ['eu'] } }));
      await draw(file({ g: group([opt('eu')], '/filters/regions') }, {}));
      expect(checked()).toEqual([]);
    });
  });

  it('leaves no open popover over the source when Source is chosen', async () => {
    const file = JSON.stringify({
      root: 'm', state: { team: 'core' },
      elements: {
        m: { type: 'Stack', props: {}, children: ['s'] },
        s: { type: 'Select', props: { label: 'Team', value: { $bindState: '/team' }, options: [{ value: 'core', label: 'Core' }, { value: 'web', label: 'Web' }] } },
      },
    });
    await draw(file);
    const trigger = host.querySelector<HTMLElement>('.genui-surface button[aria-haspopup="listbox"]')!;
    await act(async () => { trigger.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();
    const source = [...host.querySelectorAll<HTMLElement>('.fv-dash-head [role="radio"], .fv-dash-head button')].find(b => b.textContent === 'Source')!;
    await act(async () => { source.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    const open = [...document.body.querySelectorAll('[role="listbox"]')].filter(l => !l.closest('[hidden]'));
    expect(open).toEqual([]);
  });

  it('shows what depends on an object the file drops, then brings back empty', async () => {
    const file = (state: Record<string, unknown>) => JSON.stringify({
      root: 'm', state,
      elements: {
        m: { type: 'Stack', props: {}, children: ['t'] },
        t: { type: 'Text', props: { text: 'Filtered' }, visible: { $state: '/filters' } },
      },
    });
    await draw(file({ filters: { team: 'core' } }));
    await draw(file({}));
    expect(host.textContent).not.toContain('Filtered');
    await draw(file({ filters: {} }));
    expect(host.textContent).toContain('Filtered');
  });

  it('draws its popovers on the page, outside any clipping pane, in a layer it hides under Source and keeps out of replay', async () => {
    const file = JSON.stringify({
      root: 'm', state: { team: 'core' },
      elements: {
        m: { type: 'Stack', props: {}, children: ['s'] },
        s: { type: 'Select', props: { label: 'Team', value: { $bindState: '/team' }, options: [{ value: 'core', label: 'Core' }, { value: 'web', label: 'Web' }] } },
      },
    });
    await draw(file);
    await act(async () => { host.querySelector<HTMLElement>('.genui-surface button[aria-haspopup="listbox"]')!.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    const list = document.body.querySelector('[role="listbox"]')!;
    expect(host.contains(list)).toBe(false);
    const { REPLAY_BLOCK_CLASS } = await import('../../observability');
    const layer = list.closest('.fv-dash-layers') as HTMLElement;
    expect(layer?.parentElement).toBe(document.body);
    expect(layer.classList.contains(REPLAY_BLOCK_CLASS)).toBe(true);
    expect(layer.hidden).toBe(false);
    act(() => root.unmount());
    expect(document.body.querySelector('.fv-dash-layers')).toBeNull();
    root = createRoot(host);
  });

  it('keeps what was typed into an unset nested field when the file adds a sibling value', async () => {
    const file = (state: Record<string, unknown>) => JSON.stringify({
      root: 'm', state,
      elements: {
        m: { type: 'Stack', props: {}, children: ['q', 't'] },
        q: { type: 'TextField', props: { label: 'Query', value: { $bindState: '/filters/query' } } },
        t: { type: 'Text', props: { text: { $state: '/filters/team' } } },
      },
    });
    await draw(file({}));
    const input = host.querySelector<HTMLInputElement>('input')!;
    await act(async () => { type(input, 'open incidents'); });
    await draw(file({ filters: { team: 'Core' } }));
    expect(host.querySelector<HTMLInputElement>('input')!.value).toBe('open incidents');
    expect(host.textContent).toContain('Core');
  });
});

