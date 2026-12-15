// Q15's test and demo definitions (review.bpmn, and decide.bpmn for the Why card) pass the checker with the topics
// they use, so the e2e's approve step and the page tests draw a definition a person could really have deployed.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkBpmn } from '../checker/check';

describe('testdata/review.bpmn', () => {
  it('passes the checker, with no diagram of its own', async () => {
    const xml = readFileSync(join(__dirname, 'review.bpmn'), 'utf8');
    const r = await checkBpmn(xml, { knownTopics: ['op.log', 'op.noop'] });
    expect(r.violations).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.stats.hasDiagram).toBe(false);
  });
});

describe('testdata/decide.bpmn', () => {
  it('passes the checker, with no diagram of its own', async () => {
    const xml = readFileSync(join(__dirname, 'decide.bpmn'), 'utf8');
    const r = await checkBpmn(xml, { knownTopics: ['op.log', 'op.noop'] });
    expect(r.violations).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.stats.hasDiagram).toBe(false);
  });
});
