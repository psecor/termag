import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DEFAULT_CONFIG, DEFAULT_POOLS, DEFAULT_PRICES, PRICES_BY_VERSION } from './config';
import { priceFor } from '../../modelPricing';
import type { Pool } from './model';
// A sample of the pools an admin would set up, for these tests only; the
// figures are made up.
const EPD = 'Engineering';
const SAMPLE_POOLS: Array<Omit<Pool, 'id'>> = [
  { name: 'Cursor', kind: 'contract', providers: ['cursor'], annualUsd: 120_000, boxes: null, boxCostUsd: null, usersPerBox: null,
    share: 'proportional', shareValue: null, populationLabel: EPD, populationSize: 120, allocation: 'even', startDate: null, endDate: null,
    note: 'Sample contract.', sort: 10 },
  { name: 'Devin', kind: 'contract', providers: ['devin'], annualUsd: 30_000, boxes: null, boxCostUsd: null, usersPerBox: null,
    share: 'proportional', shareValue: null, populationLabel: EPD, populationSize: 120, allocation: 'even', startDate: null, endDate: null,
    note: 'Sample contract.', sort: 20 },
  { name: 'Inference box', kind: 'infra', providers: ['pi'], annualUsd: null, boxes: 1, boxCostUsd: 50_000, usersPerBox: 30,
    share: 'full', shareValue: null, populationLabel: null, populationSize: null, allocation: 'by-tokens', startDate: null, endDate: null,
    note: 'One inference box shared by every model on it.', sort: 30 },
];

// Seeding and saving the spend model against in-memory
// tables behind a minimal prisma.

type Settings = { id: string; seeded: boolean; loadedCostUsd: number; orgHeadcount: number; modelMix: unknown; updatedAt: Date; pricesVersion: number };
type PoolRow = Record<string, unknown> & { id: string };
let settings: Settings | null = null;
let prices: Array<Record<string, unknown>> = [];
let pools: PoolRow[] = [];
let nextId = 0;
let raceOnUpsert = false;

const blankSettings = (): Settings => ({ id: 'settings', seeded: false, loadedCostUsd: 500000, orgHeadcount: 626, modelMix: {}, updatedAt: new Date(0), pricesVersion: 1 });
const p2002 = () => Object.assign(new Error('unique'), { code: 'P2002' });
const prismaMock = {
  spendSettings: {
    upsert: vi.fn(async () => {
      if (raceOnUpsert) { raceOnUpsert = false; settings ??= blankSettings(); throw p2002(); }
      settings ??= blankSettings(); return settings;
    }),
    findUniqueOrThrow: vi.fn(async () => { if (!settings) throw new Error('missing'); return settings; }),
    updateMany: vi.fn(async ({ where, data }: { where: { seeded?: boolean; pricesVersion?: { lt: number } }; data: Partial<Settings> }) => {
      if (!settings) return { count: 0 };
      if (where.seeded !== undefined && settings.seeded !== where.seeded) return { count: 0 };
      if (where.pricesVersion !== undefined && !(settings.pricesVersion < where.pricesVersion.lt)) return { count: 0 };
      Object.assign(settings, data); return { count: 1 };
    }),
    update: vi.fn(async ({ data }: { data: Partial<Settings> }) => Object.assign(settings!, data)),
  },
  modelPrice: {
    createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => { prices.push(...data); return { count: data.length }; }),
    deleteMany: vi.fn(async () => { const count = prices.length; prices = []; return { count }; }),
    findMany: vi.fn(async () => [...prices]),
  },
  spendPool: {
    createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => { for (const d of data) pools.push({ ...d, id: `pool${++nextId}` }); return { count: data.length }; }),
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => { const r = { ...data, id: `pool${++nextId}` }; pools.push(r); return r; }),
    deleteMany: vi.fn(async ({ where }: { where: { id: { notIn: string[] } } }) => { pools = pools.filter(p => where.id.notIn.includes(p.id)); return { count: 0 }; }),
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => pools.find(p => p.id === where.id) ?? null),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(pools.find(p => p.id === where.id)!, data)),
    findMany: vi.fn(async () => [...pools].sort((a, b) => (a.sort as number) - (b.sort as number))),
  },
  $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prismaMock)),
};
vi.mock('../../../db', () => ({ prisma: prismaMock }));

const { getSpendConfig, saveSpendConfig } = await import('./queries');

beforeEach(() => {
  settings = null; prices = []; pools = []; nextId = 0; raceOnUpsert = false;
  vi.clearAllMocks();
});

