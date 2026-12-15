// @vitest-environment jsdom
// Why an instance went the way it did (bpmnWhy.ts): what each step set, and for each gateway it passed, the flow it
// took, that flow's condition, and the values the condition read, all from the engine's history; and each pass as a
// sentence, the condition put into words or left raw when it can't be.
import { describe, expect, it } from 'vitest';
import { agentReasons, conditionNames, describeCondition, explainDecision, gatewayDecisions, segText, setBySteps, whyLines, type GatewayDecision, type WhyAttempt, type WhyFlow, type WhyStep, type WhyUpdate } from './bpmnWhy';

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" id="d" targetNamespace="t">
  <bpmn:process id="p" isExecutable="true">
    <bpmn:startEvent id="start" />
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="read" />
    <bpmn:serviceTask id="read" name="Read severity" />
    <bpmn:sequenceFlow id="f2" sourceRef="read" targetRef="gw_urgent" />
    <bpmn:exclusiveGateway id="gw_urgent" name="Urgent?" default="later" />
    <bpmn:sequenceFlow id="expedite" name="expedite" sourceRef="gw_urgent" targetRef="fix">
      <bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">\${recordValue == 'critical' || recordValue == 'high'}</bpmn:conditionExpression>
    </bpmn:sequenceFlow>
    <bpmn:sequenceFlow id="later" name="weekly batch" sourceRef="gw_urgent" targetRef="batch" />
    <bpmn:serviceTask id="fix" name="Fix it" />
    <bpmn:serviceTask id="batch" name="Batch it" />
    <bpmn:sequenceFlow id="f3" sourceRef="fix" targetRef="join" />
    <bpmn:sequenceFlow id="f4" sourceRef="batch" targetRef="join" />
    <bpmn:exclusiveGateway id="join" />
    <bpmn:sequenceFlow id="f5" sourceRef="join" targetRef="end" />
    <bpmn:endEvent id="end" />
  </bpmn:process>
