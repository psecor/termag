// The contract between an agent process dashboard's data and the space file
// view (Q8). The backend fills a
// dashboard file's declared state paths with its views
// (backend/src/services/agentProcesses/dashboard/data.ts) and keeps the result
// within limits it can't import from here (dashboard/limits.ts). This holds
// those limits to the frontend's, and draws the sample file
// (dashboard/testdata/sample.ui.json, the one the docs show) with the
// backend's fixture views in it (sample.views.json, from its projection
// test), put in the way the viewer puts them (dashboardData.ts withValues):
// readSpec with no notes, then every drawn element's props, resolved from
// state (and from each item, inside the board's repeat), against its
// component's schema.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { evaluateVisibility, resolveElementProps, type VisibilityCondition } from '@json-render/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DASHBOARD_LIMITS } from '../../../../backend/src/services/agentProcesses/dashboard/limits';
import { withValues } from '../dashboardData';
import { propsSchema } from './catalog';
import { REPEAT_MAX_ITEMS, SPEC_MAX_CHARS, readSpec } from './spec';

const TESTDATA = join(__dirname, '../../../../backend/src/services/agentProcesses/dashboard/testdata');
const SAMPLE = readFileSync(join(TESTDATA, 'sample.ui.json'), 'utf8');
const VIEWS = JSON.parse(readFileSync(join(TESTDATA, 'sample.views.json'), 'utf8')) as Record<string, unknown>;
const BOUND = (JSON.parse(SAMPLE) as { sources: { views: Record<string, string> } }).sources.views;

const shapeOf = (type: string) => (propsSchema(type) as z.ZodObject).shape;

describe("the dashboard data's limits (backend dashboard/limits.ts)", () => {
  it("are readSpec's and the catalog's", () => {
    expect(DASHBOARD_LIMITS.maxChars).toBe(SPEC_MAX_CHARS);
    expect(DASHBOARD_LIMITS.maxRepeatItems).toBe(REPEAT_MAX_ITEMS);
    expect((shapeOf('Table').rows as z.ZodArray).safeParse(Array(DASHBOARD_LIMITS.maxRowsPerTable).fill({})).success).toBe(true);
    expect((shapeOf('Timeline').events as z.ZodArray).safeParse(Array(DASHBOARD_LIMITS.maxTimelineEvents + 1).fill({ id: 'a', time: 't', title: 't' })).success).toBe(false);
  });
});

describe.each([
  ['as written (its own placeholder state)', SAMPLE],
  ['with the backend\'s views in', withValues(SAMPLE, Object.fromEntries(Object.entries(BOUND).map(([view, path]) => [path, VIEWS[view]])))],
])('the sample dashboard file, %s', (_name, text) => {
  it('reads as a spec, with nothing left out', () => {
    const read = readSpec(text, false);
    expect(read.ok, read.ok ? '' : read.reason).toBe(true);
    if (read.ok) expect(read.notes).toEqual([]);
  });

  it("draws: every visible element's props, resolved from state and each repeated item, pass its component's schema", () => {
    const read = readSpec(text, false);
    if (!read.ok) throw new Error(read.reason);
    const state = read.spec.state ?? {};
    const drawn = new Set<string>();
    const visit = (key: string, item?: { value: unknown; index: number; base: string }) => {
      const el = read.spec.elements[key] as (typeof read.spec.elements)[string] & { repeat?: { statePath: string } };
      const ctx = { stateModel: state, ...(item ? { repeatItem: item.value, repeatIndex: item.index, repeatBasePath: item.base } : {}) };
      if (!el || !evaluateVisibility((el as { visible?: VisibilityCondition }).visible, ctx)) return;
      drawn.add(key);
      const { __repeat: _r, ...props } = resolveElementProps(el.props as Record<string, unknown>, ctx) as Record<string, unknown>;
      const parsed = propsSchema(el.type)!.safeParse(props);
      expect(parsed.success, `${key} (${el.type}): ${parsed.success ? '' : parsed.error.message}`).toBe(true);
      if (el.repeat) {
        const items = (el.repeat.statePath.split('/').slice(1).reduce<unknown>((v, k) => (v as Record<string, unknown>)?.[k], state) ?? []) as unknown[];
        items.forEach((value, index) => { for (const c of el.children ?? []) visit(c, { value, index, base: `${el.repeat!.statePath}/${index}` }); });
      } else {
        for (const c of el.children ?? []) visit(c, item);
      }
    };
    visit(read.spec.root);
    expect(drawn.size).toBeGreaterThan(15);
    // With lanes in, each is drawn through the repeat: its Card and its Table.
    if (((state.board as { lanes?: unknown[] } | undefined)?.lanes ?? []).length) expect([...drawn]).toEqual(expect.arrayContaining(['lane', 'lane-rows']));
  });
});
