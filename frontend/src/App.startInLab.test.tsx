// @vitest-environment jsdom
// The real App loaded at the bare workspace URL (/termag/, as the Okta tile and
// a bookmark open it) by someone with Start in Lab on (chat/startInLab.ts) and a
// project remembered from their last visit: StartInLabGate sends the page to
// Lab. A landing gate redirects with GateRedirect in case ProjectContext's
// restore writes the URL in the same commit, which would otherwise leave a
// blank page (docs/agents/gotchas.md, ui-landing-gate-redirects), so this
// renders without StrictMode, which would hide that. The router is a
// BrowserRouter under /termag, as main.tsx mounts it: the restore reads the
// browser's own address, and a reload keeps the history entry's key, so both
// need the real one. In its own file because the page's entry
// (chat/uiMode.ts pageEntry) is read once per module load.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BrowserRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const net = vi.hoisted(() => ({ routes: new Map<string, unknown>() }));

// Answers services/api.ts in memory, as App.routes.test.tsx does: a path with no answer is a 404.
vi.mock('axios', async (importOriginal) => {
  const mod = await importOriginal<typeof import('axios')>();
  mod.default.defaults.adapter = async (config) => {
    const path = (config.url ?? '').split('?')[0];
    const found = net.routes.has(path);
    const response = {
      data: found ? net.routes.get(path) : { error: 'not found' },
      status: found ? 200 : 404,
      statusText: found ? 'OK' : 'Not Found',
      headers: {},
      config,
      request: {},
    };
    if (!found) throw new mod.AxiosError('not found', 'ERR_BAD_REQUEST', config, {}, response as never);
    return response as never;
  };
  return mod;
});

import App from './App';
import { setFlagOverrides } from './flags';
import { LAST_ACTIVE_PROJECT_KEY } from './contexts/ProjectContext';

const USER = {
  id: 'user-1', email: 'e2e@termag.local', displayName: 'E2E', unixUsername: 'e2e',
  defaultAgentProvider: 'claude', dotfilesRepoUrl: null, role: 'admin', needsOnboarding: false,
  theme: { version: 1, background: { mode: 'solid', color: '#0d1117' }, sidebarActivity: false, sidebarMetaTerm: false },
};
const PROJECT = {
  id: 'p1', name: 'p1', kind: 'normal', archived: false, instanceId: null, setupStatus: null, role: 'owner', ownerUsername: 'e2e',
  workflows: [], workstreams: [{ id: 'p1-ws0', name: 'main' }],
};

class FakeSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = 0;
  onopen = null; onmessage = null; onclose = null; onerror = null;
  constructor(readonly url: string) {}
  send() {}
  close() { this.readyState = 3; }
  addEventListener() {}
  removeEventListener() {}
}

let where = '';
// Every path and query the router showed, in order.
let visited: string[] = [];
function Location() {
  const { pathname, search } = useLocation();
  where = pathname;
  if (visited[visited.length - 1] !== `${pathname}${search}`) visited.push(`${pathname}${search}`);
  return null;
}

let root: Root | null = null;
let container: HTMLDivElement;
let errors: string[] = [];

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false, media, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
  }));
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
  localStorage.clear();
  net.routes.set('/auth/me', USER);
  net.routes.set('/api/example-org/bootstrap', { clientSideId: null, context: null, bootstrap: null, overrides: {} });
  setFlagOverrides({});
  net.routes.set('/api/projects', [PROJECT]);
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function tick() {
  await act(async () => { await new Promise(r => setTimeout(r, 10)); });
}

// A page load at /termag<path>. historyState is the entry's state from before a
// reload; a fresh load has none, so the router's key is 'default'.
async function load(path: string, user: object, historyState: unknown = null) {
  where = '';
  visited = [];
  net.routes.set('/auth/me', user);
  localStorage.setItem(LAST_ACTIVE_PROJECT_KEY, 'p1');
  window.history.replaceState(historyState, '', `/termag${path}`);
  root = createRoot(container);
  await act(async () => {
    root!.render(<BrowserRouter basename="/termag"><App /><Location /></BrowserRouter>);
  });
}

const inLab = () => where === '/labs' && container.querySelector('.app-layout') != null;
const inChatAt = (path: string) => () => where === path && container.querySelector('.chat-root') != null;

it('with Start in Lab on and a project remembered, a load of / opens Lab, not the chat or a blank page', { timeout: 10_000 }, async () => {
  await load('/', { ...USER, startInLab: true });
  for (let i = 0; i < 300 && !(inLab() && visited.includes('/labs?project=p1')); i++) await tick();
  expect(where).toBe('/labs');
  // ProjectContext's restore ran: it reads the browser's address, now /termag/labs.
  expect(visited).toContain('/labs?project=p1');
  expect(window.location.pathname).toBe('/termag/labs');
  expect(container.querySelector('.app-layout')).not.toBeNull();
  expect(container.querySelector('.chat-root')).toBeNull();
  expect(errors).toEqual([]);
});

it("with Start in Lab on, the installed app's start (/app) opens Lab", { timeout: 10_000 }, async () => {
  await load('/app', { ...USER, startInLab: true });
  for (let i = 0; i < 300 && !inLab(); i++) await tick();
  expect(where).toBe('/labs');
  expect(container.querySelector('.app-layout')).not.toBeNull();
});

it('with Start in Lab off, a load of / opens the chat', { timeout: 10_000 }, async () => {
  await load('/', { ...USER, startInLab: false });
  const inChat = inChatAt('/');
  for (let i = 0; i < 300 && !inChat(); i++) await tick();
  expect(where).toBe('/');
  expect(visited).not.toContain('/labs');
  expect(errors).toEqual([]);
});

it('with Start in Lab on, a chat link still opens the chat', { timeout: 10_000 }, async () => {
  await load('/p/p1', { ...USER, startInLab: true });
  const inChat = inChatAt('/p/p1');
  for (let i = 0; i < 300 && !inChat(); i++) await tick();
  expect(where).toBe('/p/p1');
  expect(visited.some(v => v.startsWith('/labs'))).toBe(false);
});

it("with Start in Lab on, a bookmark of the chat's old address (/chat) still opens the chat", { timeout: 10_000 }, async () => {
  await load('/chat', { ...USER, startInLab: true });
  const inChat = inChatAt('/');
  for (let i = 0; i < 300 && !inChat(); i++) await tick();
  expect(where).toBe('/');
  expect(container.querySelector('.chat-root')).not.toBeNull();
  expect(visited.some(v => v.startsWith('/labs'))).toBe(false);
});

it('with Start in Lab on, a reload of the chat reached inside the app stays in the chat', { timeout: 10_000 }, async () => {
  // The entry a move to / inside the app left: a reload keeps its key.
  await load('/', { ...USER, startInLab: true }, { usr: null, key: 'in-app', idx: 1 });
  const inChat = inChatAt('/');
  for (let i = 0; i < 300 && !inChat(); i++) await tick();
  expect(where).toBe('/');
  expect(visited.some(v => v.startsWith('/labs'))).toBe(false);
});