</bpmn:definitions>`;

const t = (s: number) => `2026-12-09T10:00:${String(s).padStart(2, '0')}.000+0000`;
const step = (id: string, activityId: string, activityType: string, start: number, end: number | null): WhyStep => ({
  id, activityId, activityName: null, activityType, startedAt: t(start), endedAt: end === null ? null : t(end), canceled: false,
});
const update = (id: string, name: string, value: string, activityInstanceId: string, at: number): WhyUpdate => ({
  id, name, type: 'String', value, truncated: false, activityInstanceId, at: t(at),
});

function run(severity: string) {
  const fixed = severity === 'critical' || severity === 'high';
  const steps = [
    step('s_start', 'start', 'startEvent', 0, 0),
    step('s_read', 'read', 'serviceTask', 0, 5),
    step('s_gw', 'gw_urgent', 'exclusiveGateway', 5, 5),
    step('s_next', fixed ? 'fix' : 'batch', 'serviceTask', 5, 9),
    step('s_join', 'join', 'exclusiveGateway', 9, 9),
    step('s_end', 'end', 'noneEndEvent', 9, 9),
  ];
  const updates = [
    update('u0', 'recordValue', 'low', 'pi', 0),
    update('u1', 'recordValue', severity, 's_read', 5),
    update('u2', 'outcome', 'found', 's_read', 5),
    // Set after the gateway: not what it saw.
    update('u3', 'recordValue', 'none', 's_next', 9),
  ];
  return { steps, updates };
}

describe('setBySteps', () => {
  it('groups each value under the step that set it, and the start values under the instance', () => {
    const { steps, updates } = run('high');
    const by = setBySteps(updates, steps, 'pi');
    expect(by.get('s_read')?.map(u => [u.name, u.value])).toEqual([['recordValue', 'high'], ['outcome', 'found']]);
    expect(by.get('pi')?.map(u => u.name)).toEqual(['recordValue']);
  });

  it("puts a value the engine records on the instance's scope (an output mapping) under the step running then", () => {
    const { steps } = run('high');
    const by = setBySteps([update('u0', 'seed', 'x', 'pi', 0), update('u1', 'severity', 'high', 'pi', 4)], steps, 'pi');
    expect(by.get('s_read')?.map(u => u.name)).toEqual(['severity']);
    expect(by.get('pi')?.map(u => u.name)).toEqual(['seed']);
  });

  it('puts an output mapping, which the engine writes as the step ends, under the step that just ended', () => {
    // As Operaton records it: the step ends at .433, its output mapping is set at .434 with the gateway's entry.
    const at = (ms: number) => `2026-12-09T10:00:00.${ms}+0000`;
    const steps: WhyStep[] = [
      { id: 's_start', activityId: 'start', activityName: null, activityType: 'startEvent', startedAt: at(333), endedAt: at(333), canceled: false },
      { id: 's_ext', activityId: 'ext', activityName: null, activityType: 'serviceTask', startedAt: at(364), endedAt: at(433), canceled: false },
      { id: 's_gw', activityId: 'gw', activityName: null, activityType: 'exclusiveGateway', startedAt: at(434), endedAt: at(434), canceled: false },
      // The next step starts in the same millisecond the mapping is written: it didn't write it.
      { id: 's_next', activityId: 'fix', activityName: null, activityType: 'serviceTask', startedAt: at(434), endedAt: null, canceled: false },
    ];
    const by = setBySteps([{ id: 'u', name: 'severity', type: 'String', value: 'high', truncated: false, activityInstanceId: 'pi', at: at(434) }], steps, 'pi');
    expect(by.get('s_ext')?.map(u => u.name)).toEqual(['severity']);
    expect(by.has('pi')).toBe(false);
  });
});

describe('setBySteps: who wrote it', () => {
  it("never credits a timer, which the engine types boundaryTimer or intermediateTimer, with a task's value", () => {
    const steps = [
      step('s_start', 'start', 'startEvent', 0, 0),
      step('s_task', 'read', 'serviceTask', 1, 10),
      step('s_timer', 'read_deadline', 'boundaryTimer', 3, 6),
      step('s_wait', 'wait', 'intermediateTimer', 4, 6),
    ];
    const by = setBySteps([update('u1', 'severity', 'high', 'pi', 5)], steps, 'pi');
    expect(by.get('s_task')?.map(u => u.name)).toEqual(['severity']);
    expect(by.has('s_timer')).toBe(false);
    expect(by.has('s_wait')).toBe(false);
  });
});

describe('conditionNames', () => {
  it('reads the variables a condition uses, not its strings, operators or properties', () => {
    expect(conditionNames("${recordValue == 'critical' || recordValue == 'high'}")).toEqual(['recordValue']);
    expect(conditionNames('${outcome eq "found" and not empty repo && count gt 2}')).toEqual(['outcome', 'repo', 'count']);
    expect(conditionNames("${record.severity == 'high' && execution.getVariable('x') != null}")).toEqual(['record']);
    expect(conditionNames("${severity in ['critical', 'high']}")).toEqual(['severity']);
    expect(conditionNames('${true}')).toEqual([]);
  });
});

describe('gatewayDecisions', () => {
  it('says which flow a gateway took, its condition, and the value it saw then', () => {
    const { steps, updates } = run('high');
    const [d, ...rest] = gatewayDecisions(XML, steps, updates);
    // The join has one way out: nothing was decided there.
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ stepId: 's_gw', gatewayId: 'gw_urgent', gatewayName: 'Urgent?', sources: ['read'] });
    expect(d.taken).toEqual([{ id: 'expedite', name: 'expedite', condition: "${recordValue == 'critical' || recordValue == 'high'}", isDefault: false, documentation: null }]);
    expect(d.seen).toEqual([{ name: 'recordValue', value: 'high', truncated: false }]);
  });

  it('for the default flow, shows the values the conditions it passed over read', () => {
    const { steps, updates } = run('low');
    const [d] = gatewayDecisions(XML, steps, updates);
    expect(d.taken).toEqual([{ id: 'later', name: 'weekly batch', condition: null, isDefault: true, documentation: null }]);
    expect(d.passedOver.map(f => f.id)).toEqual(['expedite']);
    expect(d.seen).toEqual([{ name: 'recordValue', value: 'low', truncated: false }]);
  });

  it("says a value wasn't seen when no step set it before the gateway", () => {
    const { steps } = run('high');
    const [d] = gatewayDecisions(XML, steps, []);
    expect(d.seen).toEqual([{ name: 'recordValue', value: null, truncated: false }]);
  });

  it('lists a gateway once per pass, and none still open', () => {
    const { steps, updates } = run('high');
    const again = [...steps, step('s_gw2', 'gw_urgent', 'exclusiveGateway', 20, 20), step('s_batch2', 'batch', 'serviceTask', 20, null),
      { ...step('s_gw3', 'gw_urgent', 'exclusiveGateway', 30, null) }];
    const all = gatewayDecisions(XML, again, [...updates, update('u4', 'recordValue', 'low', 's_x', 19)]);
    expect(all.map(d => [d.stepId, d.taken.map(f => f.id), d.seen[0].value])).toEqual([['s_gw', ['expedite'], 'high'], ['s_gw2', ['later'], 'low']]);
  });

  it('gives each pass only its own way out when two passes are within the window of each other', () => {
    const steps = [
      step('s_gw1', 'gw_urgent', 'exclusiveGateway', 5, 5),
      step('s_fix', 'fix', 'serviceTask', 5, 6),
      step('s_gw2', 'gw_urgent', 'exclusiveGateway', 6, 6),
      step('s_batch', 'batch', 'serviceTask', 6, 7),
    ];
    const all = gatewayDecisions(XML, steps, [update('u1', 'recordValue', 'high', 's_x', 4), update('u2', 'recordValue', 'low', 's_y', 6)]);
    expect(all.map(d => [d.stepId, d.taken.map(f => f.id)])).toEqual([['s_gw1', ['expedite']], ['s_gw2', ['later']]]);
  });

  it("gives an inclusive pass only the entries nearest it, so a later pass keeps its own", () => {
    const INCLUSIVE = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="t">
  <bpmn:process id="p" isExecutable="true">
    <bpmn:inclusiveGateway id="gw_inc" name="Notify?" />
    <bpmn:sequenceFlow id="to_a" sourceRef="gw_inc" targetRef="a"><bpmn:conditionExpression>\${email}</bpmn:conditionExpression></bpmn:sequenceFlow>
    <bpmn:sequenceFlow id="to_b" sourceRef="gw_inc" targetRef="b"><bpmn:conditionExpression>\${slack}</bpmn:conditionExpression></bpmn:sequenceFlow>
    <bpmn:serviceTask id="a" /><bpmn:serviceTask id="b" />
  </bpmn:process>
</bpmn:definitions>`;
    const steps = [
      step('s_p1', 'gw_inc', 'inclusiveGateway', 5, 5),
      step('s_b', 'b', 'serviceTask', 5, 6),
      step('s_p2', 'gw_inc', 'inclusiveGateway', 6, 6),
      // Within the first pass's window, but the second pass is nearer: it is the second's.
      step('s_a', 'a', 'serviceTask', 6, 7),
    ];
    const all = gatewayDecisions(INCLUSIVE, steps, []);
    expect(all.map(d => [d.stepId, d.taken.map(f => f.id)])).toEqual([['s_p1', ['to_b']], ['s_p2', ['to_a']]]);
  });

  it('is empty for XML that does not parse', () => {
    const { steps, updates } = run('high');
    expect(gatewayDecisions('<nope', steps, updates)).toEqual([]);
  });
});

