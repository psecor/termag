import { describe, expect, it } from 'vitest';
import { OWNER_SUSPENDED_MESSAGE, ownerRefusal } from './ownerAccess';

describe('ownerRefusal', () => {
  it('refuses a suspended user', () => {
    expect(ownerRefusal({ suspendedAt: new Date() })).toBe(OWNER_SUSPENDED_MESSAGE);
  });
  it('lets a user who is not suspended in', () => {
    expect(ownerRefusal({ suspendedAt: null })).toBeNull();
    expect(ownerRefusal({})).toBeNull();
  });
});
