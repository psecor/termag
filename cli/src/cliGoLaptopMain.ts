/**
 * dist/cliGoLaptop.js: what install.sh runs on every install (cliGoLaptop.ts). Prints one word,
 * box, on, off or unknown, and nothing else on stdout; what a person should know goes to stderr.
 * It never fails an install: any error, and the overall bound, print unknown.
 *
 * Usage: node dist/cliGoLaptop.js <checkout>
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LAPTOP_OVERALL_MS, laptopCliGo, laptopTimedOut, type LaptopDeps } from './cliGoLaptop.js';

const OVERALL_MS = Number(process.env.TERMAG_CLI_GO_LAPTOP_TIMEOUT_MS) || LAPTOP_OVERALL_MS;

/** The children still running, stopped when the overall bound runs out. */
const children = new Set<ChildProcess>();

function run(cmd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'], env: env ?? process.env });
    children.add(child);
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.on('error', () => { children.delete(child); resolve({ code: 127, stdout }); });
    child.on('close', (code) => { children.delete(child); resolve({ code: code ?? 1, stdout }); });
  });
}

const deps: LaptopDeps = {
  env: process.env,
  home: process.env.HOME || homedir(),
  platform: process.platform,
  readFile: (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } },
  fetch,
  run,
  exists: existsSync,
  writeFile: (path, data) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); },
  remove: (path) => rmSync(path, { recursive: true, force: true }),
  tempDir: () => mkdtempSync(join(tmpdir(), 'termag-cli-go-')),
  err: (line) => { process.stderr.write(`${line}\n`); },
};

const checkout = process.argv[2];
let printed = false;
const answer = (word: string) => {
  if (printed) return;
  printed = true;
  process.stdout.write(`${word}\n`);
};
const bound = setTimeout(() => {
  process.stderr.write(`termag install: the Go CLI's check took longer than ${OVERALL_MS / 1000} s; keeping what is there\n`);
  // Stop an install still running, then do what unknown does: a stamp that no longer fits goes.
  // SIGTERM, so the installer's EXIT trap removes its temp dir (a SIGKILL would leave it).
  for (const child of children) child.kill('SIGTERM');
  const done = () => { answer('unknown'); process.exit(0); };
  setTimeout(done, 10_000).unref();
  (checkout ? laptopTimedOut(deps, checkout) : Promise.resolve()).catch(() => {}).finally(done);
}, OVERALL_MS);

if (!checkout) {
  process.stderr.write('usage: node dist/cliGoLaptop.js <checkout>\n');
  answer('unknown');
} else {
  try {
    answer(await laptopCliGo(deps, { checkout }));
  } catch (err) {
    process.stderr.write(`termag install: the Go CLI's check failed (${(err as Error).message}); keeping what is there\n`);
    answer('unknown');
  }
}
clearTimeout(bound);
