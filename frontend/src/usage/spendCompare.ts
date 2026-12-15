// A chat's spend on a cheaper model, for its spend popover (SessionSpend.tsx): pure. The
// route's `compare` (GET /api/usage/spend/sessions?compare=1) as rows to show: where the dollars went by token
// class, and the models whose figure for the same tokens is lower than what the chat cost. An estimate: the same
// tokens and cache hits at each model's list price, never above what a row cost.
import type { SessionSpendCompare } from '../services/api';

export type TokenClass = 'cacheRead' | 'cacheWrite' | 'output' | 'input';
/** The classes in the popover's order: cache first, since that's where most of an Opus chat's cost goes. */
export const CLASS_ORDER: readonly TokenClass[] = ['cacheRead', 'cacheWrite', 'output', 'input'];
export const CLASS_WORDS: Record<TokenClass, string> = { cacheRead: 'Cache reads', cacheWrite: 'Cache writes', output: 'Output', input: 'Fresh input' };

export interface ClassRow { key: TokenClass; label: string; usd: number; share: number }
export interface AltRow { model: string; label: string; backend: string | null; usd: number; saving: number }
export interface CompareView { classes: ClassRow[]; alts: AltRow[] }

/** Below this a model saves nothing worth a row: within half a cent of what the chat cost. */
const SAVES_FROM_USD = 0.005;

/** "Fireworks" for a backend the picker names, nothing for the default one. */
export function backendWords(backend: string | null): string | null {
  if (!backend) return null;
  return backend === 'fireworks' ? 'Fireworks' : backend[0].toUpperCase() + backend.slice(1);
}

/**
 * The popover's rows for a chat that cost `usd`: each class with its share, and each model that would have cost
 * less, in the picker's order, with its saving (0.35 for 35% less). Null with nothing to show.
 */
export function compareView(usd: number, c: SessionSpendCompare | undefined): CompareView | null {
  if (!c || !(usd > 0)) return null;
  const total = CLASS_ORDER.reduce((s, k) => s + (c.classes[k] ?? 0), 0);
  const classes = CLASS_ORDER.map(key => ({ key, label: CLASS_WORDS[key], usd: c.classes[key] ?? 0, share: total > 0 ? (c.classes[key] ?? 0) / total : 0 }))
    .filter(r => r.usd > 0);
  const alts = c.alt
    .filter(a => Number.isFinite(a.usd) && a.usd < usd - SAVES_FROM_USD)
    .map(a => ({ ...a, saving: 1 - a.usd / usd }));
  return { classes, alts };
}

/** "−35%": a saving as the popover says it; one that rounds to no percent at all is "−<1%", never "−0%" (Bugbot, #2668). */
export const savingWords = (saving: number) => (saving < 0.005 ? '−<1%' : `−${Math.round(saving * 100)}%`);