describe('describeCondition: a condition in words', () => {
  const words = (c: string) => { const s = describeCondition(c); return s && segText(s); };
  it('puts the common shapes into words', () => {
    expect(words("${severity == 'critical' || severity == 'high'}")).toBe('severity is critical or high');
    expect(words("${severity == 'critical'}")).toBe('severity is critical');
    expect(words("${severity != 'low'}")).toBe('severity is not low');
    expect(words("${a == 'x' || a == 'y' || a == 'z'}")).toBe('a is x, y or z');
    expect(words("${outcome eq 'found' and count gt 2}")).toBe('outcome is found and count is more than 2');
    expect(words('${count >= 3 && count < 10}')).toBe('count is at least 3 and count is less than 10');
    expect(words('${count le 1}')).toBe('count is at most 1');
    expect(words("${3 < count}")).toBe('count is more than 3');
    expect(words("${severity in ['critical', 'high']}")).toBe('severity is critical or high');
    expect(words("${['critical', 'high', 'medium'].contains(severity)}")).toBe('severity is critical, high or medium');
    expect(words('${approved}')).toBe('approved is true');
    expect(words('${!approved}')).toBe('approved is false');
    expect(words('${not empty repo}')).toBe('repo is set');
    expect(words('${empty repo}')).toBe('repo is empty');
    expect(words('${repo != null}')).toBe('repo is set');
    expect(words('${repo == null}')).toBe('repo is not set');
    expect(words("${(a == 1 || b == 2) && c}")).toBe('(a is 1 or b is 2) and c is true');
  });

  it('marks the values it names, so the page can set them apart', () => {
    expect(describeCondition("${severity == 'critical' || severity == 'high'}")).toEqual([
      { kind: 'text', text: 'severity is ' }, { kind: 'value', text: 'critical' }, { kind: 'text', text: ' or ' }, { kind: 'value', text: 'high' },
    ]);
  });

  it("is null for what it can't put into words", () => {
    expect(describeCondition("${record.severity == 'high'}")).toBeNull();
    expect(describeCondition("${execution.getVariable('x') == 1}")).toBeNull();
    expect(describeCondition('${a + b > 2}')).toBeNull();
    expect(describeCondition('${a ? b : c}')).toBeNull();
    expect(describeCondition('${a} and ${b}')).toBeNull();
    expect(describeCondition('severity is high')).toBeNull();
    expect(describeCondition("${a == 'unterminated}")).toBeNull();
  });
});

