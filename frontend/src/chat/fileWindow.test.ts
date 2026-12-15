// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileWindowPath, isFileWindow, openFileWindow } from './fileWindow';

describe('a file\'s own window', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('is the file\'s route with ?window', () => {
    expect(fileWindowPath('notes', 'docs/a b.md')).toBe('/f/notes/docs/a%20b.md?window');
    expect(isFileWindow('?window')).toBe(true);
    expect(isFileWindow('?tab=t1&window')).toBe(true);
    expect(isFileWindow('?tab=t1')).toBe(false);
  });

  it('opens a fresh popup on the file each time, with this page its opener, and reuses no named window', () => {
    const w = { focus: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(w as unknown as Window);
    openFileWindow('notes', 'plan.md', '/termag/');
    openFileWindow('notes', 'plan.md', '/termag/');
    expect(open).toHaveBeenCalledTimes(2);
    for (const call of open.mock.calls) {
      expect(call[0]).toBe('/termag/f/notes/plan.md?window');
      expect(call[1]).toBe('_blank');
      expect(call[2]).toContain('popup');
      expect(call[2]).not.toContain('noopener');
    }
    expect(w.focus).toHaveBeenCalledTimes(2);
  });

  it('does nothing when the popup is blocked', () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    expect(() => openFileWindow('notes', 'plan.md', '/termag/')).not.toThrow();
  });
});
