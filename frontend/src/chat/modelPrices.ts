// The model rate rows chat prices engine-unpriced turns with (a Fireworks Auto turn's tokens at
// its serving model's list rates): GET /api/usage/prices, read once per page and cached in the
// module — the rates only change when the backend's price table does, and a turn already priced
// keeps its dollars even if a later read failed. The rows are the backend pricer's own
// (services/usageSpend.ts listPriceRows), so client-side estimates can't drift from the ledger's.
import { usageSpendApi } from '../services/api';
import type { ModelPrices } from './sessionUsage';

let cache: Promise<ModelPrices> | null = null;

/** The price rows, fetched once and held: a failed read clears the cache so a later turn retries. */
export function modelPrices(): Promise<ModelPrices> {
  if (!cache) {
    cache = usageSpendApi.prices().then(p => (Array.isArray(p.rows) ? p.rows : [])).catch(err => {
      cache = null;
      throw err;
    });
  }
  return cache;
}
