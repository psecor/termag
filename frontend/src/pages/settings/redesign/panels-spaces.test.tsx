// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { SpaceDialog } from '../../../components/SpaceDialog';
import { SpacesPanel } from './SpacesPanel';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  boxes: vi.fn(),
}));
vi.mock('../../../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'user1' } }) }));
vi.mock('../../../services/api', () => ({ spacesApi: { list: mocks.list, create: mocks.create }, instancesApi: { list: mocks.boxes } }));
vi.mock('../../../components/SpaceDialog', () => ({
  SpaceDialog: ({ space, tab, myBoxes, userId, onChanged, onClose }: ComponentProps<typeof SpaceDialog>) => (
    <div role="dialog" aria-label={space.name}>
      <p>{tab}:{myBoxes.map(box => box.name).join(',')}:{userId}</p>
      <button onClick={onChanged}>Change space</button>
      <button onClick={onClose}>Close space</button>
    </div>
  ),
}));

let root: Root;
let el: HTMLDivElement;
const render = async () => { await act(async () => root.render(<SpacesPanel />)); };
const click = async (node: HTMLElement | null) => {
  expect(node).not.toBeNull();
  await act(async () => node?.click());
};
const owned = { id: 'space1', name: 'team-files', role: 'owner', readOnly: false };
const shared = { id: 'space2', name: 'old-space', role: 'viewer', readOnly: true };

beforeEach(() => {
  mocks.list.mockReset().mockResolvedValue({ spaces: [owned, shared] });
  mocks.create.mockReset().mockResolvedValue({ space: owned });
  mocks.boxes.mockReset().mockResolvedValue([{ id: 'box1', name: 'my-box' }]);
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

it('lists all spaces with access and reuses the dialog for files and management', async () => {
  await render();
  const row = el.querySelector('[aria-label="Open files in old-space"]')?.closest('.sr-row');
  expect(row?.textContent).toContain('viewer');
  expect(row?.textContent).toContain('Read-only');
  await click(el.querySelector('[aria-label="Open files in old-space"]'));
  expect(document.querySelector('[role="dialog"][aria-label="old-space"]')?.textContent).toContain('files:my-box:user1');
  await click(document.querySelector('[role="dialog"] button:last-child'));
  await click(el.querySelector('[aria-label="Manage team-files"]'));
  expect(document.querySelector('[role="dialog"][aria-label="team-files"]')?.textContent).toContain('members:my-box:user1');
  mocks.list.mockResolvedValue({ spaces: [{ ...owned, name: 'renamed' }, shared] });
  await click(document.querySelector('[role="dialog"] button:first-of-type'));
  expect(el.textContent).toContain('renamed');
});

it('creates a space and refreshes the list', async () => {
  mocks.list.mockResolvedValueOnce({ spaces: [] });
  await render();
  expect(el.textContent).toContain('No spaces yet');
  const input = el.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'team-files');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(el.querySelector('button[type="submit"]'));
  expect(mocks.create).toHaveBeenCalledWith('team-files');
  expect(mocks.list).toHaveBeenCalledTimes(2);
  expect(el.textContent).toContain('team-files');
});

it.each(['success', 'failure'])('ignores a stale reload that finishes with %s', async outcome => {
  await render();
  await click(el.querySelector('[aria-label="Manage team-files"]'));
  const changeSpace = document.querySelector<HTMLButtonElement>('[role="dialog"] button:first-of-type');
  let finishOlder!: () => void;
  mocks.list.mockReturnValueOnce(new Promise((resolve, reject) => {
    finishOlder = () => {
      if (outcome === 'success') resolve({ spaces: [owned, shared] });
      else reject(new Error('Could not refresh spaces'));
    };
  }));
  await click(changeSpace);
  mocks.list.mockResolvedValueOnce({ spaces: [{ ...owned, name: 'renamed' }, shared] });
  await click(changeSpace);
  expect(el.textContent).toContain('renamed');

  await act(async () => finishOlder());
  expect(el.textContent).toContain('renamed');
  expect(el.textContent).not.toContain('team-files');
  expect(el.querySelector('[role="alert"]')).toBeNull();
});
