/**
 * A route boxes call with their agent token has to be in terraform's
 * `agent_bypass_path_patterns`, or every box gets the boxes ALB's 403 (gotcha
 * `box-routes-alb-bypass`; #27945, #28480 and box-update/disk-hygiene on
 * 2026-11-25 all shipped without it). This derives the agent-token routes from
 * the routers and index.ts, and holds each to a decision in boxRoutes.ts.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_TOKEN_ROUTES, BOX_BYPASS_PATH_PATTERNS, BOX_CLI_PATH_PATTERN,
  albPathMatches, bypassDrift, parseTerraformBypassPatterns, samplePath,
} from './boxRoutes';
import { TOKEN_SITES } from './services/agentTokenScopes';

const SRC = __dirname;
const REPO = join(SRC, '..', '..');
const read = (path: string) => readFileSync(path, 'utf8');

/** Middleware that ends in requireAuthOrAgentToken, by file: status.ts lets loopback through first. */
const GATES: Record<string, string[]> = {
  'routes/status.ts': ['authStatusWrite'],
};

/**
 * The agent-token sites that are not a router's middleware, and the routes
 * they serve. Gateways are ext_authz checks on /internal, admin is never a
 * box's token, and cliBox is the CLI's own path (BOX_CLI_PATH_PATTERN).
 */
const FIXED_SITES: Record<string, string[]> = {
  agentSocket: ['WS /termag/ws/agent'],
  agentTunnel: ['WS /termag/ws/agent-tunnel'],
  status: ['GET /termag/api/status/:session'],
  agentRoutes: [],
  cliBox: [],
  admin: [],
  githubBroker: [], claudeGateway: [], fireworksGateway: [], vercelGateway: [], mcpGateway: [],
};

function routeFiles(): { path: string; text: string }[] {
  const dir = join(SRC, 'routes');
  return readdirSync(dir)
    .filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'))
    .map((n) => ({ path: `routes/${n}`, text: read(join(dir, n)) }))
    .filter((f) => /\brequireAuthOrAgentToken\b/.test(f.text));
}

