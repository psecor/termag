// @vitest-environment jsdom
// What a version's diff adds, removes or changes, summarised per pool (bpmnDiff.ts): the Approve panel shows counts
// of steps, gateways, events and flows, and keeps the ids for a toggle.
import { describe, expect, it } from 'vitest';
import { diffSummary, summaryText } from './bpmnDiff';

const FACTORY = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="t">
  <bpmn:collaboration id="c">
    <bpmn:participant id="intake" name="Intake" processRef="ap_p.intake" />
    <bpmn:participant id="resolve-alert" name="Resolve alert" processRef="ap_p.resolve-alert" />
    <bpmn:messageFlow id="mf" sourceRef="poll" targetRef="r_start" />
  </bpmn:collaboration>
  <bpmn:message id="msg" name="x/alert" />
  <bpmn:process id="ap_p.intake" isExecutable="true">
    <bpmn:startEvent id="tick" />
    <bpmn:sequenceFlow id="i1" sourceRef="tick" targetRef="poll" />
    <bpmn:serviceTask id="poll" />
  </bpmn:process>
  <bpmn:process id="ap_p.resolve-alert" isExecutable="true">
    <bpmn:startEvent id="r_start" />
    <bpmn:sequenceFlow id="r1" sourceRef="r_start" targetRef="gw" />
    <bpmn:exclusiveGateway id="gw" />
    <bpmn:sequenceFlow id="r2" sourceRef="gw" targetRef="fix" />
    <bpmn:sequenceFlow id="r3" sourceRef="gw" targetRef="batch" />
    <bpmn:serviceTask id="fix" />
    <bpmn:userTask id="batch" />
    <bpmn:subProcess id="sub"><bpmn:scriptTask id="inner" /></bpmn:subProcess>
    <bpmn:boundaryEvent id="late" attachedToRef="fix" />
  </bpmn:process>
</bpmn:definitions>`;

const ONE = `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL">
  <bpmn:process id="p"><bpmn:startEvent id="s" /><bpmn:sequenceFlow id="f" sourceRef="s" targetRef="t" /><bpmn:serviceTask id="t" /></bpmn:process>
</bpmn:definitions>`;

describe('diffSummary', () => {
  it('counts each pool’s steps, gateways, events and flows, in the order of the pools', () => {
    const ids = ['tick', 'i1', 'poll', 'r_start', 'r1', 'gw', 'r2', 'r3', 'fix', 'batch', 'sub', 'inner', 'late', 'mf', 'msg', '(process)'];
    const groups = diffSummary(ids, [FACTORY]);
    expect(groups.map(g => [g.pool, summaryText(g)])).toEqual([
      ['intake', '1 step, 1 event, 1 flow'],
      ['resolve-alert', '4 steps, 1 gateway, 2 events, 3 flows'],
      [null, '1 flow, 1 setting, 1 other'],
    ]);
    expect(groups[1].ids).toEqual(['r_start', 'r1', 'gw', 'r2', 'r3', 'fix', 'batch', 'sub', 'inner', 'late']);
  });

  it('has one group with no pool for a process of one, and reads an id from whichever definition has it', () => {
    expect(diffSummary(['s', 'f', 't'], [ONE]).map(g => [g.pool, summaryText(g)])).toEqual([[null, '1 step, 1 event, 1 flow']]);
    // A removed id is in the deployed definition, not the proposal.
    expect(diffSummary(['fix'], [ONE, FACTORY]).map(g => [g.pool, summaryText(g)])).toEqual([['resolve-alert', '1 step']]);
  });

  it("counts a factory's pools as pools, and a pool's own settings under that pool", () => {
    const ids = ['(collaboration)', 'intake', 'resolve-alert', '(process intake)', '(process resolve-alert)', 'poll', 'mf'];
    expect(diffSummary(ids, [FACTORY]).map(g => [g.pool, summaryText(g)])).toEqual([
      ['intake', '1 step, 1 setting'],
      ['resolve-alert', '1 setting'],
      [null, '1 flow, 2 pools, 1 setting'],
    ]);
  });

    it('counts ids no definition has as others, and is empty for none', () => {
    expect(diffSummary(['gone'], ['<nope']).map(g => summaryText(g))).toEqual(['1 other']);
    expect(diffSummary([], [FACTORY])).toEqual([]);
  });
});
