/**
 * The prebuilt Go termag on a laptop (the laptop spec, artifacts/cli-go-laptop/spec.md in the
 * termag space). install.sh runs this (dist/cliGoLaptop.js, a second build entry, not a command:
 * the Go CLI's command table, generated from args.ts, stays as it is) after the build and before it
 * writes the launcher, so `termag update` follows the person's opt-in, laptop-cli-go-enabled:
 *
 *   box      this machine has a box's own credential: boxes have their own path (termag-credentials
 *            cli-go), so install.sh does what it always did
 *   off      opted out (the flag, or ~/.config/termag/cli-go.skip): the marker goes, and install.sh
 *            writes the launcher without the Go block, byte for byte the Node one
 *   on       opted in: the marker is there, the binary for this checkout installed if it can be
 *            (deploy/termag-cli-go-install --from-zip), and install.sh writes the Go block; until a
 *            binary is verified the launcher runs Node all the same. When CI has no build of the
 *            checkout's key (still building it, say) and the key is on main's history (merely
 *            behind main), the orchestrator hands main's newest build, even one newer than the
 *            checkout ("latest when behind main"; the installer checks both commits are on main in
 *            git again, --ancestor-ok), and that one stays until the key's own is there. A key on a
 *            branch, ahead of main or unpushed gets none: Node runs the person's own tree
 *   unknown  signed out, offline, the orchestrator or the flag source can't say: nothing changes but a
 *            stamp that no longer fits the checkout (installer --offline), and install.sh keeps the
 *            launcher as it is
 *
 * The orchestrator (GET /api/cli/v1/cli-go/laptop) checks the artifact's provenance with the
 * person's own GitHub credential and hands back GitHub's short-lived signed download URL and the
 * zip's digest, as GitHub recorded it at upload. The zip is downloaded from GitHub's storage with
 * no credential, and must match the digest before the installer sees it; the installer then checks
 * SHA256SUMS, VERSION and --version as for a box.
 *
 * Only termag's own orchestrator (DEFAULT_HOST) is asked: the binary runs on every `termag` call,
 * and another orchestrator the person is signed in to (a staging stack, a local one) must not choose
 * it, nor flip the opt-in with its own flags. TERMAG_CLI_GO_LAPTOP_HOST=<url> names another, for
 * tests and demos. The marker is the laptop's only when it wrote it, so an opt-out here never
 * removes a box's own (termag-credentials writes an empty one).
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Api } from './api.js';
import { bearerFor } from './commands.js';
import { DEFAULT_HOST, findBoxCredential, resolveTarget, type ReadFile } from './config.js';
import type { Ctx } from './context.js';
import { credentialsPath, loadLogin } from './credentials.js';
import { CliError } from './errors.js';

export type LaptopResult = 'box' | 'on' | 'off' | 'unknown';

/**
 * key: the commit it was built from, the checkout's key or (fallback=1) main's newest build; behind /
 * ahead: how many commits below / above the key. An orchestrator from before the fallback sends none.
 */
export interface LaptopArtifact { name: string; id: number; digest: string; size: number; url: string; key?: string; behind?: number; ahead?: number }
export type LaptopAnswer =
  | { enabled: false; reason: string }
  | { enabled: true; artifact: LaptopArtifact | null; reason?: string };

export interface LaptopDeps {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  readFile: ReadFile;
  fetch: typeof fetch;
  /** Runs a program; its stderr goes to ours. */
  run(cmd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string }>;
  exists(path: string): boolean;
  writeFile(path: string, data: string | Uint8Array): void;
  remove(path: string): void;
  /** A fresh directory for the download, removed by the caller. */
  tempDir(): string;
  err(line: string): void;
}

export interface LaptopOptions {
  /** The termag checkout install.sh runs from. */
  checkout: string;
  /** How long the orchestrator and the download may take, each. */
  requestTimeoutMs?: number;
}

/** How long the orchestrator may take to answer, and the zip to download. */
// The orchestrator may look for main's newest build (a few GitHub calls more): 15 s.
export const LAPTOP_REQUEST_MS = 15_000;
export const LAPTOP_DOWNLOAD_MS = 20_000;
/**
 * The helper's overall bound (cliGoLaptopMain.ts): the request and the download, each at its own
 * bound, and the installer (--offline, then --from-zip: unzip, sha256, `--version`) with time to
 * spare, so a slow download that succeeds is never cut off by it.
 */
export const LAPTOP_OVERALL_MS = 60_000;

const KEY_RE = /^[0-9a-f]{40}$/;
/** What the laptop writes in the marker, so it removes only its own. */
export const LAPTOP_MARKER = 'laptop-cli-go-enabled\n';
const DIGEST_RE = /^sha256:([0-9a-f]{64})$/;

export function laptopPaths(home: string) {
  return {
    marker: join(home, '.config', 'termag', 'cli-go.enabled'),
    skip: join(home, '.config', 'termag', 'cli-go.skip'),
    verified: join(home, '.local', 'share', 'termag', 'cli-go', 'verified'),
  };
}

export function laptopOs(platform: NodeJS.Platform): 'darwin' | 'linux' | null {
  return platform === 'darwin' || platform === 'linux' ? platform : null;
}

