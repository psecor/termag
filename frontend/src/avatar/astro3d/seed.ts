// Identity → a head's config, by drawing from data.ts's tables in SEED_DRAWS
// order. The order, weights and the retired options are the designer's, so a
// name gets the same head it has on the approved plan page.
import { pick, seededRng, type Rng } from '../seed';
import { avatarSeed, type AvatarIdentity } from '../types';
import { entry, PARTS, TEMPLATES, type PartKey, type PartValue } from './data';

export type HeadConfig = { [K in PartKey]: PartValue<K> } & {
  seed: string;
  template: string;
  /** A sticker on the helmet. */
  patch: boolean;
  /** A glass bubble over an alien's head. */
  bubble: boolean;
  /** Seconds the head's idle cycle is offset by, so a row of heads doesn't move in step. */
  phase: number;
};

type Drawn = Omit<HeadConfig, 'seed' | 'template'>;

/**
 * One draw. Every entry consumes exactly one value from the generator, so the
 * draws after it never shift. Options a design round retired stay in their
 * list (to keep the weights) and `remap` turns them into a current value;
 * `skip` entries are draws whose part no longer exists.
 *
 * The option lists are written out here rather than read from PARTS, so
 * adding a part to PARTS (and the shader) never reshuffles existing names:
 * a new part is reachable through a template or an override until someone
 * deliberately reseeds (seed.test.ts checks every seeded value is a PARTS one).
 */
type SeedDraw =
  | { key: keyof Drawn; options: readonly (string | number | boolean)[]; weights?: readonly number[]; remap?: Readonly<Record<string, string | boolean>> }
  | { skip: string }
  | { key: 'phase'; seconds: number };

const PATCHES = ['none', 'osmo', 'star', 'bolt', 'moon', 'planet', 'heart', 'check', 'flag', 'code'];

