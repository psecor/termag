/**
 * Where the Actions log ticket route lives, and where index.ts mounts it.
 * The box's gh follows
 * the broker's redirect with no Okta session and no bearer, and the public ALB
 * forwards such a request from a box only under /termag/api/cli/ (terraform's
 * cli_box rule); anything else under /termag/api/ gets the ALB's own 401 before
 * the request reaches this host. Under /api/cli/v1 it must also come before the
 * routers mounted on that prefix
 * itself, or their bearer check and catch-all 404 would answer first.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { TICKET_ROUTE } from './services/githubActionsLogs';
import { MOUNTS } from './services/eventLoop/routeTemplate';

const src = readFileSync(join(__dirname, 'index.ts'), 'utf8');
const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

function at(snippet: string): number {
  const i = code.indexOf(snippet);
  expect(i, `index.ts no longer has ${snippet}: update this check`).toBeGreaterThanOrEqual(0);
  return i;
}

describe('the Actions log ticket route', () => {
  it('is under /api/cli/, the one prefix the ALB lets a box reach with no bearer', () => {
    expect(TICKET_ROUTE.startsWith('/api/cli/v1/')).toBe(true);
  });

  it('is a mount the trace route templates know, so its traces name it and not just /api/cli/v1/*', () => {
    expect(MOUNTS.some(m => m.prefix === TICKET_ROUTE)).toBe(true);
  });

  it('is mounted ahead of every router on /api/cli/v1 itself, and of the cookie stack', () => {
    const route = at('app.use(`${BASE_PATH}${GITHUB_ACTIONS_LOG_ROUTE}`, githubActionsLogsRouter({');
    const prefix = 'app.use(`${BASE_PATH}/api/cli/v1`,';
    const prefixMounts: number[] = [];
    for (let i = code.indexOf(prefix); i >= 0; i = code.indexOf(prefix, i + 1)) prefixMounts.push(i);
    expect(prefixMounts.length, 'index.ts mounts nothing on /api/cli/v1 itself: update this check').toBeGreaterThan(0);
    for (const later of prefixMounts) expect(route).toBeLessThan(later);
    expect(route).toBeLessThan(at("app.use(BASE_PATH || '/', sessionMiddleware);"));
  });
});
