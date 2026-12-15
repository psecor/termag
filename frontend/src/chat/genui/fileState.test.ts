import { describe, expect, it } from 'vitest';
import { droppedChoices, fileStateChanges, pointerSegment } from './fileState';

describe('fileStateChanges', () => {
  it('leaves out a list the file did not change, though it is a new array', () => {
    expect(fileStateChanges({ regions: ['eu'], running: 2 }, { regions: ['eu'], running: 3 })).toEqual({ '/running': 3 });
  });

  it('sets a list or a value the file changed, and unsets one it dropped', () => {
    expect(fileStateChanges({ regions: ['eu'], a: { b: 1, c: 2 } }, { regions: ['eu', 'us'], a: { b: 1 } }))
      .toEqual({ '/regions': ['eu', 'us'], '/a/c': undefined });
  });

  it('escapes a key holding "/" or "~" as one pointer segment', () => {
    expect(pointerSegment('acme/api~v2')).toBe('acme~1api~0v2');
    expect(fileStateChanges({ counts: { 'acme/api': 2 } }, { counts: { 'acme/api': 5 } })).toEqual({ '/counts/acme~1api': 5 });
  });

  it('is empty when nothing in the file changed', () => {
    expect(fileStateChanges({ a: { b: [1, { c: 2 }] } }, { a: { b: [1, { c: 2 }] } })).toEqual({});
  });
});

describe('droppedChoices', () => {
  const group = (bind: string | null, options: unknown, extra: Record<string, unknown> = {}) =>
    ({ type: 'CheckboxGroup', props: { label: 'x', ...(bind ? { value: { $bindState: bind } } : {}), options, ...extra } });
  const opts = (...values: string[]) => values.map(value => ({ value, label: value }));
  /** A root Stack drawing `reached`; `lost` are defined and drawn by no one. */
  const tree = (reached: Record<string, unknown>, lost: Record<string, unknown> = {}) =>
    ({ root: 'root', elements: { root: { type: 'Stack', children: Object.keys(reached) }, ...reached, ...lost } }) as never;
  const get = (state: Record<string, unknown>) => (path: string) => state[path];

  it('takes out a choice whose option the file removed', () => {
    expect(droppedChoices(tree({ g: group('/r', opts('eu', 'us')) }), tree({ g: group('/r', opts('eu')) }), get({ '/r': ['eu', 'us'] }), {})).toEqual({ '/r': ['eu'] });
  });

  it('counts every group on a path: an option another group still shows is no removal', () => {
    const before = tree({ a: group('/r', opts('us')), b: group('/r', opts('eu', 'fr')) });
    const after = tree({ a: group('/r', opts('us', 'fr')), b: group('/r', opts('eu')) });
    expect(droppedChoices(before, after, get({ '/r': ['us', 'fr'] }), {})).toEqual({});
  });

  it('leaves a path the file\'s own state changes to the file, and one above or below it', () => {
    const before = tree({ g: group('/a/r', opts('eu', 'us')) });
    const after = tree({ g: group('/a/r', opts('eu', 'fr')) });
    const value = get({ '/a/r': ['us'] });
    expect(droppedChoices(before, after, value, { '/a/r': ['fr'] })).toEqual({});
    expect(droppedChoices(before, after, value, { '/a': undefined })).toEqual({});
    expect(droppedChoices(before, after, value, { '/a/r/0': 'fr' })).toEqual({});
    expect(droppedChoices(before, after, value, { '/a/other': 1 })).toEqual({ '/a/r': [] });
  });

  it('changes nothing when no option went', () => {
    expect(droppedChoices(tree({ g: group('/r', opts('eu')) }), tree({ g: group('/r', opts('eu', 'us')) }), get({ '/r': ['eu'] }), {})).toEqual({});
  });

  it('counts only the elements the root reaches', () => {
    const lost = { lost: group('/r', opts('us')) };
    expect(droppedChoices(tree({ g: group('/r', opts('eu', 'us')) }, lost), tree({ g: group('/r', opts('eu')) }, lost), get({ '/r': ['us'] }), {})).toEqual({ '/r': [] });
  });

  it('counts the elements under a slot', () => {
    const slotted = (options: unknown) => ({ root: 'root', elements: { root: { type: 'Card', children: [], slots: { footer: ['g'] } }, g: group('/r', options) } }) as never;
    expect(droppedChoices(slotted(opts('eu', 'us')), slotted(opts('eu')), get({ '/r': ['us'] }), {})).toEqual({ '/r': [] });
  });

  it('leaves a path another kind of control also binds', () => {
    const list = { type: 'SelectList', props: { label: 'x', selectionMode: 'multiple', value: { $bindState: '/r' }, options: opts('eu', 'us') } };
    expect(droppedChoices(tree({ g: group('/r', opts('eu', 'us')) }), tree({ g: list }), get({ '/r': ['us'] }), {})).toEqual({});
    expect(droppedChoices(tree({ g: group('/r', opts('eu', 'us')), l: list }), tree({ g: group('/r', opts('eu')), l: list }), get({ '/r': ['us'] }), {})).toEqual({});
  });

  it('leaves a path whose group takes its options from state or is bound per item', () => {
    const fromState = group('/r', { $state: '/offered' });
    expect(droppedChoices(tree({ g: group('/r', opts('eu', 'us')) }), tree({ g: fromState }), get({ '/r': ['us'] }), {})).toEqual({});
    expect(droppedChoices(tree({ g: fromState }), tree({ g: group('/r', opts('eu')) }), get({ '/r': ['us'] }), {})).toEqual({});
    const perItem = (options: unknown) => tree({ g: { type: 'CheckboxGroup', props: { label: 'x', value: { $bindItem: 'regions' }, options } } });
    expect(droppedChoices(perItem(opts('eu', 'us')), perItem(opts('eu')), get({ 'regions': ['us'] }), {})).toEqual({});
  });

  it('leaves a path whose group has an option whose value is an expression', () => {
    const dynamic = [...opts('eu'), { value: { $state: '/home' }, label: 'Home' }];
    expect(droppedChoices(tree({ g: group('/r', dynamic) }), tree({ g: group('/r', opts('eu')) }), get({ '/r': ['us'] }), {})).toEqual({});
    expect(droppedChoices(tree({ g: group('/r', opts('eu', 'us')) }), tree({ g: group('/r', dynamic) }), get({ '/r': ['us'] }), {})).toEqual({});
  });

  it('leaves a path no group binds any more', () => {
    expect(droppedChoices(tree({ g: group('/r', opts('eu', 'us')) }), tree({}), get({ '/r': ['us'] }), {})).toEqual({});
  });
});