export const SEED_DRAWS: readonly SeedDraw[] = [
  { key: 'species', options: ['astronaut', 'alien'], weights: [7, 3] },
  { key: 'energy', options: ['calm', 'steady', 'bouncy'], weights: [3, 4, 3] },
  { key: 'quirk', options: ['glance', 'wink', 'nod', 'boing', 'spin', 'peek'] },
  { key: 'accent', options: ['lime', 'cyan', 'blue', 'purple', 'pink', 'orange', 'green', 'yellow', 'coral'] },
  { skip: 'backdrop (round 2)' },
  { key: 'helmet', options: ['round', 'egg', 'wide', 'boxy', 'dome'], weights: [4, 2, 2, 2, 2] },
  { key: 'shell', options: ['white', 'cream', 'graphite', 'lilac', 'mint', 'peach', 'sky', 'butter'], weights: [6, 2, 2, 1, 1, 1, 1, 1] },
  { key: 'crest', options: ['none', 'ridge', 'fin', 'stripe', 'double'], weights: [2, 4, 2, 2, 1] },
  { key: 'ears', options: ['cups', 'discs', 'square', 'stalks', 'headphones', 'none'], weights: [4, 2, 2, 1, 2, 1] },
  { key: 'visor', options: ['classic', 'round', 'band', 'tall', 'goggles', 'porthole', 'shield'], weights: [6, 2, 2, 2, 2, 1, 2], remap: { shield: 'classic' } },
  { key: 'tint', options: ['black', 'violet', 'navy', 'teal', 'gold', 'mirror'], weights: [6, 2, 2, 1, 1, 1] },
  { key: 'face', options: ['eyes', 'blank', 'monogram'], weights: [7, 0, 2], remap: { monogram: 'eyes' } },
  { key: 'eyes', options: ['dots', 'ovals', 'pills', 'squares', 'mono', 'arcs'] },
  { key: 'mouth', options: ['none', 'smile', 'grin', 'o', 'cat'], weights: [4, 3, 1, 1, 1], remap: { cat: 'smile' } },
  { key: 'shine', options: ['streak', 'double', 'glint', 'planet', 'stars'], weights: [5, 2, 2, 1, 1], remap: { planet: 'stars' } },
  { key: 'antenna', options: ['none', 'whip', 'twin', 'coil', 'dish', 'flag'], weights: [4, 3, 1, 1, 1, 1], remap: { coil: 'stub' } },
  {
    key: 'gear', options: ['none', 'beanie', 'propeller', 'cap', 'bow', 'headset', 'loupe', 'pencil', 'monitor'],
    // headset and loupe come only with a template; pencil and monitor were retired
    weights: [7, 1.1, 1, 0.9, 0.9, 0, 0, 0, 0], remap: { headset: 'none', loupe: 'none', pencil: 'none', monitor: 'none' },
  },
  {
    key: 'decal', options: ['none', 'stripes', 'number', 'stickers', 'tape', 'scuffs'], weights: [4, 2, 1, 2, 1, 1],
    remap: { none: 'none', stripes: 'stripe', number: 'twotone', stickers: 'dots', tape: 'none', scuffs: 'none' },
  },
  { key: 'patch', options: PATCHES, weights: [2, 3, 1, 1, 1, 1, 1, 1, 1, 1], remap: Object.fromEntries(PATCHES.map(p => [p, p !== 'none'])) },
  { skip: 'collar (round 2; there is no body now)' },
  { skip: 'name tape (round 2)' },
  { key: 'head', options: ['ghost', 'ball', 'bean', 'drop', 'block', 'noodle', 'wide'], weights: [4, 2, 2, 2, 1, 1, 2] },
  { key: 'skin', options: ['white', 'mint', 'lilac', 'peach', 'sky', 'lime', 'pink'], weights: [6, 1, 1, 1, 1, 1, 1] },
  { key: 'eyeCount', options: [1, 2, 3], weights: [5, 3, 2] },
  { key: 'eyeStyle', options: ['sparkle', 'dot', 'ring', 'sleepy', 'lashes'], weights: [5, 2, 1, 1, 1], remap: { sleepy: 'sparkle', lashes: 'sparkle' } },
  { key: 'alienMouth', options: ['smile', 'grin', 'o', 'tongue', 'fang'], weights: [5, 2, 1, 1, 1], remap: { fang: 'smile' } },
  { key: 'top', options: ['none', 'one', 'two', 'curly', 'nubs', 'fins'], weights: [3, 2, 2, 1, 1, 1] },
  { key: 'spots', options: ['none', 'freckles', 'blush', 'stripes', 'patches'], weights: [3, 2, 2, 1, 1], remap: { freckles: 'blush' } },
  { key: 'bubble', options: [true, false], weights: [1, 3] },
  { skip: 'number (round 2)' },
  { key: 'phase', seconds: 9 },
];

function draw(rng: Rng): Drawn {
  const out: Record<string, unknown> = {};
  for (const d of SEED_DRAWS) {
    if ('skip' in d) { rng(); continue; }
    if ('seconds' in d) { out[d.key] = Math.round(rng() * d.seconds * 1000) / 1000; continue; }
    const v = pick(rng, d.options, d.weights);
    out[d.key] = d.remap && String(v) in d.remap ? d.remap[String(v)] : v;
  }
  return out as Drawn;
}

/** Puts a template's parts on a head. Unknown templates are no template. */
export function withTemplate(cfg: HeadConfig, template: string | undefined): HeadConfig {
  const id = entry(TEMPLATES, template, undefined) ? (template as string) : 'none';
  return { ...cfg, template: id, ...TEMPLATES[id].parts };
}

/** The seeded head for an identity: the same identity always gets the same head. */
export function headFromIdentity(identity: AvatarIdentity, overrides?: Partial<HeadConfig>): HeadConfig {
  const seed = avatarSeed(identity);
  const cfg: HeadConfig = { seed, template: 'none', ...draw(seededRng(seed)) };
  return { ...withTemplate(cfg, identity.template), ...overrides };
}

/**
 * A stable key for a head's look (the renderer contract's data-avatar-look):
 * every part, in PARTS order, so two heads that differ in any part differ here.
 */
export function headKey(cfg: HeadConfig): string {
  const parts = (Object.keys(PARTS) as PartKey[]).map(k => String(cfg[k]));
  return [cfg.template, ...parts, cfg.patch ? 'patch' : '-', cfg.bubble ? 'bubble' : '-'].join(':');
}
