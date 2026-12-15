import { describe, expect, it } from 'vitest';
import { SUSPEND_CHANNEL, suspendPayload, parseSuspendPayload } from './suspendBus';

describe('offboard bus payload', () => {
  it('round-trips a user id and rejects anything else', () => {
    expect(SUSPEND_CHANNEL).toMatch(/^[a-z_][a-z0-9_]{0,62}$/);
    expect(parseSuspendPayload(suspendPayload('u-riley'))).toBe('u-riley');
    expect(parseSuspendPayload('')).toBeNull();
    expect(parseSuspendPayload('{"u":5}')).toBeNull();
    expect(parseSuspendPayload('not json')).toBeNull();
  });
});
