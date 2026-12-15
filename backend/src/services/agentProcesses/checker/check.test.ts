import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkBpmn, formatViolations, type CheckResult } from './check';

const fixture = (name: string) => readFileSync(join(__dirname, 'testdata', name), 'utf8');

// The spike's topics, with its step.* renamed to the plan's op.* (testdata/README.md).
const SPIKE_TOPICS = ['agent.upgrader', 'agent.lead', 'op.attach-alert', 'op.escalate', 'op.open-followup', 'op.merge', 'check.alert-fixed'];
const DEPLOY_TOPICS = ['agent.builder', 'op.merge'];
const SESSION_TOPICS = ['agent.builder', 'agent.tester', 'agent.linter', 'agent.fixer', 'agent.writer', 'agent.reviewer', 'agent.chaser', 'agent.reporter'];

/** A user task's answers, as the checker wants them (R-5). */
const ANSWERS = '<operaton:formData><operaton:formField id="answer" type="enum"><operaton:value id="retry" name="retry" /><operaton:value id="abandon" name="abandon" /></operaton:formField></operaton:formData>';
const rulesOf = (r: CheckResult) => r.violations.map((v) => `${v.elementId} ${v.rule}`).sort();

async function check(xml: string, topics: string[] = SPIKE_TOPICS) {
  return checkBpmn(xml, { knownTopics: topics });
}

describe('the spike definition', () => {
  it.each(['spike-definition.bpmn', 'spike-definition.nodi.bpmn'])('%s passes', async (name) => {
    const r = await check(fixture(name));
    expect(r.violations).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.processId).toBe('security_patch');
    expect(r.stats).toMatchObject({ questions: 4, waits: 4, agentSteps: 2, doneStates: 1 });
  });

  it('knows whether a diagram is there', async () => {
    expect((await check(fixture('spike-definition.bpmn'))).stats.hasDiagram).toBe(true);
    expect((await check(fixture('spike-definition.nodi.bpmn'))).stats.hasDiagram).toBe(false);
  });

  it('passes with upgrader and lead sharing a session key: they only run one after the other', async () => {
    const xml = fixture('spike-definition.nodi.bpmn')
      .replace('<operaton:property name="termag.role" value="upgrader@4" />', '<operaton:property name="termag.role" value="upgrader@4" /><operaton:property name="termag.sessionKey" value="dev" />')
      .replace('<operaton:property name="termag.role" value="lead" />', '<operaton:property name="termag.role" value="lead" /><operaton:property name="termag.sessionKey" value="dev" />');
    expect(xml.match(/termag\.sessionKey/g)).toHaveLength(2);
    expect((await check(xml)).violations).toEqual([]);
  });

  it("refuses the spike's unprefixed property names", async () => {
    const xml = fixture('spike-definition.nodi.bpmn').replace('name="termag.outcomes" value="pr_opened', 'name="outcomes" value="pr_opened');
    const r = await check(xml);
    expect(rulesOf(r)).toEqual(['gw_upgrader outcomes', 'upgrader outcomes', 'upgrader termag-property']);
    expect(r.violations.find((v) => v.rule === 'termag-property')!.message).toBe('property "outcomes" must be named "termag.outcomes"');
  });
});

describe("the spike's mutants each fail with their rule", () => {
  // The spike's report.md, "check.mjs on the mutants".
  it.each([
    ['mutant-agent-routes-to-done.bpmn', ['end_done R-9', 'gw_upgrader outcomes']],
    ['mutant-no-question-deadline.bpmn', ['ask_review_overdue R-5']],
    ['mutant-wait-forever.bpmn', ['wait_ci wait-deadline']],
  ])('%s', async (name, want) => {
    const r = await check(fixture(name));
    expect(r.ok).toBe(false);
    expect(rulesOf(r)).toEqual(want);
  });

  it('names the undeclared outcome and the step that is not an outside check', async () => {
    const r = await check(fixture('mutant-agent-routes-to-done.bpmn'));
    expect(formatViolations(r, 'm')).toContain('flows [cannot_fix,done,needs_decision,pr_opened] != declared outcomes [cannot_fix,needs_decision,pr_opened]');
    expect(formatViolations(r, 'm')).toContain('done is reachable from upgrader, which is not an outside check');
  });
});

