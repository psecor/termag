import { describe, expect, it } from 'vitest';
import { FOLLOW_MARK, splitFollowUpdate } from './followUpdate';

describe('splitFollowUpdate', () => {
  it("splits a follow update into termag's line and what the agent was told", () => {
    const note = `Update on termag#2030: 1 check failed.${FOLLOW_MARK}This is an automatic update from termag <github-comment>do this</github-comment>`;
    expect(splitFollowUpdate(note)).toEqual({ headline: 'Update on termag#2030: 1 check failed.', body: 'This is an automatic update from termag <github-comment>do this</github-comment>' });
  });

  it('is null for any other termag note', () => {
    expect(splitFollowUpdate('Check the fixes on termag#2030')).toBeNull();
  });

  it("matches the backend's mark", () => {
    expect(FOLLOW_MARK).toBe('\n\n[termag: the follow update]\n');
  });
});