describe('explainDecision: one sentence per gateway pass', () => {
  const flow = (id: string, name: string | null, condition: string | null, extra: Partial<WhyFlow> = {}): WhyFlow =>
    ({ id, name, condition, isDefault: false, documentation: null, ...extra });
  const decision = (d: Partial<GatewayDecision>): GatewayDecision =>
    ({ stepId: 's', gatewayId: 'gw_urgent', gatewayName: 'Urgent?', sources: ['read'], taken: [], passedOver: [], seen: [], ...d });
  const EXPEDITE = flow('expedite', 'expedite', "${severity == 'critical' || severity == 'high'}");

  it('names the gateway, the way taken, the value it read and the rule in words', () => {
    const e = explainDecision(decision({ taken: [EXPEDITE], passedOver: [flow('later', 'weekly batch', null, { isDefault: true })], seen: [{ name: 'severity', value: 'high', truncated: false }] }));
    expect(segText(e.segments)).toBe('Urgent? → expedite, because severity is high (this way is taken when severity is critical or high)');
    expect(e.segments.filter(s => s.kind !== 'text')).toEqual([
      { kind: 'gateway', text: 'Urgent?' }, { kind: 'flow', text: 'expedite' }, { kind: 'value', text: 'high' }, { kind: 'value', text: 'critical' }, { kind: 'value', text: 'high' },
    ]);
    expect(e.raw).toEqual([]);
  });

  it("uses the flow's documentation for the rule when it has one", () => {
    const e = explainDecision(decision({ taken: [{ ...EXPEDITE, documentation: 'Critical or high counts as urgent.' }], seen: [{ name: 'severity', value: 'high', truncated: false }] }));
    expect(segText(e.segments)).toBe('Urgent? → expedite, because severity is high (Critical or high counts as urgent)');
  });

  it('for the default flow, says none of the other ways matched and names the values they read', () => {
    const e = explainDecision(decision({
      taken: [flow('later', 'weekly batch', null, { isDefault: true })],
      passedOver: [flow('expedite', 'expedite', "${severity == 'critical'}")],
      seen: [{ name: 'severity', value: 'high', truncated: false }],
    }));
    expect(segText(e.segments)).toBe('Urgent? → weekly batch, because none of the other ways matched: severity is high (expedite is taken only when severity is critical)');
  });

  it("falls back to the raw condition, apart from the sentence, for one it can't put into words", () => {
    const odd = flow('go', 'go', "${score.compareTo(limit) > 0}");
    const e = explainDecision(decision({ gatewayName: null, gatewayId: 'gw_score', taken: [odd], seen: [{ name: 'score', value: '7', truncated: false }, { name: 'limit', value: null, truncated: false }] }));
    expect(segText(e.segments)).toBe('gw_score → go, because score is 7 and limit was not set');
    expect(e.raw).toEqual(["${score.compareTo(limit) > 0}"]);
    expect(segText(e.segments)).not.toContain('${');
  });

  it('says so when no way out was taken, and cuts a long value', () => {
    expect(segText(explainDecision(decision({})).segments)).toBe('Urgent?: no way out was taken');
    const long = 'x'.repeat(200);
    const e = explainDecision(decision({ taken: [EXPEDITE], seen: [{ name: 'severity', value: long, truncated: false }] }));
    expect(e.segments.find(s => s.kind === 'value')!.text).toBe(`${'x'.repeat(80)}…`);
  });

  it('names each way an inclusive gateway took', () => {
    const e = explainDecision(decision({ gatewayName: 'Notify?', taken: [flow('to_a', 'email', '${email}'), flow('to_b', 'slack', '${slack}')], seen: [{ name: 'email', value: 'true', truncated: false }, { name: 'slack', value: 'true', truncated: false }] }));
    expect(segText(e.segments)).toBe('Notify? → email and slack, because email is true and slack is true (email is taken when email is true; slack is taken when slack is true)');
  });
});