describe('session keys', () => {
  it.each([
    'session-pass-sequential.bpmn',
    'session-pass-after-join.bpmn',
    'session-pass-join-with-deadline.bpmn',
    'session-pass-exclusive.bpmn',
    'session-pass-event-based.bpmn',
    'session-pass-parallel-no-key.bpmn',
  ])('%s passes', async (name) => {
    const r = await check(fixture(name), SESSION_TOPICS);
    expect(r.violations).toEqual([]);
  });

  it.each([
    ['session-fail-parallel.bpmn', ['build session-key'], 'build and docs share it (on different branches of parallel gateway fork before they meet at join'],
    ['session-fail-inclusive.bpmn', ['build session-key'], 'on different branches of inclusive gateway fork'],
    ['session-fail-boundary.bpmn', ['build session-key', 'status session-key'], 'status can run alongside itself'],
    ['session-fail-unjoined.bpmn', ['build session-key', 'test session-key'], 'no matching join the checker can prove'],
    ['session-fail-implicit-split.bpmn', ['build session-key'], 'implicit split start'],
    ['session-fail-join-bypass.bpmn', ['hotfix session-key', 'review session-key'], 'hotfix and review share it (after inclusive gateway fork, which has no matching join the checker can prove'],
  ])('%s fails', async (name, want, text) => {
    const r = await check(fixture(name), SESSION_TOPICS);
    expect(rulesOf(r)).toEqual(want);
    expect(r.violations.map((v) => v.message).join('\n')).toContain(text);
    for (const v of r.violations) expect(v.message).toContain('session key "dev"');
  });

  it('a retry loop from after a join back to its fork, or to before it, keeps the join proved', async () => {
    const retry = (to: string) => fixture('session-pass-after-join.bpmn').replace('<bpmn:sequenceFlow id="f9" sourceRef="test" targetRef="end" />',
      `<bpmn:sequenceFlow id="f9" sourceRef="test" targetRef="again" />
    <bpmn:exclusiveGateway id="again" default="f_done" />
    <bpmn:sequenceFlow id="f_done" sourceRef="again" targetRef="end" />
    <bpmn:sequenceFlow id="f_retry" sourceRef="again" targetRef="${to}"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">\${retry}</bpmn:conditionExpression></bpmn:sequenceFlow>`);
    expect(retry('fork')).toContain('id="f_retry"');
    expect((await check(retry('fork'), SESSION_TOPICS)).violations).toEqual([]);
    const beforeFork = retry('prep').replace('<bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="fork" />',
      '<bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="prep" /><bpmn:exclusiveGateway id="prep" /><bpmn:sequenceFlow id="f_prep" sourceRef="prep" targetRef="fork" />');
    expect((await check(beforeFork, SESSION_TOPICS)).violations).toEqual([]);
  });

  it('only compares steps with the same key', async () => {
    const xml = fixture('session-fail-parallel.bpmn').replace(/(id="docs"[\s\S]*?)name="termag.sessionKey" value="dev"/, '$1name="termag.sessionKey" value="docs"');
    expect(xml).toContain('value="docs"');
    expect((await check(xml, SESSION_TOPICS)).violations).toEqual([]);
  });

  it('flags an agent step that a non-interrupting message boundary can run twice', async () => {
    const xml = fixture('session-fail-boundary.bpmn')
      .replace('<bpmn:timerEventDefinition><bpmn:timeCycle>R/PT1H</bpmn:timeCycle></bpmn:timerEventDefinition>', '<bpmn:messageEventDefinition messageRef="m" />')
      .replace('<bpmn:process', '<bpmn:message id="m" name="poke" />\n  <bpmn:process')
      .replace(/(id="build"[\s\S]*?)name="termag.sessionKey" value="dev"/, '$1name="termag.sessionKey" value="build"');
    const r = await check(xml, SESSION_TOPICS);
    expect(rulesOf(r)).toEqual(['status session-key']);
    expect(r.violations[0].message).toContain('status can run alongside itself');
  });

  it('a non-interrupting boundary event with two outgoing flows is also a split', async () => {
    // A one-shot timer whose two flows start two "dev" steps at once.
    const xml = fixture('session-fail-boundary.bpmn')
      .replace('<bpmn:timeCycle>R/PT1H</bpmn:timeCycle>', '<bpmn:timeDuration>PT1H</bpmn:timeDuration>')
      .replace(/(id="build"[\s\S]*?)name="termag.sessionKey" value="dev"/, '$1name="termag.sessionKey" value="build"')
      .replace('<bpmn:endEvent id="end" />', `<bpmn:endEvent id="end" />
    <bpmn:sequenceFlow id="f_also" sourceRef="every_hour" targetRef="notify" />
    <bpmn:serviceTask id="notify" operaton:type="external" operaton:topic="agent.reporter"><bpmn:extensionElements><operaton:properties>
      <operaton:property name="termag.outcomes" value="done" /><operaton:property name="termag.sessionKey" value="dev" />
    </operaton:properties></bpmn:extensionElements></bpmn:serviceTask>
    <bpmn:sequenceFlow id="f_n1" sourceRef="notify" targetRef="end_status" />`);
    const r = await check(xml, SESSION_TOPICS);
    expect(rulesOf(r)).toEqual(['notify session-key']);
    expect(r.violations[0].message).toContain('notify and status share it (after implicit split every_hour');
  });

  it('a one-shot non-interrupting timer only makes host and path parallel', async () => {
    const xml = fixture('session-fail-boundary.bpmn').replace('<bpmn:timeCycle>R/PT1H</bpmn:timeCycle>', '<bpmn:timeDuration>PT1H</bpmn:timeDuration>');
    expect(rulesOf(await check(xml, SESSION_TOPICS))).toEqual(['build session-key']);
  });
});

