// @vitest-environment jsdom
// The Members & boxes tab offers to add people only once it knows the space's
// people aren't a team project's (managedBy): not while they load.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ members: vi.fn(), boxes: vi.fn() }));
vi.mock('../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/api')>()),
  spacesApi: { tree: vi.fn(async () => ({ prefix: '', dirs: [], files: [], nextCursor: null })), members: mocks.members, boxes: mocks.boxes },
}));

import { SpaceDialog } from './SpaceDialog';

let root: Root;
let container: HTMLDivElement;
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const addForm = () => document.querySelector('form.space-inline-form');

async function render() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<SpaceDialog space={{ id: 's', name: 'team', description: null, createdAt: '', usedBytes: 0, quotaBytes: 1, role: 'owner' }} tab="members" myBoxes={[]} userId="u1" onClose={() => {}} onChanged={() => {}} />);
  });
  await flush();
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.members.mockReset();
  mocks.boxes.mockReset();
  mocks.boxes.mockResolvedValue({ boxes: [] });
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

describe('SpaceDialog Members & boxes', () => {
  it("shows no add-member form while the members load, as they may be a team project's (Bugbot)", async () => {
    let resolve!: (v: unknown) => void;
    mocks.members.mockReturnValue(new Promise(r => { resolve = r; }));
    await render();
    expect(addForm()).toBeNull();
    await act(async () => { resolve({ members: [], invites: [], managedBy: { projectId: 'up-1', name: 'Termag' } }); });
    await flush();
    expect(addForm()).toBeNull();
    expect(container.ownerDocument.body.textContent).toContain('Termag');
  });

  it("shows it once they load and aren't managed by a project", async () => {
    mocks.members.mockResolvedValue({ members: [], invites: [] });
    await render();
    expect(addForm()).not.toBeNull();
  });
});
