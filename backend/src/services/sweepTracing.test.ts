import { afterAll, describe, expect, it, vi } from 'vitest';
// Loops that run every 30 s or slower get a trace per tick (traceSweep; the
// tracing gotcha in docs/agents/gotchas.md): without a root, the box RPCs,
// Prisma and AWS calls they make record nothing. These five had none.
const wrapped = vi.hoisted(() => [] as string[]);
vi.mock('./tracing/spans', async (orig) => ({
  ...(await orig<typeof import('./tracing/spans')>()),
  traceSweep: (name: string, fn: (...a: unknown[]) => unknown) => { wrapped.push(name); return fn; },
}));
vi.mock('../db', () => ({ prisma: {} }));

const { startPreviewLinkSweep, stopPreviewLinkSweep } = await import('./previewLinkSweep');
const { startBillPull, stopBillPull } = await import('./boxCost/bill');
const { startToolAutoUpdateSweep, stopToolAutoUpdateSweep } = await import('./toolUpdate/autoRuns');
const { startOrchestratorClaudeSweep, stopOrchestratorClaudeSweep } = await import('./toolUpdate/orchestrator');
const { pumpFleetTick } = await import('./toolUpdate/runs');

afterAll(() => {
  stopPreviewLinkSweep(); stopBillPull(); stopToolAutoUpdateSweep(); stopOrchestratorClaudeSweep();
});

describe('slow loops run each tick in a sweep trace', () => {
  it('wraps the tick of each, once, under its own name', () => {
    wrapped.length = 0; // what importing them wrapped already (the software collector's)
    startPreviewLinkSweep();
    startBillPull();
    startToolAutoUpdateSweep();
    startOrchestratorClaudeSweep();
    expect(wrapped).toEqual(['preview-links', 'box-bill', 'tool-auto-update', 'orchestrator-nightly']);
  });

  it('hands the fleet pacer tick its pump promise, so the root outlives the timer callback', async () => {
    // The mock returns each traceSweep callback as-is, so pumpFleetTick is what
    // runs.ts hands traceSweep. A `() => { void pumpFleet(); }` tick would
    // return undefined and the root would end before any dispatch ran.
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(pumpFleetTick()).resolves.toBeUndefined();
    } finally { quiet.mockRestore(); }
  });
});
