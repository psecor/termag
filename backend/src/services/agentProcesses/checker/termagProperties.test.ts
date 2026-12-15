import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createModdle, readTermag, readTermagFromExtensionProperties } from './termagProperties';

const fixture = (name: string) => readFileSync(join(__dirname, 'testdata', name), 'utf8');

async function element(xml: string, id: string) {
  const { rootElement } = await createModdle().fromXML(xml);
  const proc = rootElement.rootElements.find((e: { $type: string }) => e.$type === 'bpmn:Process');
  return proc.flowElements.find((e: { id: string }) => e.id === id);
}

describe('readTermag', () => {
  it('reads an agent step from its extension properties', async () => {
    const el = await element(fixture('spike-definition.nodi.bpmn'), 'upgrader');
    expect(readTermag(el)).toEqual({
      topic: 'agent.upgrader', family: 'agent', role: 'upgrader@4', outcomes: ['pr_opened', 'needs_decision', 'cannot_fix'],
      sessionKey: undefined, outsideCheck: undefined, tier: undefined, conflicts: [], unknown: [],
    });
  });

  it('reads a check, a question and a session key', async () => {
    const xml = fixture('spike-definition.nodi.bpmn');
    expect(readTermag(await element(xml, 'check_fixed'))).toMatchObject({ topic: 'check.alert-fixed', family: 'check', outsideCheck: true });
    expect(readTermag(await element(xml, 'ask_decision'))).toMatchObject({ topic: undefined, tier: '3' });
    expect(readTermag(await element(fixture('session-pass-sequential.bpmn'), 'test'))).toMatchObject({ sessionKey: 'dev', outcomes: ['done'] });
  });

  it('ignores the unprefixed form and reports unknown and conflicting termag properties', async () => {
    const xml = fixture('session-pass-sequential.bpmn').replace(
      '<operaton:property name="termag.outcomes" value="done" />\n        <operaton:property name="termag.sessionKey" value="dev" />',
      '<operaton:property name="termag.outcomes" value="done" /><operaton:property name="termag.outcomes" value="other" /><operaton:property name="termag.sesionKey" value="dev" /><operaton:property name="sessionKey" value="dev" />');
    const a = readTermag(await element(xml, 'build'));
    expect(a).toMatchObject({ outcomes: ['done'], sessionKey: undefined, conflicts: ['outcomes'], unknown: ['termag.sesionKey'] });
  });
});

describe('readTermagFromExtensionProperties', () => {
  it("reads a fetched task's extensionProperties the way readTermag reads the element", async () => {
    // The shape fetchAndLock returns with includeExtensionProperties: true.
    const fetched = {
      topicName: 'agent.builder',
      extensionProperties: { 'termag.outcomes': 'done', 'termag.sessionKey': 'dev', matchKey: 'sha:abc' },
    };
    const fromTask = readTermagFromExtensionProperties(fetched.topicName, fetched.extensionProperties);
    const fromBpmn = readTermag(await element(fixture('session-pass-sequential.bpmn'), 'build'));
    expect(fromTask).toEqual(fromBpmn);
    expect(fromTask).toMatchObject({ family: 'agent', outcomes: ['done'], sessionKey: 'dev' });
  });

  it('copes with no properties', () => {
    expect(readTermagFromExtensionProperties('op.merge', undefined)).toMatchObject({ topic: 'op.merge', family: 'op', outcomes: undefined, conflicts: [], unknown: [] });
    expect(readTermagFromExtensionProperties(undefined, null)).toMatchObject({ topic: undefined, family: undefined });
  });
});