/** `METHOD /termag/...` for every route guarded by an agent-token gate. */
function derivedRoutes(): string[] {
  const index = read(join(SRC, 'index.ts'));
  const out: string[] = [];
  for (const f of routeFiles()) {
    const gates = ['requireAuthOrAgentToken', ...(GATES[f.path] ?? [])].join('|');
    const route = new RegExp(String.raw`\b\w+\.(get|post|put|patch|delete)\(\s*'([^']*)'\s*,\s*(?:\w+\s*,\s*)*?(?:${gates})\b`, 'g');
    const found = [...f.text.matchAll(route)];
    // Every use of the gate is the import, a doc comment, a wrapper of GATES, or
    // a route the regex read: a new shape (router.use, router.route) fails here.
    const uses = f.text.split('\n').filter((l) => /\brequireAuthOrAgentToken\b/.test(l)
      && !/^\s*(\*|\/\/|import\b)/.test(l) && !/\bvoid requireAuthOrAgentToken\(/.test(l)).length;
    const asMiddleware = found.filter((m) => m[0].includes('requireAuthOrAgentToken')).length;
    expect(asMiddleware, `${f.path}: every requireAuthOrAgentToken use is a route this test reads`).toBe(uses);
    const factories = [...f.text.matchAll(/export function (\w+Router)\(/g)].map((m) => m[1]);
    const mounts = factories.flatMap((name) => [...index.matchAll(
      new RegExp(String.raw`app\.use\(\x60\$\{BASE_PATH\}([^\x60]*)\x60,\s*(?:\w+,\s*)*${name}\(`, 'g'))].map((m) => m[1]));
    expect(mounts.length, `${f.path}: mounted in index.ts`).toBeGreaterThan(0);
    for (const mount of mounts) {
      for (const m of found) {
        const path = `/termag${mount}${m[2] === '/' ? '' : m[2]}`.replace(/\/$/, '');
        out.push(`${m[1].toUpperCase()} ${path}`);
      }
    }
  }
  return out;
}

const coveringPattern = (key: string) => BOX_BYPASS_PATH_PATTERNS.find((p) => albPathMatches(p, samplePath(key)));

describe('box routes and the ALB bypass', () => {
  it('matches ALB path patterns the way the ALB does', () => {
    expect(albPathMatches('/termag/api/status*', '/termag/api/status')).toBe(true);
    expect(albPathMatches('/termag/api/status*', '/termag/api/status/abc/def')).toBe(true);
    expect(albPathMatches('/termag/api/projects/*/sessions/*', '/termag/api/projects/x/sessions/x/capture')).toBe(true);
    expect(albPathMatches('/termag/api/box-update/policy', '/termag/api/box-update/disk-hygiene')).toBe(false);
    expect(albPathMatches('/termag/api/sessions', '/termag/api/sessions/search')).toBe(false);
    expect(albPathMatches('/termag/api/a?c', '/termag/api/abc')).toBe(true);
  });

  it('every agent-token route is decided in AGENT_TOKEN_ROUTES; a new one says whether boxes call it', () => {
    const fixed = Object.values(FIXED_SITES).flat();
    expect([...new Set([...derivedRoutes(), ...fixed])].sort()).toEqual(Object.keys(AGENT_TOKEN_ROUTES).sort());
  });

  it('every agent-token site is accounted for', () => {
    expect(Object.keys(FIXED_SITES).sort()).toEqual(Object.keys(TOKEN_SITES).sort());
    expect(read(join(SRC, 'routes/cliT3.ts'))).toContain('`${basePath}/ws/agent-tunnel`');
    expect(read(join(SRC, 'index.ts'))).toContain('`${BASE_PATH}/ws/agent`');
  });

  it('a route boxes call is matched by the pattern it names, and a route they do not call by none', () => {
    for (const [key, d] of Object.entries(AGENT_TOKEN_ROUTES)) {
      if ('bypass' in d) {
        expect(albPathMatches(d.bypass, samplePath(key)), `${key}: ${d.bypass} matches it`).toBe(true);
      } else {
        // A pattern already lets it through: say who calls it, as a bypass entry.
        expect(coveringPattern(key), `${key} is marked notFromBoxes but a pattern covers it`).toBeUndefined();
      }
    }
  });

  it('every pattern serves a route, and none is listed twice', () => {
    const used = new Set(Object.values(AGENT_TOKEN_ROUTES).flatMap((d) => ('bypass' in d ? [d.bypass] : [])));
    expect(BOX_BYPASS_PATH_PATTERNS.filter((p) => !used.has(p))).toEqual([]);
    expect(new Set(BOX_BYPASS_PATH_PATTERNS).size).toBe(BOX_BYPASS_PATH_PATTERNS.length);
  });

  it("every orchestrator path a deploy/ script or MetaTerm calls is let through", () => {
    // Paths in deploy/ that are not the orchestrator's: the GitHub broker's.
    const NOT_ORCHESTRATOR = new Set(['/api/token', '/api/v3/user']);
    const deployDir = join(REPO, 'deploy');
    const scripts = readdirSync(deployDir)
      .filter((n) => !/\.(test\.sh|md|ya?ml|conf|json|txt)$/.test(n) && statSync(join(deployDir, n)).isFile());
    const calls: { where: string; path: string }[] = [];
    for (const n of scripts) {
      for (const m of read(join(deployDir, n)).matchAll(/\/api\/[a-z][\w/${}-]*/g)) {
        const path = m[0].replace(/\$\{[^}]*\}|\$\w+/g, 'x').replace(/\.+$/, '');
        if (!NOT_ORCHESTRATOR.has(path)) calls.push({ where: `deploy/${n}`, path: `/termag${path}` });
      }
    }
    // MetaTerm calls api(method, path) on `${base}/api${path}`.
    const metaterm = read(join(REPO, 'metaterm', 'mcp-server.mjs'));
    for (const m of metaterm.matchAll(/\bapi\(\s*'[A-Z]+',\s*['\x60]([^'\x60?]*)/g)) {
      // A template's `${…}` is a segment; one the capture cut open (`${qs ? …`) ends the path.
      calls.push({ where: 'metaterm/mcp-server.mjs', path: `/termag/api${m[1].replace(/\$\{[^}]*\}/g, 'x').replace(/\$\{.*$/, '')}` });
    }
    expect(calls.length).toBeGreaterThan(20);
    const blocked = calls.filter((c) => !albPathMatches(BOX_CLI_PATH_PATTERN, c.path) && !BOX_BYPASS_PATH_PATTERNS.some((p) => albPathMatches(p, c.path)));
    expect(blocked, 'add the path to agent_bypass_path_patterns (terraform) and BOX_BYPASS_PATH_PATTERNS').toEqual([]);
    expect(calls.some((c) => c.path === '/termag/api/box-update/disk-hygiene')).toBe(true);
  });

  it("reads terraform's list and names the drift both ways", () => {
    const hcl = [
      'locals {',
      '  # comment with "/termag/not-a-pattern"',
      '  agent_bypass_path_patterns = [',
      '    "/termag/ws/agent",',
      '    "/termag/api/status*", # trailing',
      '    "/termag/api/projects/*/sessions/*",',
      '    "/termag/api/extra",',
      '    /* "/termag/api/gone", */',
      '  ]',
      '}',
    ].join('\n');
    const parsed = parseTerraformBypassPatterns(hcl)!;
    expect(parsed).toEqual(['/termag/ws/agent', '/termag/api/status*', '/termag/api/projects/*/sessions/*', '/termag/api/extra']);
    expect(bypassDrift(parsed, ['/termag/ws/agent', '/termag/api/status*', '/termag/api/projects/*/sessions/*', '/termag/api/new'])).toEqual({
      missingInTerraform: ['/termag/api/new'], unknownToTermag: ['/termag/api/extra'],
    });
    expect(parseTerraformBypassPatterns('locals {}')).toBeNull();
  });
});
