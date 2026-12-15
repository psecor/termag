// @vitest-environment jsdom
// The sidebar's invites (ShareInvites.tsx): listed only under box-sharing-enabled; Accept makes the share and tells
// the list, Decline answers it, and a refusal says why on the invite's own row.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShareInvites } from './ShareInvites';

const s = vi.hoisted(() => ({
  on: true,
  listInvites: vi.fn(),
  acceptInvite: vi.fn(),
  declineInvite: vi.fn(),
}));
vi.mock('../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../services/api')>('../../services/api');
  return { ...actual, sharingApi: { ...actual.sharingApi, listInvites: s.listInvites, acceptInvite: s.acceptInvite, declineInvite: s.declineInvite } };
});
vi.mock('../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../flags')>('../../flags');
  return { ...actual, useFlag: <T,>(key: string, fallback: T) => (key === 'box-sharing-enabled' ? s.on as T : fallback) };
});

const invite = { id: 'inv1', projectName: 'peer-reviews', inviterName: 'Mitchell Suzuki', inviterUsername: 'msuzuki', createdAt: '2026-11-18T22:44:30Z' };

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  s.on = true;
  s.listInvites.mockReset().mockResolvedValue([invite]);
  s.acceptInvite.mockReset().mockResolvedValue({ ok: true });
  s.declineInvite.mockReset().mockResolvedValue({ ok: true });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function draw(onAccepted = vi.fn()) {
  await act(async () => { root.render(<ShareInvites onAccepted={onAccepted} />); });
  return onAccepted;
}
const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name) as HTMLButtonElement;

describe('ShareInvites', () => {
  it('lists a pending invite with who shared what', async () => {
    await draw();
    expect(host.textContent).toContain('Mitchell Suzuki shared peer-reviews with you');
    expect(button('Accept')).toBeTruthy();
    expect(button('Decline')).toBeTruthy();
  });

  it('shows nothing, and reads nothing, while box-sharing-enabled is off', async () => {
    s.on = false;
    await draw();
    expect(s.listInvites).not.toHaveBeenCalled();
    expect(host.textContent).toBe('');
  });

  it('accepts: the share is made, the row goes and the list hears of it', async () => {
    const onAccepted = await draw();
    await act(async () => { button('Accept').click(); });
    expect(s.acceptInvite).toHaveBeenCalledWith('inv1');
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain('peer-reviews');
  });

  it('declines without telling the list', async () => {
    const onAccepted = await draw();
    await act(async () => { button('Decline').click(); });
    expect(s.declineInvite).toHaveBeenCalledWith('inv1');
    expect(onAccepted).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain('peer-reviews');
  });

  // Bugbot on #2095: a read that started before the answer (mount, focus) came back after it and put the row back.
  it("doesn't let a read that started before an answer bring the invite back", async () => {
    let late: (v: unknown) => void = () => {};
    await draw();
    s.listInvites.mockImplementationOnce(() => new Promise(r => { late = r; }));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await act(async () => { button('Accept').click(); });
    await act(async () => { late([invite]); });
    expect(host.textContent).not.toContain('peer-reviews');
  });

  // Devin on #2095: a re-invite reuses the invite's id, so an id answered here must show again when it's pending again.
  it('shows a re-sent invite with the same id on the next read', async () => {
    await draw();
    await act(async () => { button('Decline').click(); });
    expect(host.textContent).not.toContain('peer-reviews');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(host.textContent).toContain('Mitchell Suzuki shared peer-reviews with you');
  });

  it('says why an accept was refused, on that row', async () => {
    s.acceptInvite.mockRejectedValue({ response: { status: 403, data: { code: 'sharing_disabled', error: 'off' } } });
    const onAccepted = await draw();
    await act(async () => { button('Accept').click(); });
    expect(onAccepted).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Sharing isn't on for you yet");
  });
});
