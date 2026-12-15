// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ suspendUsers: vi.fn(), liftSuspension: vi.fn(), purgeUser: vi.fn() }));
vi.mock('../../services/adminApi', () => ({ adminApi: mocks }));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: async () => {} }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { SuspendDialog, PurgeDialog, UsersSuspendBar, UserSuspensionCard } = await import('./UserSuspension');

let host: HTMLElement; let root: Root;
const users = [
  { id: 'u1', email: 'riley@example.com', unixUsername: 'riley' },
  { id: 'u2', email: 'sam@example.com', unixUsername: 'sam' },
];
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => { Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
};
const button = (label: RegExp) => [...document.querySelectorAll('button')].find(b => label.test(b.textContent ?? ''))!;

beforeEach(() => { vi.clearAllMocks(); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ''; });

describe('SuspendDialog', () => {
  it('lists every user, needs a reason, and sends the ids with it', async () => {
    mocks.suspendUsers.mockResolvedValue({ results: [{ userId: 'u1', email: 'riley@example.com', ok: true, steps: [] }, { userId: 'u2', email: 'sam@example.com', ok: false, error: 'boom' }] });
    await act(async () => { root.render(<SuspendDialog users={users} onClose={() => {}} onDone={() => {}} />); });
    const list = document.querySelector('[aria-label="users to suspend"]')!;
    expect(list.textContent).toContain('riley');
    expect(list.textContent).toContain('sam@example.com');
    expect((button(/^Suspend$/) as HTMLButtonElement).disabled).toBe(true);
    await type(document.querySelector('textarea')!, 'left the company');
    expect((button(/^Suspend$/) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { button(/^Suspend$/).click(); });
    await flush();
    expect(mocks.suspendUsers).toHaveBeenCalledWith(['u1', 'u2'], 'left the company');
    expect(document.querySelector('[aria-label="suspension results"]')!.textContent).toContain('boom');
  });

  it('says up front that more than 50 users cannot go in one batch, and keeps Suspend disabled', async () => {
    const many = Array.from({ length: 51 }, (_, i) => ({ id: `u${i}`, email: `u${i}@example.com`, unixUsername: `u${i}` }));
    await act(async () => { root.render(<SuspendDialog users={many} onClose={() => {}} onDone={() => {}} />); });
    await type(document.querySelector('textarea')!, 'left');
    expect(document.body.textContent).toContain('At most 50 users');
    expect((button(/^Suspend$/) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('PurgeDialog', () => {
  it('stays disabled until the user\'s email is typed', async () => {
    mocks.purgeUser.mockResolvedValue({ userId: 'u1', email: 'riley@example.com', steps: [{ step: 'boxes', outcome: 'done', detail: 'b: terminated' }] });
    await act(async () => { root.render(<PurgeDialog user={users[0]} onClose={() => {}} onDone={() => {}} />); });
    const purge = () => button(/^Purge$/) as HTMLButtonElement;
    expect(purge().disabled).toBe(true);
    await type(document.querySelector('input')!, 'riley');
    expect(purge().disabled).toBe(true);
    await type(document.querySelector('input')!, 'Riley@example.com');
    expect(purge().disabled).toBe(false);
    await act(async () => { purge().click(); });
    await flush();
    expect(mocks.purgeUser).toHaveBeenCalledWith('u1', 'Riley@example.com');
    expect(document.body.textContent).toContain('b: terminated');
  });
});

describe('UsersSuspendBar', () => {
  it('disables Suspend with nothing ticked and counts what is', async () => {
    await act(async () => { root.render(<UsersSuspendBar filter="all" onFilter={() => {}} selected={[]} onClearSelection={() => {}} onChanged={() => {}} />); });
    expect((button(/Suspend/) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { root.render(<UsersSuspendBar filter="14" onFilter={() => {}} selected={users as never} onClearSelection={() => {}} onChanged={() => {}} />); });
    expect(button(/Suspend 2/)).toBeTruthy();
    expect(host.textContent).toContain('2 selected');
    expect(host.textContent).toContain('Not seen in 14+ days');
  });
});

describe('UserSuspensionCard', () => {
  const detail = (by: string | null) => ({ id: 'u1', email: 'riley@example.com', unixUsername: 'riley', lastOktaSignInAt: null, suspended: { at: '2026-12-01T00:00:00Z', reason: 'deprovisioned by Okta (SCIM)', by } }) as never;
  const now = Date.parse('2026-12-04T00:00:00Z');
  it('says a suspension came from Okta, with a tag', async () => {
    await act(async () => { root.render(<UserSuspensionCard user={detail('okta-scim')} now={now} onChanged={() => {}} />); });
    expect(document.querySelector('[aria-label="suspended by Okta"]')?.textContent).toContain('Okta (SCIM)');
    expect(document.body.textContent).toContain('Okta suspended this');
  });
  it('names the admin who suspended and shows no Okta tag', async () => {
    await act(async () => { root.render(<UserSuspensionCard user={detail('admin@example.com')} now={now} onChanged={() => {}} />); });
    expect(document.querySelector('[aria-label="suspended by Okta"]')).toBeNull();
    expect(document.body.textContent).toContain('by admin@example.com');
  });
});