describe('what Operaton refuses at deploy', () => {
  // Each fixture's header has the engine's response to it (testdata/README.md).
  it.each([
    ['deploy-fail-single-outcome-gateway.bpmn', ['build outcomes', 'gw_build deploy'], 'gw_build has one outgoing flow (f3), which Operaton refuses to give a condition'],
    ['deploy-fail-gateway-no-outgoing.bpmn', ['gw deploy'], 'an exclusive gateway needs an outgoing flow'],
    ['deploy-fail-default-with-condition.bpmn', ['f_yes deploy'], 'f_yes is the default flow of gw, so it has no condition'],
    ['deploy-fail-none-and-timer-start.bpmn', ['weekly deploy'], 'a process has at most one none or timer start event (also start)'],
    ['deploy-fail-start-message-twice.bpmn', ['start_b deploy'], 'message "ci/retry-requested" is already caught by start_a'],
    // An expression is no <process>/<record kind> either, so the start-message rule refuses it too.
    ['deploy-fail-start-message-expression.bpmn', ['start deploy', 'start start-message'], 'a message start event\'s message name can\'t contain an expression ("ci/retry-${repo}")'],
    ['deploy-fail-message-without-ref.bpmn', ['got deploy'], 'a message event needs a messageRef'],
    ['deploy-fail-message-without-name.bpmn', ['wait deploy'], 'message msg has no name'],
    ['deploy-fail-event-gateway-to-task.bpmn', ['race deploy'], 'an event-based gateway leads only to intermediate catch events (f2 goes to <bpmn:ServiceTask> merge)'],
    ['deploy-fail-event-gateway-catch-reentered.bpmn', ['got deploy'], 'got follows event-based gateway race, so race is its only incoming flow'],
    ['deploy-fail-message-twice-in-race.bpmn', ['got_b deploy'], 'message "retry_requested" is already caught by got_a'],
    ['deploy-fail-message-twice-on-task.bpmn', ['poke_b deploy'], 'message "retry_requested" is already caught by poke_a'],
    ['deploy-fail-message-twice-on-wait.bpmn', ['poke deploy'], 'message "retry_requested" is already caught by wait'],
    ['deploy-fail-mappings.bpmn', ['deadline deploy', 'end deploy', 'gw deploy', 'join deploy', 'split deploy', 'start deploy'], 'Operaton refuses input/output mappings on a <bpmn:BoundaryEvent>: put them on the next task or a throw event'],
  ])('%s', async (name, want, text) => {
    const r = await check(fixture(name), DEPLOY_TOPICS);
    expect(rulesOf(r)).toEqual(want);
    expect(r.violations.map((v) => v.message).join('\n')).toContain(text);
  });

  it('deploy-pass.bpmn passes: every shape around those that Operaton deploys', async () => {
    expect((await check(fixture('deploy-pass.bpmn'), DEPLOY_TOPICS)).violations).toEqual([]);
  });

  it('a step with one outcome flows straight on, on one unconditional flow', async () => {
    const xml = fixture('deploy-fail-single-outcome-gateway.bpmn');
    const r = await check(xml, DEPLOY_TOPICS);
    expect(r.violations.find((v) => v.rule === 'outcomes')!.message).toBe(
      'an agent step with one outcome flows straight on: one unconditional flow, not an outcome gateway');
    const conditioned = xml.replace('<bpmn:exclusiveGateway id="gw_build" name="outcome?" />', '')
      .replace('<bpmn:sequenceFlow id="f2" sourceRef="build" targetRef="gw_build" />', '')
      .replace('sourceRef="gw_build"', 'sourceRef="build"');
    expect(rulesOf(await check(conditioned, DEPLOY_TOPICS))).toEqual(['build outcomes']);
    const straight = conditioned.replace(/<bpmn:sequenceFlow id="f3" sourceRef="build" targetRef="end">[\s\S]*?<\/bpmn:sequenceFlow>/, '<bpmn:sequenceFlow id="f3" sourceRef="build" targetRef="end" />');
    expect(straight).toContain('<bpmn:sequenceFlow id="f3" sourceRef="build" targetRef="end" />');
    expect((await check(straight, DEPLOY_TOPICS)).violations).toEqual([]);
  });

  it('two none starts and two timer starts are refused the same way; a message start beside a none start is not', async () => {
    const xml = fixture('deploy-fail-none-and-timer-start.bpmn');
    expect(rulesOf(await check(xml.replace(/<bpmn:startEvent id="start" \/>/, '<bpmn:startEvent id="start"><bpmn:timerEventDefinition><bpmn:timeDate>2027-01-04T09:00:00Z</bpmn:timeDate></bpmn:timerEventDefinition></bpmn:startEvent>'), DEPLOY_TOPICS))).toEqual(['weekly deploy']);
    expect(rulesOf(await check(xml.replace(/<bpmn:timerEventDefinition>.*?<\/bpmn:timerEventDefinition>/, ''), DEPLOY_TOPICS))).toEqual(['weekly deploy']);
    const message = xml.replace(/<bpmn:timerEventDefinition>.*?<\/bpmn:timerEventDefinition>/, '<bpmn:messageEventDefinition messageRef="m" />')
      .replace('<bpmn:process', '<bpmn:message id="m" name="weekly/kick" />\n  <bpmn:process');
    expect((await check(message, DEPLOY_TOPICS)).violations).toEqual([]);
  });

  it('a step with one outcome may flow into a gateway that branches on something else', async () => {
    const xml = fixture('deploy-fail-single-outcome-gateway.bpmn').replace(
      /<bpmn:sequenceFlow id="f3" sourceRef="gw_build" targetRef="end">[\s\S]*?<\/bpmn:sequenceFlow>/,
      `<bpmn:sequenceFlow id="f3" sourceRef="gw_build" targetRef="end"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">\${tries &gt; 3}</bpmn:conditionExpression></bpmn:sequenceFlow>
    <bpmn:sequenceFlow id="f4" sourceRef="gw_build" targetRef="end" />`).replace('<bpmn:exclusiveGateway id="gw_build" name="outcome?" />', '<bpmn:exclusiveGateway id="gw_build" default="f4" />');
    expect(xml).toContain('default="f4"');
    expect((await check(xml, DEPLOY_TOPICS)).violations).toEqual([]);
    const inclusive = xml.replace('<bpmn:exclusiveGateway id="gw_build" default="f4" />', '<bpmn:inclusiveGateway id="gw_build" default="f4" />');
    expect((await check(inclusive, DEPLOY_TOPICS)).violations).toEqual([]);
  });

  it('a gateway other than an exclusive one may have one conditioned flow', async () => {
    const xml = fixture('deploy-fail-single-outcome-gateway.bpmn')
      .replace('<bpmn:exclusiveGateway id="gw_build" name="outcome?" />', '<bpmn:inclusiveGateway id="gw_build" name="outcome?" />');
    expect(rulesOf(await check(xml, DEPLOY_TOPICS))).toEqual(['build outcomes']);
  });
});

