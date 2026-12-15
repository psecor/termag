// Screens talk to the avatar module only through its index (README.md): a look
// can then change or be dropped without touching them. This fails on any file
// outside src/avatar that imports one of its files directly.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const AVATAR = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(AVATAR, '..');

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (p === AVATAR || name === 'node_modules') continue;
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

describe('avatar module boundary', () => {
  it('is imported from outside only through src/avatar/index.ts', () => {
    const offenders: string[] = [];
    // `from '…'`, `import('…')`, and bare side-effect imports (`import './x.css'`)
    const spec = /(?:from\s+|import\s*\(\s*|(?:^|\n)\s*import\s+)['"]([^'"]+)['"]/g;
    for (const file of sources(SRC)) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(spec)) {
        if (!m[1].startsWith('.')) continue;
        const target = resolve(dirname(file), m[1]);
        const rel = relative(AVATAR, target);
        if (rel.startsWith('..') || rel === '' || rel === 'index') continue;
        offenders.push(`${relative(SRC, file)} imports ${m[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // A page on the default renderer must never download the 3D heads: only a
  // dynamic import() may reach src/avatar/astro3d from outside it.
  it('keeps the 3D renderer lazy: nothing outside astro3d imports it statically', () => {
    const ASTRO = join(AVATAR, 'astro3d');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (p === ASTRO) continue;
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(p);
      }
    };
    walk(SRC);
    const staticSpec = /(?:^|\n)\s*(?:import|export)\b[^;'"]*?from\s+['"]([^'"]+)['"]|(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
    const offenders: string[] = [];
    let dynamicEntries = 0;
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(staticSpec)) {
        const spec = m[1] ?? m[2];
        if (!spec.startsWith('.')) continue;
        if (!relative(ASTRO, resolve(dirname(file), spec)).startsWith('..')) offenders.push(`${relative(SRC, file)} imports ${spec}`);
      }
      for (const m of text.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        if (!relative(ASTRO, resolve(dirname(file), m[1])).startsWith('..')) dynamicEntries++;
      }
    }
    expect(offenders).toEqual([]);
    expect(dynamicEntries).toBe(1);
  });
});
