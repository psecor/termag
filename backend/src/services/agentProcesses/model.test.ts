import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { elementDiff, parseStartMessageName, startMessageName } from './model';

const TRIAGE = readFileSync(join(__dirname, 'testdata/triage.bpmn'), 'utf8');

describe('elementDiff', () => {
  it('ignores an unchanged definition', async () => {
    expect(await elementDiff(TRIAGE, TRIAGE)).toEqual({ added: [], removed: [], changed: [] });
  });

  it('sees a change to a non-termag operaton property on a task', async () => {
    const after = TRIAGE.replace('<operaton:property name="message" value="report received" />', '<operaton:property name="message" value="other" />');
    expect((await elementDiff(TRIAGE, after)).changed).toEqual(['log']);
  });

  it('sees an input/output mapping added to a task', async () => {
    const after = TRIAGE.replace('<operaton:property name="termag.outcomes" value="fix,skip" />\n      </operaton:properties>',
      '<operaton:property name="termag.outcomes" value="fix,skip" />\n      </operaton:properties><operaton:inputOutput><operaton:inputParameter name="x">1</operaton:inputParameter></operaton:inputOutput>');
    expect((await elementDiff(TRIAGE, after)).changed).toEqual(['triage_step']);
  });

  it('sees a message, its name, and process-level settings', async () => {
    const withMsg = TRIAGE.replace('<bpmn:process ', '<bpmn:message id="msg_report" name="report" />\n  <bpmn:process ');
    expect((await elementDiff(TRIAGE, withMsg)).added).toEqual(['msg_report']);
    expect((await elementDiff(withMsg, withMsg.replace('name="report"', 'name="report-v2"'))).changed).toEqual(['msg_report']);
    const ttl = TRIAGE.replace('isExecutable="true">', 'isExecutable="true" operaton:historyTimeToLive="P30D">');
    expect((await elementDiff(TRIAGE, ttl)).changed).toEqual(['(process)']);
    const doc = TRIAGE.replace('Triage each report', 'Triage every report');
    expect((await elementDiff(TRIAGE, doc)).changed).toEqual(['(process)']);
  });

  it('ignores layout', async () => {
    const laid = readFileSync(join(__dirname, 'checker/testdata/spike-definition.bpmn'), 'utf8');
    const moved = laid.replace(/(<dc:Bounds x=")(\d+)/, (_m, a, n) => `${a}${Number(n) + 50}`);
    expect(await elementDiff(laid, moved)).toEqual({ added: [], removed: [], changed: [] });
  });

  it('fingerprints owned children that carry an id: documentation, conditions, timers', async () => {
    const before = TRIAGE
      .replace('<bpmn:documentation>Triage', '<bpmn:documentation id="doc_1">Triage')
      .replace('<bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${outcome == \'fix\'}', '<bpmn:conditionExpression id="cond_fix" xsi:type="bpmn:tFormalExpression">${outcome == \'fix\'}');
    expect(before).toContain('cond_fix');
    expect((await elementDiff(before, before.replace('Triage each report', 'Triage every report'))).changed).toEqual(['(process)']);
    expect((await elementDiff(before, before.replace("${outcome == 'fix'}", "${outcome == 'skip'}"))).changed).toEqual(['f_fix']);
    const timer = (d: string) => before.replace('<bpmn:endEvent id="end_skipped" name="Skipped" />',
      `<bpmn:endEvent id="end_skipped" name="Skipped" />\n    <bpmn:intermediateCatchEvent id="wait"><bpmn:timerEventDefinition id="timer_1"><bpmn:timeDuration xsi:type="bpmn:tFormalExpression">${d}</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:intermediateCatchEvent>`);
    expect((await elementDiff(timer('PT1H'), timer('PT2H'))).changed).toEqual(['wait']);
  });

  it('still names references by id: a flow whose target changes', async () => {
    expect((await elementDiff(TRIAGE, TRIAGE.replace('sourceRef="gw_check" targetRef="end_done"', 'sourceRef="gw_check" targetRef="end_skipped"'))).changed).toEqual(['f4']);
  });

  it('sees the order of an exclusive gateway\'s outgoing flows, which decides the first branch to match', async () => {
    const unfixed = /\s*<bpmn:sequenceFlow id="f_unfixed"[^>]*\/>/.exec(TRIAGE)![0];
    const moved = TRIAGE.replace(unfixed, '').replace('<bpmn:sequenceFlow id="f4"', `${unfixed.trim()}\n    <bpmn:sequenceFlow id="f4"`);
    expect(moved).not.toBe(TRIAGE);
    expect((await elementDiff(TRIAGE, moved)).changed).toEqual(['gw_check']);
  });
});

describe('message start names', () => {
  it('are <process slug>/<record kind>', () => {
    expect(startMessageName('sec-patches', 'pr-opened')).toBe('sec-patches/pr-opened');
    expect(parseStartMessageName('sec-patches/pr-opened')).toEqual({ process: 'sec-patches', kind: 'pr-opened' });
    for (const n of ['pr-opened', '/pr-opened', 'sec-patches/', 'Sec/pr', 'a/b/c', 'ap_x/pr-opened']) expect(parseStartMessageName(n), n).toBeNull();
  });
});
