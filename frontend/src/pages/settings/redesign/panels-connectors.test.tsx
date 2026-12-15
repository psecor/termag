// @vitest-environment jsdom
// Settings › Connectors: the three tabs over today's rows, catalog and form,
// the banner for what needs you, and the old links (?server=, ?linked=).
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpConnector } from '../../../services/api';

const mocks = vi.hoisted(() => ({ list: vi.fn(), pending: null as null | { connectorId: string } }));
vi.mock('../../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../../services/api')>('../../../services/api');
  return { ...actual, mcpConnectorsApi: { ...actual.mcpConnectorsApi, list: mocks.list } };
});
vi.mock('../McpSection', async () => {
  // The real paste box, so the panel's selector is tested against the form it looks for.
  const { McpPasteLink } = await vi.importActual<typeof import('../McpPasteLink')>('../McpPasteLink');
  return {
  ConnectorRow: ({ c, signIn, onChanged }: { c: McpConnector; signIn: null | { connectorId: string }; onChanged: () => void }) => (
    <li data-row={c.name} data-connector-row={c.id}>{c.displayName}<button data-reload onClick={onChanged} /><McpPasteLink c={c} signIn={signIn as never} /></li>
  ),
  AddForm: ({ initialUpstream }: { initialUpstream: string | null }) => <div data-add-form>{initialUpstream ?? ''}</div>,
  };
});
vi.mock('../McpCatalog', async () => {
  const actual = await vi.importActual<typeof import('../McpCatalog')>('../McpCatalog');
  return {
    ...actual,
    McpCatalogList: ({ catalog }: { catalog: Array<{ name: string }> }) => <ul data-catalog>{catalog.map(s => <li key={s.name}>{s.name}</li>)}</ul>,
    useMcpSignIn: () => ({ beginLink: vi.fn(), pending: mocks.pending, scopeDialog: null }),
  };
});

import { ConnectorsPanel, needingYou } from './ConnectorsPanel';

const connector = (over: Partial<McpConnector>): McpConnector => ({
  id: over.name ?? 'x', name: 'x', displayName: 'X', upstream: 'https://x.example/mcp', authType: 'oauth', headers: {},
  secretNames: [], missingSecrets: [], brokerUrl: null, updatedAt: '2026-11-23T00:00:00Z', linkStatus: 'linked', ...over,
});
const LIST = {
  available: true, storeAvailable: true,
  connectors: [
    connector({ id: 'slack', name: 'slack', displayName: 'Slack' }),
    connector({ id: 'figma', name: 'figma', displayName: 'Figma', linkStatus: 'needs_link' }),
    connector({ id: 'blocked', name: 'blocked', displayName: 'Blocked one', blocked: 'Not on the allowlist' }),
  ],
  catalog: [{ name: 'Linear' }, { name: 'Sentry' }],
};

let root: Root;
let el: HTMLDivElement;
const render = async (url = '/settings#connectors') => { await act(async () => root.render(<MemoryRouter initialEntries={[url]}><ConnectorsPanel /></MemoryRouter>)); };
const tab = (name: string) => [...el.querySelectorAll('[role="tab"]')].find(t => t.textContent?.startsWith(name)) as HTMLElement | undefined;

