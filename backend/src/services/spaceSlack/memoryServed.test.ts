import { describe, expect, it } from 'vitest';
import { memoryServedSince, noteMemoryServed, resetMemoryServed } from './memoryServed';

describe('memoryServed', () => {
  it('keeps a box\'s memory fetch for the driver, not a person\'s', () => {
    resetMemoryServed();
    const versions = [{ path: '.termag/memory/a.md', versionId: 'v1' }];
    noteMemoryServed({ spaceId: 's', caller: { kind: 'user', userId: 'u' }, versions }, 1000);
    expect(memoryServedSince('b1', 's', 0, 1000)).toBeNull();
    noteMemoryServed({ spaceId: 's', caller: { kind: 'box', userId: 'u', instanceId: 'b1' }, versions }, 1000);
    expect(memoryServedSince('b1', 's', 0, 1000)).toEqual(versions);
    // Only a fetch since the turn was sent, and not a stale one.
    expect(memoryServedSince('b1', 's', 2000, 2500)).toBeNull();
    expect(memoryServedSince('b1', 's', 0, 1000 + 6 * 60_000)).toBeNull();
  });
});