/** The checkout's key (version.sh --key), or null when no binary fits it: local edits, a shallow clone. */
async function checkoutKey(deps: LaptopDeps, checkout: string): Promise<string | null> {
  const script = join(checkout, 'cli-go', 'version.sh');
  if (!deps.exists(script)) return null;
  const version = (await deps.run('sh', [script])).stdout.trim();
  if (!version || version.endsWith('+unknown') || version.endsWith('.dirty')) return null;
  const key = (await deps.run('sh', [script, '--key'])).stdout.trim();
  return KEY_RE.test(key) ? key : null;
}

/** The installer, its report (what changed: `cli-go: installed …`, `cli-go: termag runs Node: …`) on our stderr. */
async function installer(deps: LaptopDeps, checkout: string, args: string[]) {
  const result = await deps.run('bash', [join(checkout, 'deploy', 'termag-cli-go-install'), ...args, '--quiet'], {
    ...deps.env, TERMAG_CHECKOUT: checkout, TERMAG_CLI_GO_LOCK_WAIT: deps.env.TERMAG_CLI_GO_LOCK_WAIT ?? '10',
  });
  for (const line of result.stdout.split('\n')) if (line.trim()) deps.err(line);
  return result;
}

/**
 * The verified stamp's version and key, or null. The installer's --offline --ancestor-ok has just
 * removed one that doesn't fit: what is left is a build of the checkout's key, or of another commit
 * on main's history (the key on it too), older or newer.
 */
function verified(deps: LaptopDeps): { version: string; key: string } | null {
  const [, version, key] = (deps.readFile(laptopPaths(deps.home).verified) ?? '').trim().split(/\s+/);
  return version && key && KEY_RE.test(key) ? { version, key } : null;
}

/**
 * Where the build's commit `from` is against the checkout's `key`, for messages: "N commits older
 * (or newer) than this checkout's <key>". A newer one is main's newest build on a checkout behind it.
 */
async function relation(deps: LaptopDeps, checkout: string, from: string, key: string): Promise<string> {
  const git = (...args: string[]) => deps.run('git', ['-C', checkout, ...args]);
  const count = async (range: string) => {
    const { code, stdout } = await git('rev-list', '--count', range);
    const n = Number(stdout.trim());
    return code === 0 && Number.isInteger(n) ? n : null;
  };
  const words = (n: number | null, how: string) => `${n === null ? 'some' : n} commit${n === 1 ? '' : 's'} ${how} than this checkout's ${key.slice(0, 8)}`;
  if ((await git('merge-base', '--is-ancestor', from, key)).code === 0) return words(await count(`${from}..${key}`), 'older');
  if ((await git('merge-base', '--is-ancestor', key, from)).code === 0) return words(await count(`${key}..${from}`), 'newer');
  return `not in this checkout's history below or above ${key.slice(0, 8)}`;
}

/**
 * GitHub Actions' artifact storage: the productionresultssa<n> accounts on Azure Blob, which GitHub's
 * artifact download redirects to. Not any *.blob.core.windows.net (anyone can register an account
 * there), and not *.githubusercontent.com (raw, gist and objects serve what users publish).
 */
const GITHUB_ARTIFACT_HOST = /^productionresultssa\d{1,3}\.blob\.core\.windows\.net$/;

/** Is this where an artifact's zip may come from: GitHub Actions' storage, over https? */
export function isGithubStorage(url: URL): boolean {
  return url.protocol === 'https:' && GITHUB_ARTIFACT_HOST.test(url.hostname);
}

/**
 * The zip from GitHub's signed URL, sent with no credential, or a reason it isn't usable. With
 * TERMAG_CLI_GO_LAPTOP_HOST (tests, demos) the zip may also come from that orchestrator's origin.
 */
async function download(deps: LaptopDeps, artifact: LaptopArtifact, timeoutMs: number, testOrigin: string | null): Promise<Uint8Array | string> {
  const want = DIGEST_RE.exec(artifact.digest)?.[1];
  if (!want) return `the orchestrator gave no usable digest for ${artifact.name}`;
  let url: URL;
  try { url = new URL(artifact.url); } catch { return `the download link for ${artifact.name} is not a URL`; }
  if (!isGithubStorage(url) && url.origin !== testOrigin) {
    return `the download link for ${artifact.name} is not on GitHub's storage`;
  }
  let bytes: Uint8Array;
  try {
    // No redirects: the host just checked is the one the bytes come from.
    const res = await deps.fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return `downloading ${artifact.name} failed (HTTP ${res.status})`;
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    return `downloading ${artifact.name} failed (${(err as Error).name === 'TimeoutError' ? 'timed out' : (err as Error).message})`;
  }
  const got = createHash('sha256').update(bytes).digest('hex');
  if (got !== want) return `${artifact.name} does not match the digest GitHub recorded for it (got sha256:${got})`;
  return bytes;
}