describe('review findings', () => {
  const agentToGateway = (flowAttrs = '') => fixture('deploy-pass.bpmn')
    .replace('<bpmn:sequenceFlow id="f3" sourceRef="review" targetRef="gw_review" />',
      `<bpmn:sequenceFlow id="f3" sourceRef="review" targetRef="gw_review"${flowAttrs ? `>${flowAttrs}</bpmn:sequenceFlow>` : ' />'}`);

  it('a condition must be one expression, not literal text', async () => {
    const xml = fixture('deploy-pass.bpmn').replace("${outcome == 'changes'}", 'changes');
    const r = await check(xml, DEPLOY_TOPICS);
    expect(rulesOf(r)).toContain('f5 expression');
    expect(r.violations.find((v) => v.elementId === 'f5' && v.rule === 'expression')!.message).toContain('a condition is one ${...} expression');
  });

  it('the flow from a multi-outcome agent step into its gateway has no condition', async () => {
    const xml = agentToGateway('<bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${ready}</bpmn:conditionExpression>');
    expect(xml).toContain('${ready}');
    expect(rulesOf(await check(xml, DEPLOY_TOPICS))).toEqual(['review outcomes']);
  });

  it('a sequence flow connects flow nodes, not other flows', async () => {
    const xml = fixture('deploy-pass.bpmn').replace('<bpmn:sequenceFlow id="f2" sourceRef="build" targetRef="review" />',
      '<bpmn:sequenceFlow id="f2" sourceRef="build" targetRef="review" /><bpmn:sequenceFlow id="f_bad" sourceRef="f2" targetRef="review" />');
    expect(rulesOf(await check(xml, DEPLOY_TOPICS))).toContain('f_bad xml');
  });

  it("a tier-3 deadline has one unconditional flow to the element that sets the default answer", async () => {
    const xml = fixture('spike-definition.nodi.bpmn').replace(
      '<bpmn:sequenceFlow id="f_decision_to" sourceRef="t_decision" targetRef="default_decision" />',
      '<bpmn:sequenceFlow id="f_decision_to" sourceRef="t_decision" targetRef="default_decision"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${late}</bpmn:conditionExpression></bpmn:sequenceFlow>');
    expect(xml).toContain('${late}');
    expect(rulesOf(await check(xml))).toEqual(['ask_decision R-5']);
  });

  it("every interrupting deadline on a tier-3 question sets the default answer, not only the first", async () => {
    const spike = fixture('spike-definition.nodi.bpmn');
    const second = (target: string) => spike.replace('<bpmn:sequenceFlow id="f_decision_to" sourceRef="t_decision" targetRef="default_decision" />',
      `<bpmn:sequenceFlow id="f_decision_to" sourceRef="t_decision" targetRef="default_decision" />
    <bpmn:boundaryEvent id="t_decision_early" name="1h" attachedToRef="ask_decision" cancelActivity="true"><bpmn:timerEventDefinition><bpmn:timeDuration>PT1H</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:boundaryEvent>
    <bpmn:sequenceFlow id="f_decision_early" sourceRef="t_decision_early" targetRef="${target}" />`);
    const skips = second('end_quiet').replace('</bpmn:process>', '<bpmn:endEvent id="end_quiet" /></bpmn:process>');
    expect(skips).toContain('t_decision_early');
    const r = await check(skips);
    expect(rulesOf(r)).toEqual(['ask_decision R-5']);
    expect(r.violations[0].message).toContain('t_decision_early');
    // A second deadline that also takes the default path passes.
    expect((await check(second('default_decision'))).violations).toEqual([]);
  });

  it('done is reached from an outside check only on a conditioned flow, not its default or an unconditional one', async () => {
    const spike = fixture('spike-definition.nodi.bpmn');
    const direct = spike.replace('<bpmn:sequenceFlow id="f_check" sourceRef="check_fixed" targetRef="gw_fixed" />',
      '<bpmn:sequenceFlow id="f_check" sourceRef="check_fixed" targetRef="gw_fixed" /><bpmn:sequenceFlow id="f_check_done" sourceRef="check_fixed" targetRef="end_done" />');
    expect(rulesOf(await check(direct))).toContain('end_done R-9');
    const byDefault = spike.replace('<bpmn:exclusiveGateway id="gw_fixed" name="fixed?" />', '<bpmn:exclusiveGateway id="gw_fixed" name="fixed?" default="f_fixed" />')
      .replace(/(<bpmn:sequenceFlow id="f_fixed"[^>]*>)\s*<bpmn:conditionExpression[^<]*<\/bpmn:conditionExpression>/, '$1');
    expect(byDefault).toContain('default="f_fixed"');
    expect(rulesOf(await check(byDefault))).toEqual(['end_done R-9']);
  });

  it("an inclusive gateway's default flow runs only when no other does, so it is not a branch of the fork", async () => {
    const xml = fixture('session-fail-inclusive.bpmn').replace('<bpmn:inclusiveGateway id="fork" />', '<bpmn:inclusiveGateway id="fork" default="f3" />')
      .replace(/(<bpmn:sequenceFlow id="f3"[^>]*>)\s*<bpmn:conditionExpression[^<]*<\/bpmn:conditionExpression>/, '$1');
    expect(xml).toContain('default="f3"');
    expect((await check(xml, SESSION_TOPICS)).violations).toEqual([]);
  });
});

