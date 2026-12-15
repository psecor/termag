import { describe, expect, it } from 'vitest';
import { isLegacyRouteLanding, LEGACY_ROUTE_LANDING, legacyRouteTarget } from './routeRedirects';
import { APP_START_LANDING, isAppStartLanding } from './mobile/launch';
import appSource from './App.tsx?raw';

const target = (pathname: string, search = '', hash = '') => legacyRouteTarget({ pathname, search, hash });

describe('legacy application URLs', () => {
  it('moves chat home and nested routes, preserving query and hash', () => {
    expect(target('/chat')).toBe('/');
    expect(target('/chat/p/p1', '?ws=feat', '#message')).toBe('/p/p1?ws=feat#message');
    expect(target('/chat/review-start/o/r/1', '?review=devin')).toBe('/review-start/o/r/1?review=devin');
  });
  it('moves old workspace deep links to Lab intact', () => {
    expect(target('/', '?project=p1&ws=feat&browser=open', '#pane')).toBe('/labs?project=p1&ws=feat&browser=open#pane');
    expect(target('/', '?prs=checks')).toBe('/labs?prs=checks');
  });
  it('does not redirect the root, auth parameters, new routes or similarly named paths', () => {
    for (const path of ['/', '/labs', '/p/p1', '/chats', '/chatty', '/automations/a', '/environments/e']) expect(target(path)).toBeNull();
    expect(target('/', '?iss=identity-provider')).toBeNull();
  });
});

describe("a compatibility redirect's landing marker", () => {
  it('is still a landing for the phone gate, and tells Start in Lab it is not the app start', () => {
    expect(isAppStartLanding(LEGACY_ROUTE_LANDING)).toBe(true);
    expect(isLegacyRouteLanding(LEGACY_ROUTE_LANDING)).toBe(true);
    expect(isLegacyRouteLanding(APP_START_LANDING)).toBe(false);
    expect(isLegacyRouteLanding(null)).toBe(false);
    expect(isLegacyRouteLanding({ legacyRoute: 'yes' })).toBe(false);
  });
});

it('keeps chat routes out of the standalone route table', () => {
  const standalone = [...appSource.matchAll(/path="([^"]+)"/g)].map(match => match[1]);
  for (const name of ['new', 'p', 'mac', 'agents', 'reviews', 'pr', 'review-start', 'gh', 'files', 'f', 'environments', 'automations']) {
    expect(standalone.some(path => path === `/${name}` || path.startsWith(`/${name}/`)), name).toBe(false);
  }
  expect(standalone).toContain('/labs/automations');
  expect(standalone).toContain('/labs/*');
  expect(standalone).toContain('/*');
  expect(appSource).toContain("'/labs/environments/:id/history'");
});
