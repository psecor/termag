import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkBpmn } from './check';
import { ensureDiagram } from './layout';
import { createModdle } from './termagProperties';

const fixture = (name: string) => readFileSync(join(__dirname, 'testdata', name), 'utf8');
const rulesOf = (r: { violations: { elementId: string; rule: string }[] }) => r.violations.map((v) => `${v.elementId} ${v.rule}`);
const TOPICS = ['agent.upgrader', 'agent.lead', 'op.attach-alert', 'op.escalate', 'op.open-followup', 'op.merge', 'check.alert-fixed'];

describe('ensureDiagram', () => {
  it('adds a shape for every element and an edge for every flow, and the result still passes', async () => {
    const l = await ensureDiagram(fixture('spike-definition.nodi.bpmn'));
    expect(l).toMatchObject({ diagram: 'added', nodes: 39, boundaries: 8, flows: 52, inserted: [] });
    const { rootElement } = await createModdle().fromXML(l.xml);
    const proc = rootElement.rootElements.find((e: { $type: string }) => e.$type === 'bpmn:Process');
    const plane = rootElement.diagrams[0].plane;
    const shaped = new Set(plane.planeElement.map((p: { bpmnElement: unknown }) => p.bpmnElement));
    for (const el of proc.flowElements) expect(shaped.has(el)).toBe(true);
    for (const p of plane.planeElement) {
      if (p.$type === 'bpmndi:BPMNEdge') {
        expect(p.waypoint.length).toBeGreaterThanOrEqual(2);
        // Orthogonal: every segment is horizontal or vertical.
        for (let i = 1; i < p.waypoint.length; i++) {
          const a = p.waypoint[i - 1], b = p.waypoint[i];
          expect(a.x === b.x || a.y === b.y).toBe(true);
        }
      } else {
        expect(p.bounds.x).toBeGreaterThanOrEqual(0);
        expect(p.bounds.y).toBeGreaterThanOrEqual(0);
      }
    }
    // Model-written BPMN omits incoming/outgoing; the laid-out one has them.
    expect(proc.flowElements.find((e: { id: string }) => e.id === 'upgrader').incoming.length).toBe(1);

    const r = await checkBpmn(l.xml, { knownTopics: TOPICS });
    expect(r.violations).toEqual([]);
    expect(r.stats.hasDiagram).toBe(true);
  });

  it('keeps a complete diagram as it is', async () => {
    const xml = fixture('spike-definition.bpmn');
    const l = await ensureDiagram(xml);
    expect(l.diagram).toBe('kept');
    expect(l.xml).toBe(xml);
  });

  it('replaces a diagram when forced, keeping termag properties', async () => {
    const xml = fixture('session-fail-boundary.bpmn');
    const once = await ensureDiagram(xml);
    expect(once.diagram).toBe('added');
    expect(once.xml).toContain('<operaton:property name="termag.sessionKey" value="dev" />');
    expect((await ensureDiagram(once.xml)).diagram).toBe('kept');
    expect((await ensureDiagram(once.xml, { force: true })).diagram).toBe('replaced');
  });

  it('insertMerges adds exclusive merges, but never in front of a parallel join', async () => {
    const spike = await ensureDiagram(fixture('spike-definition.nodi.bpmn'), { insertMerges: true });
    // The same merges the spike's layout.mjs put in its definition.bpmn.
    expect(spike.inserted.sort()).toEqual([
      'join_end_abandoned', 'join_gw_deploy_ans', 'join_gw_review_ans', 'join_intake_rules', 'join_wait_ci', 'join_wait_deploy', 'join_wait_review',
    ]);
    expect((await checkBpmn(spike.xml, { knownTopics: TOPICS })).violations).toEqual([]);

    const parallel = fixture('session-pass-after-join.bpmn').replace('<bpmn:parallelGateway id="join" />', '<bpmn:parallelGateway id="join" />\n    <bpmn:sequenceFlow id="f_also" sourceRef="join" targetRef="end" />');
    const l = await ensureDiagram(parallel, { insertMerges: true });
    expect(l.inserted).toEqual(['join_end']);
  });

  it('gives the diagram, its plane and its shapes ids no element already has', async () => {
    const xml = fixture('session-pass-sequential.bpmn')
      .replace('<bpmn:process id="session_sequential"', '<bpmn:process id="diagram"')
      .replace('<bpmn:endEvent id="end" />', '<bpmn:endEvent id="end" /><bpmn:endEvent id="plane" /><bpmn:endEvent id="build_di" />');
    const l = await ensureDiagram(xml);
    const ids = [...l.xml.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    expect(rulesOf(await checkBpmn(l.xml, { knownTopics: ['agent.builder', 'agent.tester'] }))).not.toContain('(definitions) xml');
  });

  it('throws on a document with no process', async () => {
    await expect(ensureDiagram('<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" />')).rejects.toThrow('exactly one process');
  });
});