describe('ensureSeeded (via getSpendConfig)', () => {
  it('seeds the defaults once', async () => {
    const first = await getSpendConfig();
    expect(first.prices).toHaveLength(DEFAULT_PRICES.length);
    expect(first.pools.map(p => p.name)).toEqual(DEFAULT_POOLS.map(p => p.name));
    expect(first.config.modelMix).toEqual(DEFAULT_CONFIG.modelMix);
    await getSpendConfig();
    expect(prismaMock.spendPool.createMany).toHaveBeenCalledTimes(1);
    expect(pools).toHaveLength(DEFAULT_POOLS.length);
  });
  it('seeds Sonnet 5.5 at the rates Usage prices it at, and leaves an admin row it seeded before alone', async () => {
    // A fresh install: Admin › Spend's Sonnet 5.5 row matches services/modelPricing.ts ($0.10/M cache reads).
    const fresh = (await getSpendConfig()).prices.find(p => p.model === 'claude-sonnet-5-5')!;
    const catalog = priceFor('claude-sonnet-5-5');
    expect(fresh).toMatchObject({ input: catalog.input, output: catalog.output, cacheRead: 0.1, cacheWrite: catalog.cacheWrite });
    // An install seeded at v1 with the old $0.20 keeps it: the top-up never re-runs v1, so an admin's table is theirs.
    // A copy, not the seeded object: the mock stores DEFAULT_PRICES' own rows, which other tests read.
    prices = prices.map(p => (p.model === 'claude-sonnet-5-5' ? { ...p, cacheRead: 0.2 } : p));
    settings!.pricesVersion = 1;
    expect((await getSpendConfig()).prices.find(p => p.model === 'claude-sonnet-5-5')).toMatchObject({ cacheRead: 0.2 });
    expect(PRICES_BY_VERSION[1].find(p => p.model === 'claude-sonnet-5-5')!.cacheRead).toBe(0.1);
  });
  it('re-reads the row when a concurrent first read won the insert', async () => {
    raceOnUpsert = true;
    const r = await getSpendConfig();
    expect(r.pools).toHaveLength(DEFAULT_POOLS.length);
    expect(prismaMock.spendSettings.findUniqueOrThrow).toHaveBeenCalled();
  });
  it('does not re-seed once an admin has emptied the pools', async () => {
    await getSpendConfig();
    await saveSpendConfig({ config: DEFAULT_CONFIG, prices: [], pools: [] });
    const r = await getSpendConfig();
    expect(r.pools).toEqual([]);
    expect(r.prices).toEqual([]);
  });
  it('tops up default price rows an orchestrator that seeded before them lacks, once', async () => {
    await getSpendConfig();
    // The upgrade path: the row seeded at v1 (the migration defaults the new
    // column to 1, so the top-up never re-runs v1 — an admin's deletion stays)
    // and its table holds no Fireworks rows and no Fable 5.2 row (v3).
    settings!.pricesVersion = 1;
    prices = prices.filter(p => p.provider !== 'fireworks' && p.model !== 'claude-fable-5-2');
    const r = await getSpendConfig();
    const fireworks = DEFAULT_PRICES.filter(p => p.provider === 'fireworks');
    expect(r.prices.filter(p => p.provider === 'fireworks')).toHaveLength(fireworks.length);
    expect(r.prices.filter(p => p.model === 'claude-fable-5-2')).toHaveLength(1);
    // Only each version's own rows were inserted, one call per version — no
    // Claude catalog re-run (the calls before this point were the seed).
    const topUpCalls = prismaMock.modelPrice.createMany.mock.calls.slice(1);
    expect(topUpCalls.map(([args]) => (args as { data: { model: string }[] }).data.map(p => p.model))).toEqual([
      PRICES_BY_VERSION[2].map(p => p.model),
      PRICES_BY_VERSION[3].map(p => p.model),
    ]);
    const calls = prismaMock.modelPrice.createMany.mock.calls.length;
    await getSpendConfig();
    expect(prismaMock.modelPrice.createMany.mock.calls.length).toBe(calls);
  });
});

describe('saveSpendConfig', () => {
  it('replaces prices, keeps the ids of pools it carries, and drops the rest', async () => {
    await getSpendConfig();
    const seeded = await saveSpendConfig({ config: DEFAULT_CONFIG, prices: DEFAULT_PRICES, pools: SAMPLE_POOLS });
    const [cursor, , infra] = seeded.pools;
    const saved = await saveSpendConfig({
      config: { ...DEFAULT_CONFIG, loadedCostUsd: 400000 },
      prices: [DEFAULT_PRICES[0]],
      pools: [{ ...cursor, annualUsd: 450000 }, { ...infra }, { ...SAMPLE_POOLS[1], name: 'Devin (new)' }],
    });
    expect(saved.config.loadedCostUsd).toBe(400000);
    expect(saved.prices).toHaveLength(1);
    const byName = Object.fromEntries(saved.pools.map(p => [p.name, p]));
    expect(byName.Cursor).toMatchObject({ id: cursor.id, annualUsd: 450000 });
    expect(byName['Inference box'].id).toBe(infra.id);
    expect(byName['Devin (new)'].id).not.toBe(seeded.pools[1].id);
    expect(byName.Devin).toBeUndefined();
  });
  it('creates a pool whose id no longer exists instead of failing', async () => {
    await getSpendConfig();
    const saved = await saveSpendConfig({ config: DEFAULT_CONFIG, prices: [], pools: [{ ...SAMPLE_POOLS[0], id: 'gone' }] });
    expect(saved.pools).toHaveLength(1);
    expect(saved.pools[0].id).not.toBe('gone');
  });
});
