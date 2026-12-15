import { describe, expect, it } from 'vitest';
import { checkExpressionBody, checkExpressionsIn, isSingleExpression, outcomeTest } from './expressions';

describe('the expression whitelist', () => {
  it.each([
    "outcome == 'pr_opened'",
    'intake.lane == "attach"',
    "ciConclusion != 'green'",
    "(execution.getVariable('ciTries') == null ? 0 : ciTries) < 3",
    "(execution.getVariable('ciTries') == null ? 0 : ciTries) + 1",
    'questionDefault',
    'a && !b || not c and d or empty e',
    'x lt 3 and y ge 2.5',
    '-1',
  ])('allows %s', (body) => {
    expect(checkExpressionBody(body)).toEqual({ ok: true });
  });

  it.each([
    ['execution.getProcessEngineServices()', "'execution' is only allowed"],
    ["execution.getVariable('a').bytes", 'nothing may follow'],
    ['execution', "'execution' is only allowed"],
    ['task.execution', 'engine object'],
    ['x.class.classLoader', "'.class' is not allowed"],
    ["''.getClass()", "unexpected '.'"],
    ['s.trim()', 'calls are not allowed'],
    ['fn:upper(x)', "unexpected ':'"],
    ['a[0]', "character '[' is not allowed"],
    ['a = 1', "character '=' is not allowed"],
    ['x -> x', "unexpected '>'"],
    ["'unterminated", 'unterminated string'],
    ['', 'empty expression'],
    ['a b', "unexpected 'b'"],
    ['div', "'div' is not allowed here"],
  ])('rejects %s', (body, reason) => {
    const r = checkExpressionBody(body);
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.reason).toContain(reason);
  });

  it('finds every ${} and #{} in a string, and skips literal text', () => {
    expect(checkExpressionsIn('sha:${headSha}')).toMatchObject({ ok: true, found: 1, literal: true });
    expect(checkExpressionsIn('no expressions')).toMatchObject({ ok: true, found: 0 });
    expect(checkExpressionsIn("${a} and #{b == '}'}")).toMatchObject({ ok: true, found: 2 });
    expect(checkExpressionsIn('${a} then ${b()}')).toMatchObject({ ok: false });
    expect(checkExpressionsIn('${a')).toMatchObject({ ok: false, reason: 'unclosed ${' });
  });

  it('isSingleExpression', () => {
    expect(isSingleExpression('${batchStartsAt}')).toBe(true);
    expect(isSingleExpression(' ${x} ')).toBe(true);
    expect(isSingleExpression('P${n}D')).toBe(false);
    expect(isSingleExpression('${a}${b}')).toBe(false);
  });

  it('outcomeTest reads only the exact outcome shape', () => {
    expect(outcomeTest("${outcome == 'pr_opened'}")).toBe('pr_opened');
    expect(outcomeTest("${outcome=='x'}")).toBe('x');
    expect(outcomeTest('${outcome == "x"}')).toBeUndefined();
    expect(outcomeTest("${outcome != 'x'}")).toBeUndefined();
    expect(outcomeTest(undefined)).toBeUndefined();
  });
});
