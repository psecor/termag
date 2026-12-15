/**
 * GET /api/cli/v1/models (routes/cliModels.ts) through the real cliApiRouter and its bearer check: the web
 * pickers' list with each model's `--model` arg, `?box=` adding what an ask there may run on, a box that is not
 * theirs 404, a malformed box 400, and no credential 401. cliModelArg's forms on their own.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { CliSessionRecord, CliStore, CliUser } from '../services/cliStore';
import type { CliModels } from './cliModels';
import type { BackendChoice } from '../services/modelChoices';

vi.mock('../db', () => ({ prisma: {} }));

const { cliApiRouter } = await import('./cliApi');
const { AuthCodeStore, sha256Hex } = await import('../services/cliAuth');
const { cliModelArg } = await import('./cliModels');

const cliUser = (id: string): CliUser => ({ id, googleEmail: `${id}@example.com`, unixUsername: id, displayName: id });
const DEVICE = 'tmcli_' + 'a'.repeat(64);
const BOX = 'tmag_alice_a1';
// The router's clock is pinned to the fixture session's, so the session never goes idle-expired (CLI_IDLE_MS) as real time passes.
const now = new Date('2026-11-19T12:00:00Z');

const store: CliStore = {
  async findSessionByHash(hash) {
    if (sha256Hex(DEVICE) !== hash) return null;
    return { id: 's-alice', userId: 'alice', user: cliUser('alice'), deviceName: 'mbp', tokenPrefix: 'tmcli_xxx', createdAt: now, lastUsedAt: now, revokedAt: null } satisfies CliSessionRecord;
  },
  async validateAgentToken(raw) {
    return raw === BOX ? { user: cliUser('alice'), instanceId: 'i-a1' } : null;
  },
  createSession: async () => { throw new Error('unused'); },
  findSessionById: async () => null,
  touchSession: async () => {},
  revokeSession: async () => {},
  listBoxes: async () => [],
  listProjects: async () => [],
  listDevices: async () => [],
  revokeDevice: async () => false,
};

const KIMI = 'accounts/fireworks/models/kimi-k3';
const GLM = 'accounts/fireworks/models/glm-5p3';
const choices: Record<string, BackendChoice[]> = {
  claude: [
    { id: null, label: 'Default', models: [{ id: 'opus', label: 'Opus 5.5' }, { id: 'sonnet', label: 'Sonnet 5.5' }] },
    { id: 'fireworks', label: 'Fireworks', models: [{ id: KIMI, label: 'Kimi K3', context: 1048576 }, { id: GLM, label: 'GLM 5.3' }] },
  ],
  'codex-chat': [{ id: null, label: 'Default', models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['low', 'high'] }] }],
};

const asked: string[] = [];
const deps: CliModels = {
  async choices(user) {
    asked.push(`choices:${user.id}`);
    return choices;
  },
  async askOn(user, boxId) {
    asked.push(`ask:${user.id}:${boxId}`);
    if (boxId === 'i-a1') {
      return {
        box: 'alice-box', modelChoice: true, fireworks: [{ id: KIMI, label: 'Kimi K3' }], fireworksRefusal: null,
        codex: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['low', 'high'] }], codexDefault: 'gpt-6.2-sol', codexRefusal: null,
      };
    }
    if (boxId === 'i-a2') {
      return {
        box: 'alice-2', modelChoice: true, fireworks: [], fireworksRefusal: 'asks on Fireworks are not on for you on alice-2 yet (flag ask-fireworks-enabled)',
        codex: [], codexDefault: null, codexRefusal: "alice-2's agent cannot run an ask on Codex yet (it lacks ask-codex-v1); update the box (`termag box update alice-2`), or ask on a Claude model (--model opus|sonnet|haiku)",
      };
    }
    return null;
  },
};

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/cli/v1', cliApiRouter({ store, codes: new AuthCodeStore(), models: deps, now: () => now }));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/cli/v1`;
});
afterAll(() => { server.close(); });

const get = (path: string, token: string | null = DEVICE) =>
  fetch(`${base}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

describe('GET /models', () => {
  it('answers the web pickers\' list for the person, each model with the --model it takes', async () => {
    const res = await get('/models');
    expect(res.status).toBe(200);
    const body = await res.json() as { providers: Record<string, Array<{ id: string | null; models: Array<{ id: string; arg: string; efforts?: string[] }> }>>; ask?: unknown };
    expect(body.ask).toBeUndefined();
    expect(body.providers.claude[0].models.map(m => m.arg)).toEqual(['opus', 'sonnet']);
    expect(body.providers.claude[1].models.map(m => m.arg)).toEqual(['fireworks:kimi-k3', 'fireworks:glm-5p3']);
    expect(body.providers['codex-chat'][0].models[0]).toMatchObject({ arg: 'codex:gpt-6.2-sol', efforts: ['low', 'high'] });
    // What --effort takes for each: Claude's five levels, none on Fireworks, a GPT model's own.
    expect(body.providers.claude[0].models[0].efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(body.providers.claude[1].models[0].efforts).toEqual([]);
  });

  it('a box credential reads it as its owner', async () => {
    asked.length = 0;
    expect((await get('/models', BOX)).status).toBe(200);
    expect(asked).toEqual(['choices:alice']);
  });

  it('?box= adds what an ask on that box may run on', async () => {
    const res = await get('/models?box=i-a1');
    expect(res.status).toBe(200);
    expect((await res.json() as { ask: unknown }).ask).toEqual({
      box: 'alice-box', modelChoice: true, fireworks: [{ id: KIMI, label: 'Kimi K3', arg: 'fireworks:kimi-k3' }], fireworksRefusal: null,
      // Codex's GPT models an ask there may run on, as --model codex:<id> takes them, with their efforts and what bare codex runs.
      codex: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', arg: 'codex:gpt-6.2-sol', efforts: ['low', 'high'] }], codexDefault: 'gpt-6.2-sol', codexRefusal: null,
    });
  });

  it('says why an ask there cannot run on Fireworks', async () => {
    const body = await (await get('/models?box=i-a2')).json() as { ask: { fireworks: unknown[]; fireworksRefusal: string } };
    expect(body.ask.fireworks).toEqual([]);
    expect(body.ask.fireworksRefusal).toMatch(/ask-fireworks-enabled/);
  });

  it('says why an ask there cannot run on Codex', async () => {
    const body = await (await get('/models?box=i-a2')).json() as { ask: { codex: unknown[]; codexDefault: string | null; codexRefusal: string } };
    expect(body.ask.codex).toEqual([]);
    expect(body.ask.codexDefault).toBeNull();
    expect(body.ask.codexRefusal).toMatch(/lacks ask-codex-v1/);
  });

  it('a box that is not theirs is 404, a malformed one 400, and no credential 401', async () => {
    expect((await get('/models?box=i-bob')).status).toBe(404);
    expect((await get('/models?box=..%2Fx')).status).toBe(400);
    expect((await get('/models', null)).status).toBe(401);
  });
});

describe('cliModelArg', () => {
  const m = (id: string) => ({ id, label: id });
  it('a tier is itself, Codex is codex:<id>, Fireworks its last segment', () => {
    expect(cliModelArg('claude-chat', null, m('haiku'), [])).toBe('haiku');
    expect(cliModelArg('codex-chat', null, m('gpt-6-luna'), [])).toBe('codex:gpt-6-luna');
    expect(cliModelArg('pi', 'fireworks', m(KIMI), [m(KIMI)])).toBe('fireworks:kimi-k3');
  });

  it('Nexus Auto is fireworks:auto', () => {
    const auto = { id: 'auto', label: 'Fireworks Auto', kind: 'auto' as const };
    expect(cliModelArg('claude-chat', 'fireworks', auto, [auto])).toBe('fireworks:auto');
  });

  it('a Fireworks short name another listed model shares is the full id', () => {
    const other = 'accounts/acme/models/kimi-k3';
    expect(cliModelArg('claude', 'fireworks', m(KIMI), [m(KIMI), m(other)])).toBe(`fireworks:${KIMI}`);
  });
});
