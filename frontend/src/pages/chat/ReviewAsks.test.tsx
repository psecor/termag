// @vitest-environment jsdom
// The Reviews button beside New session: a dot while reviews wait on you, none otherwise.
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { ReviewAsksRow, ReviewsButton } from './ReviewAsks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
function show(waiting?: number) {
  host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(<MemoryRouter><ReviewsButton waiting={waiting} /></MemoryRouter>); });
  return host;
}
afterEach(() => { host?.remove(); host = null; });

describe('ReviewsButton', () => {
  it('shows a dot and says how many wait while reviews wait on you', () => {
    const el = show(3);
    expect(el.querySelector('.sb-reviews-dot')).not.toBeNull();
    expect(el.querySelector('a')?.getAttribute('aria-label')).toBe('Reviews, 3 waiting on you');
  });
  it('has no dot with none waiting', () => {
    const el = show(0);
    expect(el.querySelector('.sb-reviews-dot')).toBeNull();
    expect(el.querySelector('a')?.getAttribute('aria-label')).toBe('Reviews');
  });
  it('puts the dot on the Reviews row too, and no label on the button', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => { root.render(<MemoryRouter><ReviewAsksRow count={2} requesters={['a']} waiting={2} /><ReviewsButton waiting={0} /></MemoryRouter>); });
    expect(host.querySelector('.sb-reviews .sb-reviews-dot')).not.toBeNull();
    expect(host.querySelector('.sb-reviews-button-label')).toBeNull();
  });
});
