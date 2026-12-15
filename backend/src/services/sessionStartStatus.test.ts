import { describe, expect, it } from 'vitest';
import { sessionStartApplies, SESSION_START_EVENT } from './sessionStartStatus';

describe('sessionStartApplies', () => {
  it('is the hook termag-status sends', () => {
    expect(SESSION_START_EVENT).toBe('session-start');
  });

  it('applies to a session with no status, or one not running', () => {
    expect(sessionStartApplies(undefined)).toBe(true);
    expect(sessionStartApplies('not_running')).toBe(true);
  });

  it('never overwrites a turn: a late session-start after the launch prompt began is dropped', () => {
    expect(sessionStartApplies('working')).toBe(false);
    expect(sessionStartApplies('waiting')).toBe(false);
  });

  it('leaves an idle session alone (a /clear at the prompt)', () => {
    expect(sessionStartApplies('idle')).toBe(false);
  });

  it('never applies a desktop thread\'s start: it says nothing about the tmux agent pane it is filed under', () => {
    expect(sessionStartApplies(undefined, 't3:claude')).toBe(false);
    expect(sessionStartApplies('not_running', 't3:claude')).toBe(false);
    expect(sessionStartApplies(undefined, 'claude')).toBe(true);
  });
});
