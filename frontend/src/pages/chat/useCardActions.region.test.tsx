// @vitest-environment jsdom
// The sidebar's Undo toast keeps inside the sidebar (useCardActions.tsx SidebarSnackbarRegion, sessionCard.css): its
// region carries the sidebar's width as --sb-toast-room, and data-narrow when that's under LaunchPad's 320 px toast.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { snackbarQueue, Toast } from '@launchpad-ui/components';
import { SidebarSnackbarRegion } from './useCardActions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('SidebarSnackbarRegion', () => {
  let host: HTMLDivElement;
  let root: Root;
  let keys: string[];

  function show(sidebarWidth: number) {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const w = this.classList.contains('chat-sidebar') ? sidebarWidth : 0;
      return { left: 0, top: 0, right: w, bottom: 0, width: w, height: 0, x: 0, y: 0, toJSON: () => ({}) };
    });
    act(() => {
      root.render(
        <aside className="chat-sidebar">
          <SidebarSnackbarRegion>{({ toast }) => <Toast toast={toast} variant="snackbar" className="sb-toast" />}</SidebarSnackbarRegion>
        </aside>,
      );
    });
    act(() => { keys.push(snackbarQueue.add({ title: 'Archived “sidebar-polish”', status: 'info' })); });
    return document.querySelector<HTMLElement>('.sb-toast-region')!;
  }

  beforeEach(() => {
    keys = [];
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => { for (const k of keys) snackbarQueue.close(k); });
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('gives a narrow sidebar’s toast its width, and marks it narrow', () => {
    const region = show(220);
    expect(region.style.getPropertyValue('--sb-toast-room')).toBe('220px');
    expect(region.hasAttribute('data-narrow')).toBe(true);
    expect(region.querySelector('.sb-toast')).not.toBeNull();
  });

  it('a wide sidebar keeps LaunchPad’s spacing: its toast is 320 px, the cap', () => {
    const region = show(400);
    expect(region.style.getPropertyValue('--sb-toast-room')).toBe('400px');
    expect(region.hasAttribute('data-narrow')).toBe(false);
  });

  it('a sidebar collapsed to its rail leaves the toast at LaunchPad’s width', () => {
    const region = show(52);
    expect(region.style.getPropertyValue('--sb-toast-room')).toBe('');
    expect(region.hasAttribute('data-narrow')).toBe(false);
  });
});
