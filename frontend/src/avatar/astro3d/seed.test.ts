import { describe, expect, it } from 'vitest';
import { PARTS, TEMPLATES, type PartKey } from './data';
import { headFromIdentity, headKey, SEED_DRAWS, withTemplate } from './seed';

const NAMES = Array.from({ length: 3000 }, (_, i) => (i % 3 ? `agent-${i}` : `Name ${i}`));

describe('headFromIdentity', () => {
  // Checked against the designer's astro3d.js fromSeed for 5,000 names when it
  // was ported; these pin it, so a change to SEED_DRAWS or seed.ts that
  // would give approved names different heads fails here.
  it('gives the names on the approved plan page the heads they have there', () => {
    expect(headFromIdentity({ name: 'Kit' })).toMatchInlineSnapshot(`
      {
        "accent": "lime",
        "alienMouth": "smile",
        "antenna": "stub",
        "bubble": true,
        "crest": "double",
        "decal": "stripe",
        "ears": "cups",
        "energy": "bouncy",
        "eyeCount": 3,
        "eyeStyle": "dot",
        "eyes": "ovals",
        "face": "eyes",
        "gear": "none",
        "head": "bean",
        "helmet": "wide",
        "mouth": "none",
        "patch": true,
        "phase": 6.359,
        "quirk": "boing",
        "seed": "Kit",
        "shell": "white",
        "shine": "glint",
        "skin": "white",
        "species": "astronaut",
        "spots": "blush",
        "template": "none",
        "tint": "black",
        "top": "none",
        "visor": "band",
      }
    `);
    expect(headKey(headFromIdentity({ name: 'Nova' }))).toMatchInlineSnapshot(`"none:alien:calm:peek:lime:boxy:cream:none:square:tall:black:eyes:ovals:none:streak:flag:none:none:wide:white:1:sparkle:smile:two:patches:-:bubble"`);
    expect(headKey(headFromIdentity({ name: 'Pixel' }))).toMatchInlineSnapshot(`"none:astronaut:bouncy:wink:purple:round:graphite:double:cups:goggles:black:eyes:ovals:none:double:none:none:none:ghost:white:3:sparkle:smile:one:blush:patch:-"`);
    expect(headKey(headFromIdentity({ name: 'agent-42' }))).toMatchInlineSnapshot(`"none:astronaut:calm:peek:blue:wide:graphite:double:stalks:classic:mirror:eyes:squares:none:glint:whip:cap:none:noodle:white:1:sparkle:tongue:two:none:patch:-"`);
  });

  it('is deterministic, and follows the seed over the name', () => {
    expect(headFromIdentity({ name: 'Kit' })).toEqual(headFromIdentity({ name: 'Kit' }));
    const a = headFromIdentity({ name: 'Old name', seed: 'agent-7' });
    const b = headFromIdentity({ name: 'New name', seed: 'agent-7' });
    expect(headKey(b)).toBe(headKey(a));
  });

  it('makes about 30% of heads aliens', () => {
    const aliens = NAMES.filter(name => headFromIdentity({ name }).species === 'alien').length;
    expect(aliens / NAMES.length).toBeGreaterThan(0.27);
    expect(aliens / NAMES.length).toBeLessThan(0.33);
  });

  it('only ever draws current parts, and reaches every seeded one', () => {
    // Parts that only a template puts on a head, or that no draw weights.
    const templateOnly: Partial<Record<PartKey, unknown[]>> = { face: ['blank'], antenna: ['heart'], gear: ['headset', 'loupe'] };
    const seen = new Map<string, Set<unknown>>();
    for (const name of NAMES) {
      const cfg = headFromIdentity({ name }) as unknown as Record<string, unknown>;
      for (const k of Object.keys(PARTS)) {
        if (!seen.has(k)) seen.set(k, new Set());
        seen.get(k)!.add(cfg[k]);
      }
    }
    for (const [k, values] of seen) {
      const options = PARTS[k as PartKey] as readonly unknown[];
      for (const v of values) expect(options, `${k}=${String(v)}`).toContain(v);
      const missing = options.filter(o => !values.has(o) && !(templateOnly[k as PartKey] ?? []).includes(o));
      expect(missing, k).toEqual([]);
    }
  });

  it('distinguishes heads: most names get a look nobody else in the sample has', () => {
    const keys = NAMES.slice(0, 500).map(name => headKey(headFromIdentity({ name })));
    expect(new Set(keys).size).toBeGreaterThan(490);
  });

  it('gives heads that differ in any part different keys', () => {
    const cfg = headFromIdentity({ name: 'Kit' });
    for (const k of Object.keys(PARTS) as PartKey[]) {
      const options = PARTS[k] as readonly unknown[];
      const other = options.find(o => o !== cfg[k]);
      expect(headKey({ ...cfg, [k]: other }), k).not.toBe(headKey(cfg));
    }
    expect(headKey({ ...cfg, patch: !cfg.patch })).not.toBe(headKey(cfg));
    expect(headKey({ ...cfg, bubble: !cfg.bubble })).not.toBe(headKey(cfg));
  });

  it('seeds only values PARTS has, so the frozen seed lists and PARTS agree', () => {
    for (const d of SEED_DRAWS) {
      if (!('options' in d) || d.key === 'patch' || d.key === 'bubble') continue;
      const parts = PARTS[d.key as PartKey] as readonly unknown[];
      for (const o of d.options) {
        const v = d.remap && String(o) in d.remap ? d.remap[String(o)] : o;
        expect(parts, `${String(d.key)}=${String(o)}`).toContain(v);
      }
    }
  });

  it('keeps every seed draw in step: weights match their options', () => {
    for (const d of SEED_DRAWS) {
      if ('options' in d && d.weights) expect(d.weights.length, String(d.key)).toBe(d.options.length);
    }
  });
});

describe('templates', () => {
  it.each(Object.keys(TEMPLATES))('%s puts its parts on any head', id => {
    const cfg = headFromIdentity({ name: 'Kit', template: id });
    expect(cfg.template).toBe(id);
    for (const [k, v] of Object.entries(TEMPLATES[id].parts ?? {})) expect(cfg[k as 'gear']).toBe(v);
  });

  it.each(['no-such-template', 'constructor', '__proto__', 'toString'])('treats the unknown template %s as none', id => {
    const plain = headFromIdentity({ name: 'Kit' });
    expect(withTemplate(plain, id)).toEqual(plain);
    expect(headFromIdentity({ name: 'Kit', template: id })).toEqual(plain);
  });
});
