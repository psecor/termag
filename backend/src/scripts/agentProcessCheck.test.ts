import { copyFileSync, linkSync, mkdtempSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from './agentProcessCheck';

const testdata = join(__dirname, '../services/agentProcesses/checker/testdata');

describe('agentProcessCheck --layout', () => {
  it('refuses more than one input, and an output that is an input', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apc-'));
    const a = join(dir, 'a.bpmn'), b = join(dir, 'b.bpmn');
    copyFileSync(join(testdata, 'session-pass-sequential.bpmn'), a);
    copyFileSync(join(testdata, 'session-pass-exclusive.bpmn'), b);
    const before = readFileSync(b, 'utf8');
    expect(await main(['--layout', join(dir, 'out.bpmn'), a, b])).toBe(2);
    expect(await main(['--layout', b, b])).toBe(2);
    expect(readFileSync(b, 'utf8')).toBe(before);
  });

  it('refuses an output that is the input by another path: relative, ./, or a link', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apc-'));
    const a = join(dir, 'a.bpmn');
    copyFileSync(join(testdata, 'session-pass-sequential.bpmn'), a);
    linkSync(a, join(dir, 'hard.bpmn'));
    symlinkSync(a, join(dir, 'soft.bpmn'));
    const before = readFileSync(a, 'utf8');
    for (const out of [join(dir, '.', 'a.bpmn'), join(dir, 'hard.bpmn'), join(dir, 'soft.bpmn')]) {
      expect(await main(['--layout', out, a])).toBe(2);
    }
    expect(readFileSync(a, 'utf8')).toBe(before);
    expect(await main(['--topics', 'agent.builder,agent.tester', '--layout', join(dir, 'new.bpmn'), a])).toBe(0);
  });
});