describe('gatewayDecisions: a flow\'s documentation', () => {
  it("reads each way out's <documentation>", () => {
    const xml = XML.replace('<bpmn:sequenceFlow id="expedite" name="expedite" sourceRef="gw_urgent" targetRef="fix">',
      '<bpmn:sequenceFlow id="expedite" name="expedite" sourceRef="gw_urgent" targetRef="fix"><bpmn:documentation> Critical or high counts as urgent. </bpmn:documentation>');
    const { steps, updates } = run('high');
    expect(gatewayDecisions(xml, steps, updates)[0].taken[0].documentation).toBe('Critical or high counts as urgent.');
  });
});

describe('agentReasons and whyLines', () => {
  const t = (s: number) => new Date(Date.parse('2026-12-09T10:00:00Z') + s * 1000).toISOString();
  const entry = (id: string, activityId: string, start: number, end: number | null, activityType = 'serviceTask'): WhyStep =>
    ({ id, activityId, activityName: null, activityType, startedAt: t(start), endedAt: end === null ? null : t(end), canceled: false });
  const att = (id: string, activityId: string, start: number, over: Partial<WhyAttempt> = {}): WhyAttempt =>
    ({ id, activityId, role: 'reviewer', state: 'completed', outcome: 'approve', why: `said ${id}`, startedAt: t(start), finishedAt: t(start + 1), session: null, ...over });

  it("puts each attempt's reason on the entry of its step it ran in, through a loop, the retry that ended it winning", () => {
    const steps = [entry('e1', 'review', 0, 10), entry('e2', 'review', 20, 30)];
    const reasons = agentReasons(steps, [
      att('a1', 'review', 1), att('a2', 'review', 21, { state: 'failed', why: null }), att('a3', 'review', 25),
      att('x', 'other', 1), att('y', 'review', 50), att('z', 'review', 2, { why: null }),
    ]);
    expect([...reasons.entries()].map(([k, r]) => [k, r.attempt.id])).toEqual([['e1', 'a1'], ['e2', 'a3']]);
  });

  it('gives a gateway pass the reason of the step that ended just before it, and lists any other reason on its own', () => {
    const steps = [entry('r1', 'review', 0, 5), entry('g1', 'gw', 5, 5, 'exclusiveGateway'), entry('l1', 'log', 6, 8)];
    const d = { stepId: 'g1', gatewayId: 'gw', gatewayName: 'Ok?', sources: ['review'], taken: [], passedOver: [], seen: [] };
    const lines = whyLines([d], steps, [att('a1', 'review', 1), att('a2', 'log', 6, { outcome: 'ok' })]);
    expect(lines.map(l => [l.kind, l.reason?.attempt.id])).toEqual([['decision', 'a1'], ['reason', 'a2']]);
    expect(whyLines([d], steps, [])).toEqual([expect.objectContaining({ kind: 'decision', reason: null })]);
  });
  it("puts a reason on the entry it ran in when a loop re-enters its step within the window, not on the later entry", () => {
    // Review entered at 0 and ended at 1.5; its attempt began at 0.4; the loop came back to Review at 2.1.
    const steps = [entry('e1', 'review', 0, 1.5), entry('e2', 'review', 2.1, 4)];
    const reasons = agentReasons(steps, [att('a1', 'review', 0.4), att('a2', 'review', 2.3)]);
    expect([...reasons.entries()].map(([k, r]) => [k, r.attempt.id])).toEqual([['e1', 'a1'], ['e2', 'a2']]);
  });

  it("keeps a loop's attempts on their own entries when termag's clock reads a little behind the engine's", () => {
    // Review entered at 0 (ended 2.0), and again at 2.1; the second attempt really began at 2.3 but reads as 1.2.
    const steps = [entry('e1', 'review', 0, 2), entry('e2', 'review', 2.1, 4)];
    const reasons = agentReasons(steps, [att('a1', 'review', 0.2), att('a2', 'review', 1.2)]);
    expect([...reasons.entries()].map(([k, r]) => [k, r.attempt.id])).toEqual([['e1', 'a1'], ['e2', 'a2']]);
  });

  it("gives a reason only to the gateway its step feeds, not to a gateway right after that one", () => {
    const steps = [
      entry('r1', 'review', 0, 5), entry('g1', 'gw_outcome', 5, 5, 'exclusiveGateway'), entry('g2', 'gw_severity', 5.5, 5.5, 'exclusiveGateway'),
    ];
    const d1 = { stepId: 'g1', gatewayId: 'gw_outcome', gatewayName: 'Approved?', sources: ['review'], taken: [], passedOver: [], seen: [] };
    const d2 = { stepId: 'g2', gatewayId: 'gw_severity', gatewayName: 'Urgent?', sources: ['gw_outcome'], taken: [], passedOver: [], seen: [] };
    const lines = whyLines([d1, d2], steps, [att('a1', 'review', 1)]);
    expect(lines.map(l => [l.kind, l.kind === 'decision' ? l.decision.gatewayId : null, l.reason?.attempt.id ?? null])).toEqual([
      ['decision', 'gw_outcome', 'a1'], ['decision', 'gw_severity', null],
    ]);
  });
});
