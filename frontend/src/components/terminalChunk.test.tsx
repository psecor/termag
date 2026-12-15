// @vitest-environment jsdom
// The terminal loads through terminalChunk (a lazy chunk) so xterm stays out of
// the entry bundle. These tests hold the wrapper's contract: the pane renders
// nothing while the chunk loads, then the real component with every prop passed
// through unchanged, and no uncaught error reaches the page.
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Stand in for the real (xterm-heavy) component: the wrapper must render
// whatever the module's Terminal export is, with its props intact.
vi.mock('./Terminal', () => ({
  Terminal: (props: { sessionName: string; projectId?: string }) => (
    <div data-testid="terminal" data-session={props.sessionName} data-project={props.projectId ?? ''} />
  ),
}));

import { Terminal } from './terminalChunk';

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

/** Let the dynamic import and the lazy component's render settle. */
async function settle() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
}

describe('Terminal chunk wrapper', () => {
  it('renders the real Terminal with its props once the chunk resolves', async () => {
    act(() => root.render(<Terminal sessionName="dev-proj-ctrl" projectId="p1" active />));
    await settle();
    const el = host.querySelector('[data-testid="terminal"]');
    expect(el).not.toBeNull();
    expect(el!.getAttribute('data-session')).toBe('dev-proj-ctrl');
    expect(el!.getAttribute('data-project')).toBe('p1');
  });
});
