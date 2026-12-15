import { describe, expect, it } from 'vitest';
import { lockedTask } from './testkit';
import { opLog, parseSetVars } from './op';
import { checkAlways } from './check';

describe('op.set-vars', () => {
  it('reads a JSON object of plain values', () => {
    expect(parseSetVars('{"a":"b","n":1,"o":{"x":[1]}}')).toEqual({ a: 'b', n: 1, o: { x: [1] } });
  });

  it.each([
    [undefined, /needs a `vars`/], ['nope', /not JSON/], ['[1]', /JSON object/], ['"s"', /JSON object/],
    ['{"termagNeedsPersonAnswer":1}', /may set/],
    ['{"limit":1e309}', /not a finite number/], ['{"limits":{"daily":1e309}}', /not a finite number/],
    ['{"a":[1,[-1e999]]}', /not a finite number/], ['{"a b":1}', /may set/],
    [JSON.stringify(Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`v${i}`, i]))), /at most 50/],
  ])('refuses %s, with no retry', (raw, msg) => {
    try { parseSetVars(raw); expect.unreachable(); } catch (err) {
      expect((err as Error).message).toMatch(msg);
      expect((err as { retryable: boolean }).retryable).toBe(false);
    }
  });
});

describe('op.log and check.always', () => {
  it('logs one line', async () => {
    const lines: string[] = [];
    await opLog.run({ task: lockedTask(), variables: {}, properties: { message: 'a\nb' }, answer: null, log: (l) => lines.push(l) });
    expect(lines).toEqual(['ap_x pi_1 step: a b']);
  });

  it('passes', async () => {
    expect(await checkAlways.run({ task: lockedTask(), variables: {}, properties: {}, answer: null, log: () => {} })).toEqual({ variables: { outcome: 'passed' } });
  });
});