beforeEach(() => {
  mocks.pending = null;
  mocks.list.mockReset().mockResolvedValue(LIST);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('needingYou', () => {
  it('is the servers waiting on a sign-in or secrets, not ones only an admin can unblock', () => {
    expect(needingYou(LIST.connectors).map(c => c.name)).toEqual(['figma']);
    expect(needingYou([connector({ authType: 'static', missingSecrets: ['token'] })])).toHaveLength(1);
  });
});

describe('Settings › Connectors', () => {
  it('opens on Connected, with counts, and names what needs you', async () => {
    await render();
    expect(tab('Connected')?.getAttribute('aria-selected')).toBe('true');
    expect(tab('Connected')?.textContent).toContain('3');
    expect(tab('Available')?.textContent).toContain('2');
    expect([...el.querySelectorAll('[data-row]')].map(r => r.getAttribute('data-row'))).toEqual(['slack', 'figma', 'blocked']);
    expect(el.querySelector('.sr-callout-warn')?.textContent).toContain('Figma needs you');
  });

  it('shows the orchestrator\'s own catalog under Available', async () => {
    await render();
    await act(async () => { tab('Available')!.click(); });
    expect(el.querySelector('[data-catalog]')?.textContent).toBe('LinearSentry');
  });

  it('opens on Add your own from a link that names a server URL, with it filled in', async () => {
    await render('/settings/mcp?server=https%3A%2F%2Fmcp.example.com%2Fmcp');
    expect(tab('Add your own')?.getAttribute('aria-selected')).toBe('true');
    expect(el.querySelector('[data-add-form]')?.textContent).toBe('https://mcp.example.com/mcp');
  });

  it('keeps a half-filled form across a look at another tab', async () => {
    await render('/settings/mcp?server=https%3A%2F%2Fmcp.example.com%2Fmcp');
    const form = el.querySelector('[data-add-form]');
    await act(async () => { tab('Connected')!.click(); });
    await act(async () => { tab('Add your own')!.click(); });
    expect(el.querySelector('[data-add-form]')).toBe(form);
  });

  it('goes to Connected when a sign-in starts here, where its paste box and fallback link are', async () => {
    await render('/settings/mcp?server=https%3A%2F%2Fmcp.example.com%2Fmcp');
    expect(tab('Add your own')?.getAttribute('aria-selected')).toBe('true');
    mocks.pending = { connectorId: 'figma' };
    await render('/settings/mcp?server=https%3A%2F%2Fmcp.example.com%2Fmcp');
    expect(tab('Connected')?.getAttribute('aria-selected')).toBe('true');
  });

  it('brings the paste box of the server signing in into view, not the first one, once the list has it', async () => {
    const scrolled: string[] = [];
    // jsdom has no scrollIntoView: record which paste box asks for it, counting only a scroll while its tab shows
    // (a hidden tab's panel is inert, and scrolling inside it does nothing).
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      if (!this.closest('[inert]')) scrolled.push(this.closest('form')?.getAttribute('data-connector') ?? '');
    };
    const a = connector({ id: 'a', name: 'a', displayName: 'A', authType: 'oauth', linkStatus: 'needs_link', pasteLink: true });
    const b = connector({ id: 'b', name: 'b', displayName: 'B', authType: 'oauth', linkStatus: 'needs_link', pasteLink: true });
    mocks.list.mockResolvedValue({ ...LIST, connectors: [a] });
    await render();
    // Connect is pressed on Available.
    await act(async () => { tab('Available')!.click(); });
    expect(tab('Available')?.getAttribute('aria-selected')).toBe('true');
    // B was just added from Available: the sign-in starts before the list has reloaded with it.
    mocks.pending = { connectorId: 'b' };
    await render();
    await act(async () => { await new Promise(r => window.requestAnimationFrame(r)); });
    expect(tab('Connected')?.getAttribute('aria-selected')).toBe('true');
    expect(scrolled).toEqual([]);
    mocks.list.mockResolvedValue({ ...LIST, connectors: [a, b] });
    // The catalog's reload, as it runs once the server is added.
    await act(async () => { (el.querySelector('[data-reload]') as HTMLElement).click(); });
    await act(async () => { await new Promise(r => window.requestAnimationFrame(r)); });
    // B's own box, once Connected shows it; never A's, which comes first.
    expect(scrolled).toContain('b');
    expect(scrolled).not.toContain('a');
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
  });

  it('scrolls to a listed server\'s paste box once Connected shows, when its sign-in starts from Available', async () => {
    // B is already listed, unlinked: its paste box scrolls itself while Connected is hidden, which does nothing,
    // so the panel's own scroll, after the tab switch, is the one that brings it into view.
    const scrolled: string[] = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      if (!this.closest('[inert]')) scrolled.push(this.closest('form')?.getAttribute('data-connector') ?? '');
    };
    const a = connector({ id: 'a', name: 'a', displayName: 'A', authType: 'oauth', linkStatus: 'needs_link', pasteLink: true });
    const b = connector({ id: 'b', name: 'b', displayName: 'B', authType: 'oauth', linkStatus: 'needs_link', pasteLink: true });
    mocks.list.mockResolvedValue({ ...LIST, connectors: [a, b] });
    await render();
    await act(async () => { tab('Available')!.click(); });
    mocks.pending = { connectorId: 'b' };
    await render();
    expect(scrolled).toEqual([]);
    await act(async () => { await new Promise(r => window.requestAnimationFrame(r)); });
    expect(tab('Connected')?.getAttribute('aria-selected')).toBe('true');
    expect(scrolled).toEqual(['b']);
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
  });

  it('shows Connected at once when Available empties while it is open', async () => {
    await render();
    await act(async () => { tab('Available')!.click(); });
    mocks.list.mockResolvedValue({ ...LIST, catalog: [] });
    await act(async () => { (el.querySelector('[data-reload]') as HTMLElement).click(); });
    expect(tab('Available')).toBeUndefined();
    expect(tab('Connected')?.getAttribute('aria-selected')).toBe('true');
    expect(el.querySelector('[role="tabpanel"]:not([inert]) [data-row="slack"]')).not.toBeNull();
  });

  it('opens Add your own for a later add-server link while Connectors is already open', async () => {
    function Go() { const navigate = useNavigate(); return <button data-go onClick={() => navigate('/settings/mcp?server=https%3A%2F%2Fmcp.example.com%2Fmcp')} />; }
    await act(async () => root.render(<MemoryRouter initialEntries={['/settings#connectors']}><ConnectorsPanel /><Go /></MemoryRouter>));
    expect(tab('Connected')?.getAttribute('aria-selected')).toBe('true');
    // The same panel, a new location.
    await act(async () => { (el.querySelector('[data-go]') as HTMLElement).click(); });
    expect(tab('Add your own')?.getAttribute('aria-selected')).toBe('true');
    expect(el.querySelector('[data-add-form]')?.textContent).toBe('https://mcp.example.com/mcp');
  });

  it('opens Connected for a later link to one of your servers while Connectors is already open', async () => {
    function Go() { const navigate = useNavigate(); return <button data-go onClick={() => navigate('/settings/mcp?server=figma')} />; }
    await act(async () => root.render(<MemoryRouter initialEntries={['/settings/mcp?server=https%3A%2F%2Fmcp.example.com%2Fmcp']}><ConnectorsPanel /><Go /></MemoryRouter>));
    expect(tab('Add your own')?.getAttribute('aria-selected')).toBe('true');
    const scrolled: string[] = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      if (!this.closest('[inert]')) scrolled.push(this.getAttribute('data-connector-row') ?? '');
    };
    await act(async () => { (el.querySelector('[data-go]') as HTMLElement).click(); });
    await act(async () => { await new Promise(r => window.requestAnimationFrame(r)); });
    expect(tab('Connected')?.getAttribute('aria-selected')).toBe('true');
    // Its row, once Connected shows.
    expect(scrolled).toEqual(['figma']);
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
  });

  it('leaves a link to a row on an open Connected to the row, so a later reload does not scroll back to it', async () => {
    function Go() { const navigate = useNavigate(); return <button data-go onClick={() => navigate('/settings/mcp?server=figma')} />; }
    await act(async () => root.render(<MemoryRouter initialEntries={['/settings#connectors']}><ConnectorsPanel /><Go /></MemoryRouter>));
    const scrolled: string[] = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { scrolled.push(this.getAttribute('data-connector-row') ?? ''); };
    await act(async () => { (el.querySelector('[data-go]') as HTMLElement).click(); });
    await act(async () => { await new Promise(r => window.requestAnimationFrame(r)); });
    await act(async () => { (el.querySelector('[data-reload]') as HTMLElement).click(); });
    await act(async () => { await new Promise(r => window.requestAnimationFrame(r)); });
    expect(scrolled).toEqual([]);
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
  });

  it('goes to Connected when a server added here joins the list, signed in or not', async () => {
    await render();
    await act(async () => { tab('Available')!.click(); });
    // Connect from Available added it, and its scope checklist was cancelled: no sign-in, but it's yours now.
    mocks.list.mockResolvedValue({ ...LIST, connectors: [...LIST.connectors, connector({ id: 'linear', name: 'linear', displayName: 'Linear', linkStatus: 'needs_link' })] });
    await act(async () => { (el.querySelector('[data-reload]') as HTMLElement).click(); });
    expect(tab('Connected')?.getAttribute('aria-selected')).toBe('true');
    expect(el.querySelector('[data-row="linear"]')).not.toBeNull();
  });

  it('keeps an add-server link on Add your own when a sign-in was restored from earlier', async () => {
    mocks.pending = { connectorId: 'figma' };
    await render('/settings/mcp?server=https%3A%2F%2Fmcp.example.com%2Fmcp');
    expect(tab('Add your own')?.getAttribute('aria-selected')).toBe('true');
  });

  it('says a sign-in worked, from the callback\'s ?linked=1', async () => {
    await render('/settings/mcp?server=figma&linked=1');
    expect(el.textContent).toContain('Connected. Your agents can use it now.');
  });

  it('leaves Available out when the orchestrator offers no catalog, and warns without a broker', async () => {
    mocks.list.mockResolvedValue({ ...LIST, available: false, catalog: [] });
    await render();
    expect(tab('Available')).toBeUndefined();
    expect(el.textContent).toContain('No MCP broker is set up');
  });
});
