'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { ENGINE_SPECS, ENGINE_IDS, engineSpec, engineTag, isEngineId, codexFireworksModel } = require('./chat-engines');
const { engineOf } = require('./chat-runner');
const { agentLabel, agentSignals, reportedExit, stateRecord } = require('./chat-turn');

const KEYS = [
  'id', 'label', 'claudeCode', 'liveInput', 'images', 'approvals', 'sessionMadeBy', 'signals', 'stopReadsAsInterrupt',
  'canClear', 'canCompact', 'pagesHistory', 'subagents', 'titles', 'paneResume', 'createNormalizer', 'rawLog', 'runnerTranscript',
  'storedTranscript', 'resumeKeepsId', 'costPerRun',
];

test('every engine says everything the runner and the wrapper ask of it, under its own id', () => {
  assert.deepStrictEqual(ENGINE_IDS, ['claude', 'pi', 'cursor', 'devin', 'codex']);
  for (const id of ENGINE_IDS) {
    const spec = ENGINE_SPECS[id];
    assert.deepStrictEqual(Object.keys(spec).sort(), [...KEYS].sort(), id);
    assert.strictEqual(spec.id, id);
    assert.ok(['engine', 'runner'].includes(spec.sessionMadeBy), id);
    assert.deepStrictEqual(Object.keys(spec.signals).sort(), ['group', 'interrupt', 'stop'], id);
    // A stream that isn't Claude's is piped through its normaliser and kept as the agent wrote it.
    assert.strictEqual(typeof spec.createNormalizer === 'function', Boolean(spec.rawLog), id);
    assert.strictEqual(spec.claudeCode, spec.createNormalizer === null, id);
  }
  // Codex steers over its app server. Claude and Codex take images (Codex's as localImage inputs, chat-codex-images-v1).
  assert.deepStrictEqual(ENGINE_IDS.filter(id => ENGINE_SPECS[id].liveInput), ['claude', 'codex']);
  assert.deepStrictEqual(ENGINE_IDS.filter(id => ENGINE_SPECS[id].images), ['claude', 'codex']);
  assert.deepStrictEqual(ENGINE_IDS.filter(id => ENGINE_SPECS[id].paneResume), ['claude', 'codex']);
  // Only Claude's approvals come through the wrapper (chat-turn.js); Devin's driver answers its own.
  assert.deepStrictEqual(ENGINE_IDS.filter(id => ENGINE_SPECS[id].approvals), ['claude']);
});

test('codexFireworksModel takes a Fireworks resource or Nexus Auto\'s `auto`, and nothing else', () => {
  // Auto is a Fireworks model choice the gateway and Fireworks' Chat Completions API both take by that id
  // (services/fireworksGateway.ts FIREWORKS_MODEL_ID), so a chat stored on Auto migrates to Codex as `auto`
  // (review on #2366).
  assert.equal(codexFireworksModel('auto'), 'auto');
  assert.equal(codexFireworksModel('accounts/fireworks/models/kimi-k3'), 'accounts/fireworks/models/kimi-k3');
  assert.equal(codexFireworksModel('accounts/fireworks/routers/auto'), 'accounts/fireworks/routers/auto');
  for (const m of ['Auto', 'auto; rm -rf /', 'accounts/fireworks/models/', 'gpt-5', '', undefined, null, 7]) {
    assert.equal(codexFireworksModel(m), null, String(m));
  }
});

test("anything that isn't an engine id is Claude's: none, an older record's, one this agent doesn't know", () => {
  for (const v of [undefined, null, '', 'gpt', 'Claude', 42, {}]) {
    assert.strictEqual(engineSpec(v).id, 'claude');
    assert.strictEqual(isEngineId(v), false);
    assert.deepStrictEqual(engineTag(v), {});
  }
  assert.deepStrictEqual(engineTag('claude'), {});
  assert.deepStrictEqual(engineTag('pi'), { engine: 'pi' });
  assert.deepStrictEqual(engineTag('cursor'), { engine: 'cursor' });
  assert.deepStrictEqual(engineTag('devin'), { engine: 'devin' });
  assert.deepStrictEqual(engineTag('codex'), { engine: 'codex' });
});

