import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { FLAG_REGISTRY, FlagKey, isFlagKey, isOptInFlag, OPT_IN_FLAGS, optInSpec } from './flags';

// The registry against the code that reads it. Server reads are typed (FlagKey),
// so these checks cover what the compiler cannot: the browser's keys, which
// live in the frontend package, and entries nothing reads any more.

const repo = resolve(__dirname, '../..');
const keys = Object.keys(FLAG_REGISTRY) as FlagKey[];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path] : [];
  });
}

const frontendFlags = readFileSync(join(repo, 'frontend/src/flags.ts'), 'utf8');
const flagsBlock = frontendFlags.match(/export const FLAGS = \{([\s\S]*?)\} as const;/)?.[1] ?? '';
// FLAGS name -> flag key, e.g. environmentSelection -> environment-selection-enabled.
const browserKeys = new Map([...flagsBlock.matchAll(/^\s*(\w+): '([^']+)',/gm)].map((m) => [m[1], m[2]]));

const backendFiles = sources(join(repo, 'backend/src'))
  .filter((f) => !f.endsWith(join('src', 'flags.ts')))
  .map((f) => readFileSync(f, 'utf8'));
const frontendFiles = sources(join(repo, 'frontend/src')).map((f) => ({ f, text: readFileSync(f, 'utf8') }));

// The first key listed after one it sorts before, or null when the list is in order.
function outOfOrder(list: string[]): string | null {
  const at = list.findIndex((k, i) => i > 0 && k < list[i - 1]);
  return at < 0 ? null : `${list[at]} is listed after ${list[at - 1]}`;
}

describe('flag registry', () => {
  it('found the browser flags', () => {
    expect(browserKeys.size).toBeGreaterThan(0);
  });

  // Sorted, two PRs that each add a flag edit different parts of the file,
  // instead of both appending at the end and conflicting there.
  it('lists the registry in alphabetical order by key', () => {
    const bad = outOfOrder(keys);
    expect(bad, `backend/src/flags.ts: ${bad}; insert the flag in alphabetical order (node scripts/sort-flags.mjs)`).toBeNull();
  });

  it('lists the browser flags in alphabetical order by flag key', () => {
    const bad = outOfOrder([...browserKeys.values()]);
    expect(bad, `frontend/src/flags.ts: ${bad}; insert the flag in alphabetical order (node scripts/sort-flags.mjs)`).toBeNull();
  });

  it('lists every browser flag, marked client', () => {
    for (const key of browserKeys.values()) {
      expect(isFlagKey(key), `${key} is read in frontend/src/flags.ts but missing from backend/src/flags.ts`).toBe(true);
      if (isFlagKey(key)) expect(FLAG_REGISTRY[key].client, `${key} is read by the browser`).toBe(true);
    }
  });

  it('has no client entry the browser does not read', () => {
    const read = new Set(browserKeys.values());
    for (const key of keys.filter((k) => FLAG_REGISTRY[k].client)) {
      expect(read.has(key), `${key} is marked client but frontend/src/flags.ts does not name it`).toBe(true);
    }
  });

  it('has a server entry exactly for the flags the backend reads', () => {
    for (const key of keys) {
      // Only a file naming the key, or a constant holding it, can read it; scanning just those keeps this well inside the test timeout as the registry grows.
      const named = backendFiles.filter((t) => t.includes(key)).join('\n');
      // A read is a variation call on the key or on a constant holding it;
      // the constant's declaration alone is not one.
      const names = [...named.matchAll(new RegExp(`const (\\w+)\\s*=\\s*['"\`]${key}['"\`]`, 'g'))].map((m) => m[1]);
      const text = backendFiles.filter((t) => t.includes(key) || names.some((n) => t.includes(n))).join('\n');
      const arg = [`['"\`]${key}['"\`]`, ...names.map((n) => `${n}\\b`)].join('|');
      const read = new RegExp(`(?:boolVariation|boolVariationForContext|boolVariationOrUnknown|stringVariation|stringVariationForContext|numberVariation|numberVariationForContext|jsonVariation|jsonVariationForContext|jsonVariationOrUnknown)\\(\\s*(?:${arg})`).test(text);
      const listed = FLAG_REGISTRY[key].server.length > 0;
      expect(read, `${key}: server is ${JSON.stringify(FLAG_REGISTRY[key].server)}, but backend/src ${read ? 'reads' : 'never reads'} it`).toBe(listed);
    }
  });

  it('is read by the browser only through useFlag(FLAGS.x)', () => {
    for (const { f, text } of frontendFiles) {
      if (f.endsWith(join('frontend', 'src', 'flags.ts'))) continue;
      // useFlags() would skip both the registry and the e2e overrides.
      expect(/\buseFlags\b/.test(text), `${f} calls useFlags(); read flags with useFlag`).toBe(false);
      for (const m of text.matchAll(/\buseFlag\(\s*([^,)]*)/g)) {
        expect(m[1].trim(), `${f}: useFlag(${m[1].trim()}, …) does not name a FLAGS key`).toMatch(/^FLAGS\.\w+$/);
      }
    }
  });

  it('is read by the browser with the listed fallback', () => {
    for (const { f, text } of frontendFiles) {
      for (const m of text.matchAll(/\buseFlag\(\s*FLAGS\.(\w+)\s*,\s*([^),]+?)\s*,?\s*\)/g)) {
        const key = browserKeys.get(m[1]);
        expect(key, `${f}: FLAGS.${m[1]} is not in frontend/src/flags.ts`).toBeDefined();
        if (key && isFlagKey(key)) {
          expect(m[2].trim(), `${f}: ${key} read with fallback ${m[2]}`).toBe(JSON.stringify(FLAG_REGISTRY[key].fallback).replace(/"/g, "'"));
        }
      }
    }
  });

  it('gives each entry a fallback of its kind and docs that exist', () => {
    for (const key of keys) {
      const spec = FLAG_REGISTRY[key];
      // A json flag falls back to its reader's code defaults (null), or to [] for a list that must fail closed (mcp-upstream-allowlist).
      if (spec.kind === 'json') expect([null, '[]', '{}'], `${key}: a json flag falls back to null, [] or {}`).toContain(spec.fallback === null ? null : JSON.stringify(spec.fallback));
      else expect(typeof spec.fallback, key).toBe(spec.kind);
      expect(spec.addedIn, key).toMatch(/^#\d+$/);
      if ('docs' in spec) expect(existsSync(join(repo, spec.docs)), `${key}: ${spec.docs}`).toBe(true);
    }
  });
});

// Try early: each flag people may switch on for themselves
// against its What's new entries, which the tab shows it by.
describe('Try early opt-ins', () => {
  const entriesDir = join(repo, 'frontend/src/whatsNew/entries');
  // Each entry's `flag` line, by entry id.
  const entryFlags = new Map(readdirSync(entriesDir).filter((f) => f.endsWith('.md')).map((f) => {
    const line = readFileSync(join(entriesDir, f), 'utf8').match(/^flag:(.*)$/m)?.[1] ?? '';
    return [f.replace(/\.md$/, ''), line.split(',').map((k) => k.trim()).filter(Boolean)] as const;
  }));

  it('marks some flags, and lists them in registry order', () => {
    expect(OPT_IN_FLAGS.length).toBeGreaterThan(0);
    expect(OPT_IN_FLAGS).toEqual(keys.filter((k) => 'optIn' in FLAG_REGISTRY[k]));
    for (const key of OPT_IN_FLAGS) expect(isOptInFlag(key), key).toBe(true);
    expect(isOptInFlag('whats-new-enabled')).toBe(false);
  });

  it('marks only on/off flags the browser reads, off by default, that are released or kept as a kill switch', () => {
    for (const key of OPT_IN_FLAGS) {
      const spec = FLAG_REGISTRY[key];
      expect(spec.kind, key).toBe('boolean');
      expect(spec.fallback, `${key}: an opt-in flag falls back off`).toBe(false);
      // The row shows by its What's new entry, which only a browser flag can gate.
      expect(spec.client, `${key}: an opt-in flag is read by the browser`).toBe(true);
      expect(['release', 'kill-switch'], key).toContain(spec.lifecycle);
    }
  });

  it('gives each a short title and line with no flag keys in them', () => {
    for (const key of OPT_IN_FLAGS) {
      const { title, line } = optInSpec(key);
      expect(title.length, `${key}: title`).toBeGreaterThan(0);
      expect(title.length, `${key}: keep the title to 40 characters`).toBeLessThanOrEqual(40);
      expect(title.endsWith('.'), `${key}: the title ends with a full stop`).toBe(false);
      expect(line.length, `${key}: keep the line to 140 characters`).toBeLessThanOrEqual(140);
      expect(line.endsWith('.'), `${key}: the line is a sentence`).toBe(true);
      expect(/\b[a-z0-9]+(?:-[a-z0-9]+)+-enabled\b/.test(`${title} ${line}`), `${key}: no flag keys in the copy`).toBe(false);
    }
  });

  it('points each at a What\'s new entry that names it', () => {
    for (const key of OPT_IN_FLAGS) {
      const { entry } = optInSpec(key);
      const flags = entryFlags.get(entry);
      expect(flags, `${key}: frontend/src/whatsNew/entries/${entry}.md does not exist`).toBeDefined();
      expect(flags, `${key}: ${entry}.md's flag line must name it`).toContain(key);
    }
  });

  // `requires` is what switching it on switches on too, so it must be what its
  // entries say it needs: each entry naming the flag names its requires, and
  // the primary entry names no other opt-in flag.
  it('requires exactly the opt-in flags its entries name', () => {
    for (const key of OPT_IN_FLAGS) {
      const { entry, requires = [] } = optInSpec(key);
      for (const need of requires) {
        expect(isOptInFlag(need), `${key} requires ${need}, which is not an opt-in flag`).toBe(true);
        expect(need, `${key} requires itself`).not.toBe(key);
      }
      const primary = entryFlags.get(entry) ?? [];
      const named = primary.filter((k) => k !== key && isOptInFlag(k));
      expect([...named].sort(), `${key}: ${entry}.md names ${named.join(', ') || 'no other opt-in flag'}; list exactly those in requires`).toEqual([...requires].sort());
      for (const [id, flags] of entryFlags) {
        if (!flags.includes(key)) continue;
        for (const need of requires) expect(flags, `${id}.md names ${key} but not ${need}, which it requires`).toContain(need);
      }
    }
  });

  it('has no requires that loop back', () => {
    const requiresOf = (key: string): readonly string[] => (isOptInFlag(key) ? optInSpec(key).requires ?? [] : []);
    for (const key of OPT_IN_FLAGS) {
      const seen = new Set<string>();
      const walk = (k: string): void => {
        for (const need of requiresOf(k)) {
          expect(need, `${key} requires itself through ${k}`).not.toBe(key);
          if (!seen.has(need)) { seen.add(need); walk(need); }
        }
      };
      walk(key);
    }
  });
});
