import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Ctx } from './context.js';
import { run } from './main.js';
import { contextLabel, effortsLabel, formatModels, type ModelsAnswer } from './models.js';
import { startFakeOrchestrator, type FakeOrchestrator } from './test/fakeOrchestrator.js';

// `termag models`: signed in to the fake orchestrator, with /api/cli/v1/models answered here as the backend's
// routes/cliModels.ts does. Fake values only.
let home: string;
let orch: FakeOrchestrator;
let out: string[];
let err: string[];
let answer: { status: number; body: unknown };
let seen: string[];

const KIMI = { id: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3', arg: 'fireworks:kimi-k3', context: 1048576 };
const LIST: ModelsAnswer = {
  providers: {
    'claude-chat': [
      { id: null, label: 'Default', models: [{ id: 'opus', label: 'Opus 5.5', arg: 'opus' }, { id: 'haiku', label: 'Haiku 4.5', arg: 'haiku' }] },
      { id: 'fireworks', label: 'Fireworks', models: [KIMI, { id: 'accounts/fireworks/models/minimax-m3', label: 'MiniMax M3', arg: 'fireworks:minimax-m3', context: 512000 }] },
    ],
    'codex-chat': [{ id: null, label: 'Default', models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', arg: 'codex:gpt-6.2-sol', efforts: ['low', 'high'] }] }],
  },
};

function ctx(): Ctx {
  return {
    env: { TERMAG_URL: orch.host },
    home,
    hostname: 'zane-mbp.local',
    interactive: true,
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith('/api/cli/v1/models')) {
        seen.push(url.search);
        return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } });
      }
      return globalThis.fetch(input, init);
    }) as typeof fetch,
    openBrowser: (url) => { void fetch(url).catch(() => {}); },
    readFile: (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } },
    loginTimeoutMs: 5000,
  };
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'termag-cli-models-'));
  orch = await startFakeOrchestrator();
  out = [];
  err = [];
  seen = [];
  answer = { status: 200, body: LIST };
  expect(await run(['login'], ctx())).toBe(0);
  out = [];
  err = [];
});

afterEach(async () => {
  await orch.close();
  rmSync(home, { recursive: true, force: true });
});

describe('termag models', () => {
  it('prints a row per model with what --model takes', async () => {
    expect(await run(['models'], ctx())).toBe(0);
    expect(seen).toEqual(['']);
    const text = out.join('\n');
    expect(text).toMatch(/^AGENT\s+INFERENCE\s+MODEL\s+--model\s+CONTEXT/m);
    expect(text).toMatch(/claude-chat \(chat\)\s+Default\s+Opus 5\.5\s+opus/);
    expect(text).toMatch(/claude-chat \(chat\)\s+Fireworks\s+Kimi K3\s+fireworks:kimi-k3\s+1M/);
    expect(text).toMatch(/Fireworks\s+MiniMax M3\s+fireworks:minimax-m3\s+500K/);
    expect(text).toMatch(/codex-chat \(chat\)\s+Default\s+GPT-6\.2 Sol\s+codex:gpt-6\.2-sol\s+low,high/);
  });

  it('<box> asks for that box by id and says what an ask there may run on', async () => {
    answer = { status: 200, body: { ...LIST, ask: { box: 'devbox', modelChoice: true, fireworks: [KIMI], fireworksRefusal: null } } };
    expect(await run(['models', 'devbox'], ctx())).toBe(0);
    expect(seen).toEqual(['?box=i1']);
    expect(out.join('\n')).toContain('An ask on devbox:\n  --model opus|sonnet|haiku\n  Fireworks: fireworks:kimi-k3 (Kimi K3)');
  });

  it('<box> lists the Codex GPT models an ask there may run on, their efforts, and what bare codex runs', async () => {
    const SOL = { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', arg: 'codex:gpt-6.2-sol', efforts: ['low', 'medium', 'high', 'xhigh'] };
    answer = { status: 200, body: { ...LIST, ask: { box: 'devbox', modelChoice: true, fireworks: [KIMI], fireworksRefusal: null, codex: [SOL], codexDefault: 'gpt-6.2-sol', codexRefusal: null } } };
    expect(await run(['models', 'devbox'], ctx())).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('  Codex: codex:gpt-6.2-sol (GPT-6.2 Sol, --effort low,medium,high,xhigh); codex alone is codex:gpt-6.2-sol');
    expect(text).toContain("termag ask takes the Claude tiers, Fireworks and Codex's GPT models (codex:<id>, or codex for its default)");
    expect(text).not.toContain('termag ask takes the Claude tiers and Fireworks');
  });

  it('a box not yours is not found, before the list is read', async () => {
    expect(await run(['models', 'nope'], ctx())).toBe(3);
    expect(seen).toEqual([]);
  });

  it('--json is the orchestrator\'s answer', async () => {
    expect(await run(['models', '--json'], ctx())).toBe(0);
    expect(JSON.parse(out.join(''))).toEqual(LIST);
  });

  it('an orchestrator from before the route says so', async () => {
    answer = { status: 404, body: { error: 'No such CLI endpoint; this termag CLI may be newer than the orchestrator', code: 'not_found' } };
    expect(await run(['models'], ctx())).toBe(3);
    expect(err.join('\n')).toMatch(/predates `termag models`/);
  });
});

describe('formatModels', () => {
  it('an ask with Fireworks off says why, and one with model choice off says --model is ignored', () => {
    expect(formatModels({ providers: {}, ask: { box: 'b', modelChoice: true, fireworks: [], fireworksRefusal: 'asks on Fireworks are not on for you on b yet' } }))
      .toContain('Fireworks: none (asks on Fireworks are not on for you on b yet)');
    expect(formatModels({ providers: {}, ask: { box: 'b', modelChoice: false, fireworks: [], fireworksRefusal: null } }))
      .toMatch(/--model is ignored there/);
  });

  it('an ask with no Codex says why; an orchestrator from before asks on Codex shows no Codex line', () => {
    const why = "b's agent cannot run an ask on Codex yet (it lacks ask-codex-v1)";
    expect(formatModels({ providers: {}, ask: { box: 'b', modelChoice: true, fireworks: [], fireworksRefusal: null, codex: [], codexDefault: null, codexRefusal: why } }))
      .toContain(`Codex: none (${why})`);
    expect(formatModels({ providers: {}, ask: { box: 'b', modelChoice: true, fireworks: [], fireworksRefusal: null } })).not.toContain('Codex:');
  });

  it('context sizes', () => {
    expect([contextLabel(undefined), contextLabel(1048576), contextLabel(512000), contextLabel(200000)]).toEqual(['', '1M', '500K', '195K']);
  });
});

describe('effortsLabel', () => {
  it('all five as a range, others listed, none as -, and nothing from an older orchestrator', () => {
    expect([effortsLabel(['low', 'medium', 'high', 'xhigh', 'max']), effortsLabel(['low', 'high']), effortsLabel([]), effortsLabel(undefined)]).toEqual(['low…max', 'low,high', '-', '']);
  });
});