describe('fileStateChanges, objects', () => {
  it('clears an object the file dropped at the object, not leaf by leaf', () => {
    expect(fileStateChanges({ keep: 1, filters: { team: 'a', range: { from: 1 } } }, { keep: 1 })).toEqual({ '/filters': undefined });
  });

  it('clears a dropped object inside one the file kept', () => {
    expect(fileStateChanges({ a: { b: { c: 1 }, d: 2 } }, { a: { d: 2 } })).toEqual({ '/a/b': undefined });
  });

  it('clears a dropped empty object', () => {
    expect(fileStateChanges({ a: {} }, {})).toEqual({ '/a': undefined });
  });

  it('sets a value that replaces an object, with nothing cleared under it', () => {
    expect(fileStateChanges({ a: { b: 1 } }, { a: 5 })).toEqual({ '/a': 5 });
  });

  it('sets an object the file adds, empty or not, before its leaves', () => {
    expect(fileStateChanges({}, { filters: {} })).toEqual({ '/filters': {} });
    expect(Object.entries(fileStateChanges({}, { a: { 2026: 1, label: 'x' } }))).toEqual([['/a', {}], ['/a/2026', 1], ['/a/label', 'x']]);
    expect(Object.entries(fileStateChanges({ a: { b: 1 } }, { a: { b: 1, c: {} } }))).toEqual([['/a/c', {}]]);
  });

  it('sets an object over the value it replaces, before its leaves', () => {
    expect(Object.entries(fileStateChanges({ a: 5 }, { a: { b: 1 } }))).toEqual([['/a', {}], ['/a/b', 1]]);
    expect(fileStateChanges({ a: 5 }, { a: {} })).toEqual({ '/a': {} });
  });

  it('keeps an object the viewer\'s input already made where the file adds one', () => {
    const live = (state: Record<string, unknown>) => (path: string) =>
      path.split('/').slice(1).reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], state);
    const typed = live({ filters: { query: 'open incidents' } });
    expect(fileStateChanges({}, { filters: { team: 'Core' } }, typed)).toEqual({ '/filters/team': 'Core' });
    expect(fileStateChanges({}, { filters: { range: { from: 1 } } }, typed)).toEqual({ '/filters/range': {}, '/filters/range/from': 1 });
    expect(fileStateChanges({ filters: 5 }, { filters: { team: 'Core' } }, typed)).toEqual({ '/filters': {}, '/filters/team': 'Core' });
    expect(fileStateChanges({}, { filters: { team: 'Core' } }, live({ filters: 'x' }))).toEqual({ '/filters': {}, '/filters/team': 'Core' });
  });

  it('leaves an object that is unchanged, empty or not, out', () => {
    expect(fileStateChanges({ a: {}, b: { c: 1 } }, { a: {}, b: { c: 1 } })).toEqual({});
  });
});
