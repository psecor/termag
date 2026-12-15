// `termag models <box>`'s Codex facts (routes/cliModelsPrisma.ts askOn): the GPT models an ask there may run on, read
// for the person and the box with POST /ask's own check (services/askModel.ts askCodexRefusal), or why none.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({ instance: { findFirst: vi.fn() } }));
vi.mock('../db', () => ({ prisma }));
const caps = vi.hoisted(() => ({ list: [] as string[] | null }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => (caps.list ? { capabilities: caps.list, helloReceived: true } : null)),
}));
const ld = vi.hoisted(() => ({ on: new Set<string>(), boxes: [] as unknown[] }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async (key: string, _user: unknown, _fallback: boolean, box?: unknown) => { ld.boxes.push([key, box]); return ld.on.has(key); }),
}));
vi.mock('../services/fireworksFlag', () => ({ fireworksModelsForBox: vi.fn(async () => null), fireworksOfferedTo: vi.fn(async () => null) }));
vi.mock('./cliLifecyclePrisma', () => ({
  fullUser: vi.fn(async () => ({ id: 'alice', googleEmail: 'a@example.com', displayName: 'A', unixUsername: 'alice' })),
}));

import { prismaCliModels } from './cliModelsPrisma';

const BOX = { id: 'i-a1', name: 'alice-box', kind: 'owned' };
const CODEX_CAPS = ['ask-v1', 'ask-chat-v1', 'ask-model-v1', 'chat-codex-v2', 'ask-codex-v1'];
const user = { id: 'alice' } as never;

beforeEach(() => {
  prisma.instance.findFirst.mockResolvedValue(BOX);
  caps.list = CODEX_CAPS;
  ld.on = new Set(['ask-model-choice-enabled', 'chat-codex-enabled', 'chat-codex-astra-enabled']);
  ld.boxes = [];
  vi.stubEnv('CODEX_BEDROCK_MODELS', 'gpt-6.2-sol=us.openai.gpt-6.2-sol,gpt-6.2-astra=us.openai.gpt-6.2-astra');
  vi.stubEnv('CODEX_GATEWAY_URL', 'https://gateway.example.test/openai/v1');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('termag models <box>: an ask on Codex there', () => {
  it("lists this termag's GPT models, their efforts and the default, with chat-codex-enabled read for the box", async () => {
    const ask = await prismaCliModels.askOn(user, 'i-a1');
    expect(ask?.codexRefusal).toBeNull();
    expect(ask?.codex.map(m => m.id)).toEqual(['gpt-6.2-astra', 'gpt-6.2-sol']);
    expect(ask?.codex[0].efforts?.length).toBeGreaterThan(0);
    expect(ask?.codexDefault).toBe('gpt-6.2-sol');
    expect(ld.boxes).toContainEqual(['chat-codex-enabled', BOX]);
  });

  it('lists none, with the reason POST /ask would give: the flag, an old agent, or no GPT models', async () => {
    ld.on.delete('chat-codex-enabled');
    expect(await prismaCliModels.askOn(user, 'i-a1')).toMatchObject({ codex: [], codexDefault: null, codexRefusal: expect.stringContaining('chat-codex-enabled') });
    ld.on.add('chat-codex-enabled');
    caps.list = CODEX_CAPS.filter(c => c !== 'ask-codex-v1');
    expect(await prismaCliModels.askOn(user, 'i-a1')).toMatchObject({ codex: [], codexRefusal: expect.stringContaining('lacks ask-codex-v1') });
    caps.list = CODEX_CAPS;
    vi.stubEnv('CODEX_BEDROCK_MODELS', '');
    expect(await prismaCliModels.askOn(user, 'i-a1')).toMatchObject({ codex: [], codexRefusal: expect.stringContaining('CODEX_BEDROCK_MODELS') });
  });

  it('hides Astra from both lists and falls back to Sol when Astra was the default', async () => {
    ld.on.delete('chat-codex-astra-enabled');
    vi.stubEnv('CODEX_DEFAULT_MODEL', 'gpt-6.2-astra');
    const choices = await prismaCliModels.choices(user);
    expect(choices['codex-chat'][0].models.map(m => m.id)).toEqual(['gpt-6.2-sol']);
    const ask = await prismaCliModels.askOn(user, 'i-a1');
    expect(ask?.codex.map(m => m.id)).toEqual(['gpt-6.2-sol']);
    expect(ask?.codexDefault).toBe('gpt-6.2-sol');
  });

  it('a box not connected yet lists them, as POST /ask lets a queued ask through', async () => {
    caps.list = null;
    expect((await prismaCliModels.askOn(user, 'i-a1'))?.codex).toHaveLength(2);
  });
});