test("a send's engine is one of the table's, or refused rather than run on Claude", () => {
  assert.strictEqual(engineOf({}), 'claude');
  assert.strictEqual(engineOf({ engine: 'pi' }), 'pi');
  assert.strictEqual(engineOf({ engine: 'cursor' }), 'cursor');
  assert.strictEqual(engineOf({ engine: 'devin' }), 'devin');
  assert.strictEqual(engineOf({ engine: 'codex' }), 'codex');
  assert.throws(() => engineOf({ engine: 'gemini' }), /engine-refused/);
});

test("the wrapper reads its label, signals, stop exit and state record off the table, as it did off 'pi'", () => {
  assert.strictEqual(agentLabel('pi'), 'pi');
  assert.strictEqual(agentLabel(undefined), 'Claude');
  assert.deepStrictEqual(agentSignals('pi'), { group: true, stop: 'SIGTERM', interrupt: 'SIGTERM' });
  assert.deepStrictEqual(agentSignals('claude'), { group: false, stop: 'SIGTERM', interrupt: 'SIGINT' });
  assert.deepStrictEqual(reportedExit({ code: 143, signal: null, interrupted: true, engine: 'pi' }), { code: null, signal: 'SIGINT' });
  assert.deepStrictEqual(reportedExit({ code: 143, signal: null, interrupted: true, engine: 'claude' }), { code: 143, signal: null });
  const at = new Date('2026-11-12T00:00:00Z');
  assert.deepStrictEqual(stateRecord('s', { cwd: '/w', engine: 'pi' }, at), { sessionId: 's', cwd: '/w', engine: 'pi', updatedAt: at.toISOString() });
  assert.deepStrictEqual(stateRecord('s', { cwd: '/w' }, at), { sessionId: 's', cwd: '/w', updatedAt: at.toISOString() });
});

test("only an engine whose own store can't be read has the runner keep its transcript", () => {
  assert.deepStrictEqual(ENGINE_IDS.filter(id => ENGINE_SPECS[id].runnerTranscript), ['cursor', 'devin', 'codex']);
  // pi's own session file is pi's shape, not Claude's: the stored copy gets a kept transcript, history does not.
  assert.deepStrictEqual(ENGINE_IDS.filter(id => ENGINE_SPECS[id].storedTranscript), ['pi']);
  assert.strictEqual(engineSpec('codex').sessionMadeBy, 'engine');
  assert.deepStrictEqual(agentSignals('codex'), { group: true, stop: 'SIGTERM', interrupt: 'SIGTERM' });
  assert.strictEqual(agentLabel('codex'), 'Codex');
  assert.strictEqual(engineSpec('devin').sessionMadeBy, 'engine');
  assert.deepStrictEqual(agentSignals('devin'), { group: true, stop: 'SIGTERM', interrupt: 'SIGTERM' });
  assert.strictEqual(agentLabel('devin'), 'Devin');
  assert.strictEqual(engineSpec('cursor').sessionMadeBy, 'engine');
  assert.deepStrictEqual(agentSignals('cursor'), { group: true, stop: 'SIGTERM', interrupt: 'SIGTERM' });
});

test("only pi reports a run's own cost, not the session's running total", () => {
  assert.deepStrictEqual(ENGINE_IDS.filter(id => ENGINE_SPECS[id].costPerRun), ['pi']);
});

test('only Devin and Codex may start a new session when asked to go on in one (a load or resume that failed)', () => {
  assert.deepStrictEqual(ENGINE_IDS.filter(id => !ENGINE_SPECS[id].resumeKeepsId), ['devin', 'codex']);
});