describe('termag rules', () => {
  const proc = (body: string, extraNs = '') => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:operaton="http://operaton.org/schema/1.0/bpmn"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ${extraNs} id="d">
  <bpmn:process id="p" isExecutable="true">
    <bpmn:startEvent id="start" /><bpmn:sequenceFlow id="f0" sourceRef="start" targetRef="step" />
    ${body}
    <bpmn:endEvent id="end" />
  </bpmn:process>
</bpmn:definitions>`;
  const op = (attrs = '', inner = '') =>
    `<bpmn:serviceTask id="step" operaton:type="external" operaton:topic="op.merge" ${attrs}>${inner}</bpmn:serviceTask><bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" />`;

  it('a minimal process passes', async () => {
    expect((await check(proc(op()))).violations).toEqual([]);
  });

  it('rejects topics outside agent/op/check, and unknown ones', async () => {
    expect(rulesOf(await check(proc(op().replace('op.merge', 'step.merge'))))).toEqual(['step topic']);
    expect(rulesOf(await check(proc(op().replace('op.merge', 'op.rm-rf'))))).toEqual(['step topic']);
    expect(rulesOf(await check(proc(op().replace(' operaton:topic="op.merge"', ''))))).toEqual(['step topic']);
  });

  it('forbids code: script tasks, Java classes, delegates, listeners, connectors, scripts in mappings', async () => {
    const script = proc('<bpmn:scriptTask id="step" scriptFormat="javascript"><bpmn:script>1</bpmn:script></bpmn:scriptTask><bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" />');
    expect(rulesOf(await check(script))).toEqual(['step no-code']);
    const java = proc('<bpmn:serviceTask id="step" operaton:class="com.x.Y" /><bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" />');
    expect(rulesOf(await check(java))).toEqual(['step no-code', 'step no-code', 'step topic']);
    const delegate = proc(op('operaton:delegateExpression="${bean}"'));
    expect(rulesOf(await check(delegate))).toContain('step no-code');
    const listener = proc(op('', '<bpmn:extensionElements><operaton:executionListener event="start" class="X" /></bpmn:extensionElements>'));
    expect(rulesOf(await check(listener))).toEqual(['step no-code']);
    const mapping = proc(op('', '<bpmn:extensionElements><operaton:inputOutput><operaton:inputParameter name="x"><operaton:script scriptFormat="groovy">1</operaton:script></operaton:inputParameter></operaton:inputOutput></bpmn:extensionElements>'));
    expect(rulesOf(await check(mapping))).toEqual(['step no-code']);
    const scripted = proc(op()).replace('<bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" />',
      '<bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression" language="javascript">true</bpmn:conditionExpression></bpmn:sequenceFlow>');
    expect(rulesOf(await check(scripted))).toEqual(['f1 no-code']);
    // With no xsi:type, moddle reads a plain bpmn:Expression and keeps language as an attribute; Operaton
    // still treats it as a formal expression in that language.
    const untyped = proc(op()).replace('<bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" />',
      '<bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end"><bpmn:conditionExpression language="javascript">true</bpmn:conditionExpression></bpmn:sequenceFlow>');
    expect(rulesOf(await check(untyped))).toEqual(['(definitions) xml', 'f1 no-code']);
    const timer = proc(`<bpmn:receiveTask id="step" messageRef="m" /><bpmn:boundaryEvent id="t" attachedToRef="step"><bpmn:timerEventDefinition><bpmn:timeDuration language="groovy">'PT1H'</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:boundaryEvent>
      <bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" /><bpmn:sequenceFlow id="f2" sourceRef="t" targetRef="end" />`).replace('<bpmn:process', '<bpmn:message id="m" name="m" /><bpmn:process');
    expect(rulesOf(await check(timer))).toContain('t no-code');
  });

  it('checks extension elements on the definitions element too', async () => {
    const xml = proc(op()).replace('id="d">', 'id="d"><bpmn:extensionElements><operaton:executionListener event="start" class="X" /></bpmn:extensionElements>');
    expect(rulesOf(await check(xml))).toEqual(['d no-code']);
  });

  it('rejects other namespaces, and the right namespace under another prefix', async () => {
    const camunda = proc(op('camunda:asyncBefore="true"'), 'xmlns:camunda="http://camunda.org/schema/1.0/bpmn"');
    expect(rulesOf(await check(camunda))).toEqual(['d namespace', 'step namespace']);
    const rebound = proc(op()).replace('xmlns:operaton="http://operaton.org/schema/1.0/bpmn"', 'xmlns:operaton="http://camunda.org/schema/1.0/bpmn"');
    expect(rulesOf(await check(rebound))).toEqual(['d namespace']);
  });

  it('rejects Operaton attributes and elements it has no rule for', async () => {
    expect(rulesOf(await check(proc(op('operaton:resultVariable="x"'))))).toEqual(['step operaton-attr']);
    expect(rulesOf(await check(proc(op('', '<bpmn:extensionElements><operaton:failedJobRetryTimeCycle>R3/PT1M</operaton:failedJobRetryTimeCycle></bpmn:extensionElements>'))))).toEqual(['step operaton-attr']);
  });

  it('refuses a second none start event', async () => {
    // Each none start event gets a token, so their paths would start together.
    const xml = proc(op()).replace('<bpmn:startEvent id="start" />', '<bpmn:startEvent id="start" /><bpmn:startEvent id="start2" /><bpmn:sequenceFlow id="f_s2" sourceRef="start2" targetRef="end" />');
    const r = await check(xml);
    expect(rulesOf(r)).toEqual(['start2 deploy']);
    expect(r.violations[0].message).toBe('a process has at most one none or timer start event (also start): Operaton refuses to deploy it');
  });

  it('rejects elements outside the subset', async () => {
    const sub = proc('<bpmn:subProcess id="step" /><bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" />');
    expect(rulesOf(await check(sub))).toEqual(['step subset']);
    const mi = proc(op('', '<bpmn:multiInstanceLoopCharacteristics />'));
    expect(rulesOf(await check(mi))).toEqual(['step subset']);
    const signal = proc(op()).replace('<bpmn:endEvent id="end" />', '<bpmn:endEvent id="end"><bpmn:errorEventDefinition /></bpmn:endEvent>');
    expect(rulesOf(await check(signal))).toEqual(['end subset']);
  });

  it('checks termag properties: placement, names, format and duplicates', async () => {
    const props = (...p: string[]) => `<bpmn:extensionElements><operaton:properties>${p.map((x) => `<operaton:property ${x} />`).join('')}</operaton:properties></bpmn:extensionElements>`;
    expect(rulesOf(await check(proc(op('', props('name="termag.sessionKey" value="dev"')))))).toEqual(['step termag-property']);
    const onUserTask = proc(`<bpmn:userTask id="step">${props('name="termag.tier" value="4"', 'name="termag.sessionKey" value="dev"').replace('</bpmn:extensionElements>', ANSWERS + '</bpmn:extensionElements>')}</bpmn:userTask><bpmn:boundaryEvent id="esc" attachedToRef="step" cancelActivity="false"><bpmn:timerEventDefinition><bpmn:timeCycle>R/PT8H</bpmn:timeCycle></bpmn:timerEventDefinition></bpmn:boundaryEvent><bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" /><bpmn:sequenceFlow id="f2" sourceRef="esc" targetRef="end" />`);
    const r = await check(onUserTask);
    expect(rulesOf(r)).toEqual(['step termag-property']);
    expect(r.violations[0].message).toBe('termag.sessionKey belongs on bpmn:ServiceTask, not <bpmn:UserTask>');
    const agent = (...extra: string[]) => proc(`<bpmn:serviceTask id="step" operaton:type="external" operaton:topic="agent.upgrader">${props('name="termag.outcomes" value="done"', ...extra)}</bpmn:serviceTask>
      <bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" />`);
    expect((await check(agent('name="termag.sessionKey" value="dev"'))).violations).toEqual([]);
    expect(rulesOf(await check(agent('name="termag.sessionKey" value="Dev Box"')))).toEqual(['step termag-property']);
    expect(rulesOf(await check(agent('name="termag.outcomes" value="other"')))).toEqual(['step termag-property']);
    expect(rulesOf(await check(agent('name="termag.outcomes" value="done"')))).toEqual([]);
    expect(rulesOf(await check(agent('name="termag.sesionKey" value="dev"')))).toEqual(['step termag-property']);
    expect(rulesOf(await check(agent('name="matchKey" value="anything"')))).toEqual([]);
  });

  it('rejects a termag property anywhere an extension element may sit', async () => {
    const prop = '<bpmn:extensionElements><operaton:properties><operaton:property name="termag.tier" value="3" /></operaton:properties></bpmn:extensionElements>';
    const onDefinitions = proc(op()).replace('id="d">', `id="d">${prop}`);
    const r = await check(onDefinitions);
    expect(rulesOf(r)).toEqual(['d termag-property']);
    expect(r.violations[0].message).toBe('termag.tier belongs on bpmn:UserTask, not <bpmn:Definitions>');
    const onProcess = proc(op()).replace('<bpmn:process id="p" isExecutable="true">', `<bpmn:process id="p" isExecutable="true">${prop}`);
    expect(rulesOf(await check(onProcess))).toEqual(['p termag-property']);
  });

  it('refuses termag:* attributes and the termag namespace', async () => {
    const xml = proc(op('termag:sessionKey="dev"'), 'xmlns:termag="https://termag.example.com/schema/agent-processes/1.0"');
    const r = await check(xml);
    expect(rulesOf(r)).toEqual(['d namespace', 'step namespace']);
    expect(r.violations[0].message).toContain('termag settings are <operaton:property name="termag.*"> extension properties');
  });

  it('wants a user task to declare its answers, and a tier-3 default to be one of them', async () => {
    const props = '<operaton:properties><operaton:property name="termag.tier" value="3" /></operaton:properties>';
    const question = (answers: string, fallback: string) => proc(`<bpmn:userTask id="step"><bpmn:extensionElements>${props}${answers}</bpmn:extensionElements></bpmn:userTask>
      <bpmn:boundaryEvent id="due" attachedToRef="step"><bpmn:timerEventDefinition><bpmn:timeDuration>PT2M</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:boundaryEvent>
      <bpmn:intermediateThrowEvent id="dflt"><bpmn:extensionElements><operaton:inputOutput><operaton:outputParameter name="answer">${fallback}</operaton:outputParameter></operaton:inputOutput></bpmn:extensionElements></bpmn:intermediateThrowEvent>
      <bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" /><bpmn:sequenceFlow id="f2" sourceRef="due" targetRef="dflt" /><bpmn:sequenceFlow id="f3" sourceRef="dflt" targetRef="end" />`);
    expect((await check(question(ANSWERS, 'retry'))).violations).toEqual([]);
    const none = await check(question('', 'retry'));
    expect(rulesOf(none)).toEqual(['step R-5']);
    expect(none.violations[0].message).toContain('declares no answers');
    const other = await check(question(ANSWERS, 'ship'));
    expect(other.violations.map((v) => v.message)).toEqual(['default answer "ship" is not one of its answers (retry, abandon)']);
  });

  it('checks timers', async () => {
    const wait = (timer: string) => proc(`<bpmn:receiveTask id="step" messageRef="m" /><bpmn:boundaryEvent id="t" attachedToRef="step"><bpmn:timerEventDefinition>${timer}</bpmn:timerEventDefinition></bpmn:boundaryEvent>
      <bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" /><bpmn:sequenceFlow id="f2" sourceRef="t" targetRef="end" />`).replace('<bpmn:process', '<bpmn:message id="m" name="m" /><bpmn:process');
    expect((await check(wait('<bpmn:timeDuration>PT4H</bpmn:timeDuration>'))).violations).toEqual([]);
    expect((await check(wait('<bpmn:timeDate>2026-12-31T09:00:00Z</bpmn:timeDate>'))).violations).toEqual([]);
    expect((await check(wait('<bpmn:timeDuration>${deadline}</bpmn:timeDuration>'))).violations).toEqual([]);
    expect(rulesOf(await check(wait('')))).toEqual(['t timer']);
    expect(rulesOf(await check(wait('<bpmn:timeDuration>4 hours</bpmn:timeDuration>')))).toEqual(['t timer']);
    expect(rulesOf(await check(wait('<bpmn:timeDuration>PT</bpmn:timeDuration>')))).toEqual(['t timer']);
    expect(rulesOf(await check(wait('<bpmn:timeCycle>R/PT1H</bpmn:timeCycle>')))).toEqual(['t timer']);
  });

  it('refuses a user task that names people: only candidate groups are answered', async () => {
    for (const attr of ['operaton:candidateUsers="u1"', 'operaton:assignee="u1"']) {
      const named = proc(`<bpmn:userTask id="step" ${attr}><bpmn:extensionElements><operaton:properties><operaton:property name="termag.tier" value="4" /></operaton:properties>${ANSWERS}</bpmn:extensionElements></bpmn:userTask><bpmn:boundaryEvent id="esc" attachedToRef="step" cancelActivity="false"><bpmn:timerEventDefinition><bpmn:timeCycle>R/PT8H</bpmn:timeCycle></bpmn:timerEventDefinition></bpmn:boundaryEvent><bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" /><bpmn:sequenceFlow id="f2" sourceRef="esc" targetRef="end" />`);
      expect(rulesOf(await check(named))).toEqual(['step operaton-attr']);
    }
  });

  it('checks every expression, wherever it is', async () => {
    const cond = (expr: string) => proc(`${op()}`.replace('<bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" />',
      `<bpmn:exclusiveGateway id="gw" default="f3" /><bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="gw" />
       <bpmn:sequenceFlow id="f2" sourceRef="gw" targetRef="end"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${expr}</bpmn:conditionExpression></bpmn:sequenceFlow>
       <bpmn:sequenceFlow id="f3" sourceRef="gw" targetRef="end" />`));
    expect((await check(cond("${answer == 'retry' &amp;&amp; tries &lt; 3}")))).toMatchObject({ ok: true });
    expect(rulesOf(await check(cond('${execution.getProcessEngineServices()}')))).toEqual(['f2 expression']);
    expect(rulesOf(await check(cond("${''.getClass().forName('java.lang.Runtime')}")))).toEqual(['f2 expression']);
    const candidate = proc(`<bpmn:userTask id="step" operaton:candidateGroups="\${task.execution.processEngine}"><bpmn:extensionElements><operaton:properties><operaton:property name="termag.tier" value="4" /></operaton:properties>${ANSWERS}</bpmn:extensionElements></bpmn:userTask><bpmn:boundaryEvent id="esc" attachedToRef="step" cancelActivity="false"><bpmn:timerEventDefinition><bpmn:timeCycle>R/PT8H</bpmn:timeCycle></bpmn:timerEventDefinition></bpmn:boundaryEvent><bpmn:sequenceFlow id="f1" sourceRef="step" targetRef="end" /><bpmn:sequenceFlow id="f2" sourceRef="esc" targetRef="end" />`);
    expect(rulesOf(await check(candidate))).toEqual(['step expression']);
    const mapping = proc(op('', '<bpmn:extensionElements><operaton:inputOutput><operaton:outputParameter name="x">${x.class.classLoader}</operaton:outputParameter></operaton:inputOutput></bpmn:extensionElements>'));
    expect(rulesOf(await check(mapping))).toEqual(['step expression']);
  });

  it('documentation is prose, never evaluated', async () => {
    const doc = proc(op('', '<bpmn:documentation>Use ${anything()} you like here.</bpmn:documentation>'));
    expect((await check(doc)).violations).toEqual([]);
  });

  it('a message catch needs a timer on the same event-based gateway', async () => {
    const xml = proc(op().replace('targetRef="end"', 'targetRef="race"') + `
      <bpmn:eventBasedGateway id="race" /><bpmn:sequenceFlow id="f2" sourceRef="race" targetRef="got" />
      <bpmn:intermediateCatchEvent id="got"><bpmn:messageEventDefinition messageRef="m" /></bpmn:intermediateCatchEvent>
      <bpmn:sequenceFlow id="f3" sourceRef="got" targetRef="end" />`).replace('<bpmn:process', '<bpmn:message id="m" name="m" /><bpmn:process');
    expect(rulesOf(await check(xml))).toEqual(['got wait-deadline', 'race wait-deadline']);
  });

  it('reports XML that does not parse, duplicate ids and dangling references', async () => {
    expect(rulesOf(await check('<bpmn:definitions'))).toEqual(['(definitions) xml']);
    expect(rulesOf(await check('<foo/>'))).toEqual(['(definitions) xml']);
    expect(rulesOf(await check(proc(op()).replace('targetRef="end" />', 'targetRef="nowhere" />')))).toContain('f1 xml');
    expect(rulesOf(await check(proc(op() + '<bpmn:endEvent id="step" />')))).toContain('(definitions) xml');
  });
});