export async function laptopCliGo(deps: LaptopDeps, opts: LaptopOptions): Promise<LaptopResult> {
  const timeoutMs = opts.requestTimeoutMs ?? LAPTOP_REQUEST_MS;
  const downloadMs = Math.max(timeoutMs, LAPTOP_DOWNLOAD_MS);
  if (findBoxCredential(deps.env, deps.home, deps.readFile)) return 'box';
  const paths = laptopPaths(deps.home);
  const offline = async (why: string): Promise<LaptopResult> => {
    if (deps.exists(paths.marker)) {
      deps.err(`termag install: the Go CLI's opt-in could not be checked (${why}); keeping what is there`);
      await installer(deps, opts.checkout, ['--offline', '--ancestor-ok']);
    }
    return 'unknown';
  };
  const optOut = (): LaptopResult => {
    if (deps.readFile(paths.marker) === LAPTOP_MARKER) {
      deps.remove(paths.marker);
      deps.err('termag install: the Go CLI is off for this laptop; termag runs Node');
    }
    return 'off';
  };
  if (deps.exists(paths.skip)) return optOut();
  const os = laptopOs(deps.platform);
  if (!os) return 'unknown';

  const target = resolveTarget(undefined, deps.env, deps.home, deps.readFile);
  const testHost = deps.env.TERMAG_CLI_GO_LAPTOP_HOST ? resolveTarget(deps.env.TERMAG_CLI_GO_LAPTOP_HOST, {}, deps.home, () => null).host : null;
  const only = testHost ?? DEFAULT_HOST;
  if (target.host !== only) return offline(`termag talks to ${target.host}, and only ${only} decides the Go CLI`);
  const credsPath = credentialsPath(deps.env, deps.home);
  if (!loadLogin(credsPath, target.host)) return offline(`not signed in to ${target.host}`);
  const key = await checkoutKey(deps, opts.checkout);

  let answer: LaptopAnswer;
  try {
    const ctx = { fetch: deps.fetch } as Ctx;
    const api = new Api({ host: target.host, token: bearerFor(ctx, { target, credsPath }), fetch: deps.fetch, timeoutMs });
    // fallback=1: main's newest build when the key has none and is on main's history (none on a branch).
    const query = `?os=${os}${key ? `&key=${key}&fallback=1` : ''}`;
    answer = await api.request<LaptopAnswer>('GET', `/cli-go/laptop${query}`);
  } catch (err) {
    return offline(err instanceof CliError ? err.message : (err as Error).message);
  }
  if (!answer || typeof answer !== 'object' || typeof answer.enabled !== 'boolean') return offline('the orchestrator answered something else');
  if (!answer.enabled) return optOut();

  if (!deps.exists(paths.marker)) deps.writeFile(paths.marker, LAPTOP_MARKER);
  // A stamp of the key's own build stays, and of another main commit's too while the key is on
  // main's history; any other goes (Node runs), so a branch never runs a main build.
  await installer(deps, opts.checkout, ['--offline', '--ancestor-ok']);
  const have = key ? verified(deps) : null;
  // Every outcome says what termag runs now: the Go build kept, installed (the installer's own
  // `cli-go: installed …` line), or Node, with why.
  if (key && have?.key === key) {
    deps.err(`termag install: the Go CLI, termag ${have.version}, is current`);
    return 'on';
  }
  const artifact = answer.artifact;
  const source = artifact && typeof artifact.key === 'string' && KEY_RE.test(artifact.key) ? artifact.key : key;
  const keep = async (why: string) => {
    if (!key || !have) { deps.err(`termag install: termag runs Node for now: ${why}`); return; }
    const rel = await relation(deps, opts.checkout, have.key, key);
    deps.err(`termag install: the Go CLI stays termag ${have.version}, built from ${have.key.slice(0, 8)}, ${rel}: ${why}`);
  };
  if (!artifact) {
    await keep(answer.reason ?? 'no Go build for this checkout');
    return 'on';
  }
  if (key && have && have.key === source) {
    await keep(`main's newest Go build there is for this checkout; ${key.slice(0, 8)} has none of its own yet`);
    return 'on';
  }
  const zip = await download(deps, artifact, downloadMs, testHost ? new URL(testHost).origin : null);
  if (typeof zip === 'string') {
    await keep(zip);
    return 'on';
  }
  const dir = deps.tempDir();
  try {
    const file = join(dir, `${artifact.name}.zip`);
    deps.writeFile(file, zip);
    const args = ['--from-zip', file, '--ancestor-ok', ...(source && source !== key ? ['--key', source] : [])];
    const { code } = await installer(deps, opts.checkout, args);
    if (code !== 0) {
      const now = verified(deps);
      deps.err(now
        ? `termag install: the Go build did not install, so the Go CLI stays termag ${now.version}`
        : 'termag install: the Go build did not install, so termag runs Node for now');
    }
  } finally {
    deps.remove(dir);
  }
  return 'on';
}

/**
 * The overall bound ran out (the helper's other work is stopped): what an unknown answer does, so a
 * stamp the checkout has moved past still goes and Node runs, never the binary for the old checkout.
 */
export async function laptopTimedOut(deps: LaptopDeps, checkout: string): Promise<void> {
  if (deps.exists(laptopPaths(deps.home).marker)) await installer(deps, checkout, ['--offline', '--ancestor-ok']);
}
