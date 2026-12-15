// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const recordRenderError = vi.hoisted(() => vi.fn());
vi.mock('../observability', () => ({ recordRenderError }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { AppErrorBoundary } = await import('./AppErrorBoundary');

function Boom(): React.ReactElement { throw new Error('render failed'); }

afterEach(() => { vi.restoreAllMocks(); recordRenderError.mockClear(); document.body.innerHTML = ''; });

describe('AppErrorBoundary', () => {
  it('records a caught render error once, by boundary, and still shows its message', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => { root.render(<AppErrorBoundary><Boom /></AppErrorBoundary>); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('render failed');
    expect(recordRenderError).toHaveBeenCalledTimes(1);
    expect(recordRenderError.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(recordRenderError.mock.calls[0][1]).toBe('app');
    act(() => root.unmount());
  });
});
