// @vitest-environment jsdom
// The redesigned Linked accounts and SSH keys sections: GitHub's states and
// actions, the gateway switch, and adding, refusing and removing SSH keys.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  get: vi.fn(), setClaudeGateway: vi.fn(), removeVercelKey: vi.fn(), connectGithub: vi.fn(), disconnectGithub: vi.fn(), recheckGithub: vi.fn(),
  listKeys: vi.fn(), addKey: vi.fn(), removeKey: vi.fn(), listBoxes: vi.fn(),
}));
vi.mock('../../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../../services/api')>('../../../services/api');
  return {
    ...actual,
    credentialsApi: { get: mocks.get, setClaudeGateway: mocks.setClaudeGateway, removeVercelKey: mocks.removeVercelKey, connectGithub: mocks.connectGithub, disconnectGithub: mocks.disconnectGithub, recheckGithub: mocks.recheckGithub },
    sshKeysApi: { list: mocks.listKeys, add: mocks.addKey, remove: mocks.removeKey },
    instancesApi: { list: mocks.listBoxes },
  };
});
vi.mock('../../../observability', () => ({ recordProductEvent: vi.fn() }));
vi.mock('../FireworksCredential', () => ({ FireworksCredential: () => <div>fireworks row</div> }));

import { LinkedAccountsPanel } from './LinkedAccountsPanel';
import { SshKeysPanel, looksLikePrivateKey } from './SshKeysPanel';

const STATUS = {
  claudeGateway: { available: true, enabled: true },
  github: { available: true, connected: { label: 'gho_…k3Fz', updatedAt: '2026-11-23T16:02:00Z', orgs: { 'example-org': { status: 'ok' }, 'example-sso': { status: 'sso-required', ssoUrl: 'https://github.com/orgs/example-sso/sso' } } }, boxGate: { armed: false } },
  fireworks: { available: true, required: false, key: null, unreadable: false },
};
const KEY = { id: 'k1', type: 'ED25519', bits: 256, comment: 'ada@mbp', fingerprint: 'SHA256:9vQ3mKx1Lr0aZt7pB2nE4cWfYhU8sJd6oGq5iVlNkTA', createdAt: '2026-09-14T00:00:00Z' };

let root: Root;
let el: HTMLDivElement;
const render = async (node: React.ReactNode) => { await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>)); };
const click = async (t: Element | null | undefined) => { expect(t).toBeTruthy(); await act(async () => { (t as HTMLElement).click(); }); };
const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === text);
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

