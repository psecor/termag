import { describe, expect, it } from 'vitest';
import { quotaRefusalHold } from './quotaRefusalHold';

describe('quotaRefusalHold', () => {
  it('holds a refusal for its key and at least its size, until the hold runs out', () => {
    let t = 1_000;
    const hold = quotaRefusalHold(() => t, 10_000);
    expect(hold.check('box:b\0team', 5)).toBeNull();
    hold.remember('box:b\0team', 5, 'team is over its quota');
    expect(hold.check('box:b\0team', 5)).toBe('team is over its quota');
    expect(hold.check('box:b\0team', 6)).toBe('team is over its quota');
    // A smaller put may still fit; another caller or space was never refused.
    expect(hold.check('box:b\0team', 4)).toBeNull();
    expect(hold.check('box:c\0team', 5)).toBeNull();
    expect(hold.check('box:b\0other', 5)).toBeNull();
    t += 9_999;
    expect(hold.check('box:b\0team', 5)).not.toBeNull();
    t += 1;
    expect(hold.check('box:b\0team', 5)).toBeNull();
    expect(hold.size()).toBe(0);
  });

  it('keeps the smallest refused size while the hold lasts, and restarts the hold on each refusal', () => {
    let t = 0;
    const hold = quotaRefusalHold(() => t, 10_000);
    hold.remember('k', 8, 'full');
    t = 5_000;
    hold.remember('k', 3, 'full');
    expect(hold.check('k', 3)).toBe('full');
    t = 14_000;
    expect(hold.check('k', 3)).toBe('full');
    t = 15_000;
    expect(hold.check('k', 3)).toBeNull();
  });

  it('drops the oldest past its bound', () => {
    const hold = quotaRefusalHold(() => 0, 10_000, 2);
    hold.remember('a', 1, 'x');
    hold.remember('b', 1, 'x');
    hold.remember('a', 1, 'x'); // refreshed: now the newest
    hold.remember('c', 1, 'x');
    expect(hold.size()).toBe(2);
    expect(hold.check('b', 1)).toBeNull();
    expect(hold.check('a', 1)).toBe('x');
    expect(hold.check('c', 1)).toBe('x');
  });
});