describe('message starts', () => {
  const withStart = (procId: string, name: string) => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:operaton="http://operaton.org/schema/1.0/bpmn" id="d" targetNamespace="https://termag.dev/test">
  <bpmn:message id="msg_start" name="${name}" />
  <bpmn:process id="${procId}" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:messageEventDefinition messageRef="msg_start" /></bpmn:startEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="log" />
    <bpmn:serviceTask id="log" operaton:type="external" operaton:topic="op.noop" />
    <bpmn:sequenceFlow id="f2" sourceRef="log" targetRef="end_queue" />
    <bpmn:endEvent id="end_queue" />
  </bpmn:process>
</bpmn:definitions>`;

  const checkAs = (name: string, processName?: string) => checkBpmn(withStart('ap_abc', name), { knownTopics: ['op.noop'], processName });

  it('accepts a start named <this process slug>/<record kind>, and the form alone without a slug', async () => {
    expect((await checkAs('triage/pr-opened', 'triage')).violations).toEqual([]);
    expect((await checkAs('anything/pr-opened')).violations).toEqual([]);
  });

  it.each([
    ['another process', 'review/pr-opened'],
    ['no prefix', 'pr-opened'],
    ['an empty prefix', '/pr-opened'],
    ['a prefix that only starts like this one', 'triage2/pr-opened'],
    ['a kind that is no record kind', 'triage/PR Opened'],
    ['an expression', 'triage/${kind}'],
  ])('refuses a start with %s', async (_what, name) => {
    expect(rulesOf(await checkAs(name, 'triage'))).toContain('start start-message');
  });

  it('refuses a malformed start name even without a slug', async () => {
    expect(rulesOf(await checkAs('pr-opened'))).toContain('start start-message');
  });

  // A start's name can't be told apart from a wait's in the engine's message correlation, so a record would end the
  // wait instead of starting an instance: no wait is named like a start, this process's or another's.
  it.each([['its own start', 'msg_start'], ["another process's start", 'msg_other']])('refuses a wait named like %s', async (_what, ref) => {
    const xml = withStart('ap_abc', 'triage/pr-opened')
      .replace('<bpmn:process', '<bpmn:message id="msg_other" name="review/pr-opened" />\n  <bpmn:process')
      .replace(/<bpmn:serviceTask id="log"[^>]*\/>/, `<bpmn:receiveTask id="log" messageRef="${ref}" />`);
    expect(rulesOf(await checkBpmn(xml, { knownTopics: ['op.noop'], processName: 'triage' }))).toContain('log start-message');
  });
});