beforeEach(() => {
  for (const f of Object.values(mocks)) f.mockReset();
  mocks.get.mockResolvedValue(STATUS);
  mocks.setClaudeGateway.mockResolvedValue({ enabled: false });
  mocks.recheckGithub.mockResolvedValue(undefined);
  mocks.disconnectGithub.mockResolvedValue({});
  mocks.connectGithub.mockResolvedValue({ label: 'gho_new' });
  mocks.listKeys.mockResolvedValue([KEY]);
  mocks.addKey.mockResolvedValue({ ...KEY, id: 'k2', comment: 'ada@mini', boxes: { updated: ['termag-18'], pending: [], failed: [] } });
  mocks.removeKey.mockResolvedValue({ boxes: { updated: ['termag-18'], pending: [], failed: [] } });
  mocks.listBoxes.mockResolvedValue([{ id: 'b0', name: 'laptop-box', kind: 'external', status: 'ready' }, { id: 'b1', name: 'termag-18', kind: 'ec2', status: 'ready' }]);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('Linked accounts', () => {
  it('shows GitHub connected with its token, its organizations, and Fireworks', async () => {
    await render(<LinkedAccountsPanel />);
    expect(el.textContent).toContain('Connected');
    expect(el.textContent).toContain('gho_…k3Fz');
    expect(el.textContent).toContain('example-org');
    expect(el.querySelector('a[href="https://github.com/orgs/example-sso/sso"]')).not.toBeNull();
    // The SSO sentence is a wrapping line under the chips; the chip is just the org's name.
    expect(el.querySelector('.sr-org-note a')?.textContent).toBe('Authorize this token for example-sso SSO');
    expect([...el.querySelectorAll('.sr-tag-warn')].map(t => t.textContent)).toContain('example-sso');
    expect(el.textContent).toContain('fireworks row');
  });

  it('re-checks, replaces, and disconnects after asking', async () => {
    await render(<LinkedAccountsPanel />);
    await click(button('Re-check'));
    expect(mocks.recheckGithub).toHaveBeenCalled();
    await click(button('Replace token'));
    await type(el.querySelector('input[type="password"]') as HTMLInputElement, 'gho_new');
    await click(button('Save'));
    expect(mocks.connectGithub).toHaveBeenCalledWith('gho_new');
    await click(button('Disconnect'));
    const confirm = [...document.querySelectorAll('[role="alertdialog"] button')].find(b => b.textContent === 'Disconnect');
    await click(confirm);
    expect(mocks.disconnectGithub).toHaveBeenCalled();
  });

  it('switches Claude through the gateway', async () => {
    await render(<LinkedAccountsPanel />);
    await click(el.querySelector('input[aria-label="Claude through the termag gateway"]'));
    expect(mocks.setClaudeGateway).toHaveBeenCalledWith(false);
  });

  it('offers no gateway switch where the gateway isn\'t set up', async () => {
    mocks.get.mockResolvedValue({ ...STATUS, claudeGateway: { available: false, enabled: true } });
    await render(<LinkedAccountsPanel />);
    expect(el.querySelector('input[aria-label="Claude through the termag gateway"]')).toBeNull();
    expect(el.textContent).toContain('Not set up on this orchestrator');
  });

  it('keeps a stored Vercel key removable even where its gateway is off', async () => {
    mocks.removeVercelKey.mockResolvedValue(undefined);
    mocks.get.mockResolvedValue({ ...STATUS, vercel: { available: false, key: { hint: 'vck_ab', updatedAt: '2026-11-20T00:00:00Z' } } });
    await render(<LinkedAccountsPanel />);
    expect(el.textContent).toContain('Vercel AI Gateway');
    await click(button('Remove from termag'));
    expect(mocks.removeVercelKey).toHaveBeenCalled();
  });

  it('asks for a token when GitHub isn\'t connected', async () => {
    mocks.get.mockResolvedValue({ ...STATUS, github: { ...STATUS.github, connected: null } });
    await render(<LinkedAccountsPanel />);
    expect(el.textContent).toContain('Not connected');
    expect(el.querySelector('input[type="password"]')).not.toBeNull();
  });
});

describe('SSH keys', () => {
  it('lists keys with their fingerprints and the connect command', async () => {
    await render(<SshKeysPanel />);
    expect(el.textContent).toContain('ada@mbp');
    expect(el.textContent).toContain(KEY.fingerprint);
    // A running EC2 box, not a self-managed one: termag ssh goes over SSM.
    expect(el.textContent).toContain('termag ssh termag-18');
  });

  it('adds a public key and says which boxes took it', async () => {
    await render(<SshKeysPanel />);
    await type(el.querySelector('input[aria-label="Public key"]') as HTMLInputElement, 'ssh-ed25519 AAAA ada@mini');
    await click(button('Add key'));
    expect(mocks.addKey).toHaveBeenCalledWith('ssh-ed25519 AAAA ada@mini');
    expect(el.textContent).toContain('ada@mini');
  });

  it('refuses a private key before it is sent', async () => {
    expect(looksLikePrivateKey('-----BEGIN OPENSSH PRIVATE KEY-----\nabc')).toBe(true);
    expect(looksLikePrivateKey('ssh-ed25519 AAAA me')).toBe(false);
    await render(<SshKeysPanel />);
    await type(el.querySelector('input[aria-label="Public key"]') as HTMLInputElement, '-----BEGIN OPENSSH PRIVATE KEY-----');
    expect(el.textContent).toContain('That looks like a private key');
    expect((el.querySelector('input[aria-label="Public key"]') as HTMLInputElement).value).toBe('');
    expect(mocks.addKey).not.toHaveBeenCalled();
  });

  it('adds one key at a time, however fast Add is pressed', async () => {
    let finish: (v: unknown) => void = () => {};
    mocks.addKey.mockImplementationOnce(() => new Promise(r => { finish = r; }));
    await render(<SshKeysPanel />);
    await type(el.querySelector('input[aria-label="Public key"]') as HTMLInputElement, 'ssh-ed25519 AAAA ada@mini');
    const form = el.querySelector('form') as HTMLFormElement;
    await act(async () => { form.requestSubmit(); form.requestSubmit(); });
    expect(mocks.addKey).toHaveBeenCalledTimes(1);
    expect((el.querySelector('input[aria-label="Public key"]') as HTMLInputElement).readOnly).toBe(true);
    await act(async () => { finish({ ...KEY, id: 'k2', comment: 'ada@mini', boxes: { updated: [], pending: [], failed: [] } }); });
  });

  it('removes a key after asking', async () => {
    await render(<SshKeysPanel />);
    await click(button('Remove'));
    // The confirm names the key by its fingerprint, so two alike are told apart.
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(KEY.fingerprint);
    const confirm = [...document.querySelectorAll('[role="alertdialog"] button')].find(b => b.textContent === 'Remove');
    await click(confirm);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(mocks.removeKey).toHaveBeenCalledWith('k1');
    expect(el.textContent).not.toContain('ada@mbp');
  });
});
