/**
 * What a new ask thread starts on when a chat asked it: the asking
 * chat's effective model (askChat.ts parentChatModelOf), and whether the target can run it (askService.ts
 * inheritedAskModel); and the Codex ask model (askModel.ts). The precedence end to end is in askService.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';

const { findFirst } = vi.hoisted(() => ({ findFirst: vi.fn() }));
vi.mock('../db', () => ({ prisma: { workflow: { findFirst } } }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), boolVariation: vi.fn(async () => true), stringVariation: vi.fn(async () => ''), flagSourceEnabled: vi.fn(() => true) }));

import { askTurnChoice, parentChatModelOf, projectAskChoice } from './askChat';
import { defaultAskModel, inheritedAskModel, type InheritFacts } from './askService';
import { askChoiceOf, askCodexRefusal, askModelOf, isCodexAskModel, parseAskModel, resolveCodexAskModel } from './askModel';
import { getCodexBedrockConfig } from './codexChatModel';

const CODEX_ENV = {
  CODEX_BEDROCK_MODELS: 'gpt-6.2-sol=us.openai.gpt-6.2-sol,gpt-6.2-astra=us.openai.gpt-6.2-astra',
  CODEX_GATEWAY_URL: 'https://gateway.example.test/openai/v1',
  CODEX_DEFAULT_MODEL: 'gpt-6.2-sol',
} as NodeJS.ProcessEnv;
const CODEX_CAPS = ['ask-chat-v1', 'ask-model-v1', 'chat-codex-v2', 'ask-codex-v1'];
const row = (over: Partial<Parameters<typeof parentChatModelOf>[0] & object> = {}) => ({ provider: 'claude-chat', backend: null, model: null, askChat: false, ownerOnGateway: false, ...over });

describe('parentChatModelOf: the asking chat\'s effective model, as its picker shows it', () => {
  it('a Claude chat\'s tier, or Sonnet when it picked none; an ask\'s own chat with none is on the box\'s default tier', () => {
    expect(parentChatModelOf(row({ model: 'haiku' }), {})).toEqual({ model: 'haiku', label: 'Claude' });
    expect(parentChatModelOf(row(), {})).toEqual({ model: 'sonnet', label: 'Claude' });
    expect(parentChatModelOf(row({ askChat: true, ownerOnGateway: true }), {
      CLAUDE_GATEWAY_URL: 'https://gw.example.test', CLAUDE_BEDROCK_REGION: 'us-east-2', CLAUDE_DEFAULT_MODEL: 'opus',
      CLAUDE_BEDROCK_MODELS: 'opus=us.anthropic.claude-opus-5-5,sonnet=us.anthropic.claude-sonnet-5-5,haiku=us.anthropic.claude-haiku-4-5',
    } as NodeJS.ProcessEnv)).toMatchObject({ model: 'opus' });
  });

  it('a Fireworks chat\'s model, or the Fireworks default', () => {
    expect(parentChatModelOf(row({ backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' }), {})).toMatchObject({ model: 'fireworks:accounts/fireworks/models/kimi-k3' });
    expect(parentChatModelOf(row({ backend: 'fireworks' }), {})).toMatchObject({ model: 'fireworks' });
  });

  it('keeps Vercel for a first ask, existing ask rows, and asks from a Vercel chat', async () => {
    const vercel = { backend: 'vercel', model: 'meta/muse-ember' };
    findFirst.mockResolvedValueOnce(row(vercel)).mockResolvedValueOnce(row({ ...vercel, askChat: true }));
    expect(await projectAskChoice('project')).toEqual(vercel);
    expect(await askTurnChoice('thread', null)).toMatchObject({ choice: vercel, stored: vercel });
    expect(parentChatModelOf(row(vercel), {})).toEqual({ model: 'vercel:meta/muse-ember', label: 'Vercel AI Gateway' });
  });

  it('never starts an ask on Self-hosted: main\'s GLM row leaves it on the box\'s default', async () => {
    // An ask's chat can never run on Self-hosted (routes/chat.ts turnTarget refuses it), so copying main's stored
    // choice onto a new thread (projectAskChoice) would refuse every send with selfhost-unavailable. It falls back
    // to no choice, the box's default, as a Codex row does; an existing ask row on it reads the same way.
    const selfhost = { provider: 'pi-chat', backend: 'selfhost', model: 'glm-5.3-flash' };
    findFirst.mockResolvedValueOnce(row(selfhost)).mockResolvedValueOnce(row({ ...selfhost, askChat: true }));
    expect(await projectAskChoice('project')).toBeNull();
    expect(await askTurnChoice('thread', null)).toMatchObject({ choice: null, stored: null });
  });

  it('a Codex chat\'s GPT model, or Codex\'s default; none set up on this termag is unsupported, with why', () => {
    expect(parentChatModelOf(row({ provider: 'codex-chat', model: 'gpt-6.2-astra' }), CODEX_ENV)).toEqual({ model: 'codex:gpt-6.2-astra', label: 'Codex' });
    expect(parentChatModelOf(row({ provider: 'codex-chat' }), CODEX_ENV)).toMatchObject({ model: 'codex:gpt-6.2-sol' });
    expect(parentChatModelOf(row({ provider: 'codex-chat', model: 'gpt-6.2-astra' }), {})).toMatchObject({ model: null, unsupported: expect.stringContaining('no GPT models') });
  });

  it('a Codex chat on Vercel AI Gateway is unsupported, never the Bedrock default its qualified id would look like', () => {
    // The chat stores 'deepseek/deepseek-v4-pro' as its model; storedCodexModel sees no Bedrock model, and the
    // Bedrock default (configured here) must not become the ask's inherited model.
    expect(parentChatModelOf(row({ provider: 'codex-chat', model: 'deepseek/deepseek-v4-pro' }), CODEX_ENV))
      .toEqual({ model: null, label: 'Codex on Vercel AI Gateway', unsupported: "the asking chat runs on Codex on Vercel AI Gateway, which an ask can't run" });
    // Nor with no Bedrock models set up: the reason is the Vercel route, not a missing Codex setup.
    expect(parentChatModelOf(row({ provider: 'codex-chat', model: 'deepseek/deepseek-v4-pro' }), {}))
      .toMatchObject({ model: null, unsupported: expect.stringContaining('Vercel AI Gateway') });
  });

  it('a chat on an engine an ask can\'t run is unsupported; a session that is no chat (a pane) inherits nothing', () => {
    expect(parentChatModelOf(row({ provider: 'cursor-chat' }), {})).toMatchObject({ model: null, unsupported: expect.stringContaining("which an ask can't run") });
    expect(parentChatModelOf(row({ provider: 'claude' }), {})).toBeNull();
    expect(parentChatModelOf(null)).toBeNull();
  });
});

describe('the Codex ask model', () => {
  it('parses codex and codex:<id>, round-trips through a chat\'s choice, and resolves against this termag\'s GPT models', () => {
    expect(parseAskModel('codex:gpt-6.2-sol')).toEqual({ ok: true, model: 'codex:gpt-6.2-sol' });
    expect(parseAskModel('codex')).toEqual({ ok: true, model: 'codex' });
    for (const bad of ['codex:', 'codex:GPT', 'codex:a b', 'codex:$(x)']) expect(parseAskModel(bad).ok).toBe(false);
    expect(askChoiceOf('codex:gpt-6.2-sol')).toEqual({ backend: 'codex', model: 'gpt-6.2-sol' });
    expect(askModelOf({ backend: 'codex', model: 'gpt-6.2-sol' })).toBe('codex:gpt-6.2-sol');
    expect(askModelOf({ backend: 'codex', model: null })).toBe('codex');
    expect(isCodexAskModel('codex:x')).toBe(true);
    expect(isCodexAskModel('opus')).toBe(false);
    const config = getCodexBedrockConfig(CODEX_ENV);
    expect(resolveCodexAskModel('codex', config)).toMatchObject({ ok: true, model: 'codex:gpt-6.2-sol', profile: 'us.openai.gpt-6.2-sol', gatewayUrl: 'https://gateway.example.test/openai/v1' });
    expect(resolveCodexAskModel('codex:gpt-6-luna', config)).toEqual({ ok: false, error: expect.stringContaining('codex:gpt-6.2-astra, codex:gpt-6.2-sol') });
    expect(resolveCodexAskModel('codex:gpt-6.2-sol', null)).toEqual({ ok: false, error: expect.stringContaining('CODEX_BEDROCK_MODELS') });
  });

  it('uses the same configured Ergo profile for an ask and keeps bare Codex on Sol', () => {
    const env = { ...CODEX_ENV, CODEX_BEDROCK_MODELS: `${CODEX_ENV.CODEX_BEDROCK_MODELS},ergo-1.0=us.amazon.ergo-1.0` };
    const config = getCodexBedrockConfig(env);
    expect(parentChatModelOf(row({ provider: 'codex-chat', model: 'ergo-1.0' }), env)).toMatchObject({ model: 'codex:ergo-1.0' });
    expect(resolveCodexAskModel('codex:ergo-1.0', config)).toMatchObject({ ok: true, profile: 'us.amazon.ergo-1.0' });
    expect(resolveCodexAskModel('codex', config)).toMatchObject({ ok: true, model: 'codex:gpt-6.2-sol' });
  });

  it('askCodexRefusal: the flags, a mode below Full access, and an older agent (naming what it lacks) each refuse with the way on', () => {
    const ok = { box: 'devbox', modelChoiceOn: true, codexOn: true, caps: CODEX_CAPS, capped: null };
    expect(askCodexRefusal(ok)).toBeNull();
    expect(askCodexRefusal({ ...ok, caps: null })).toBeNull();
    expect(askCodexRefusal({ ...ok, modelChoiceOn: false })).toContain('ask-model-choice-enabled');
    expect(askCodexRefusal({ ...ok, codexOn: false })).toContain('chat-codex-enabled');
    expect(askCodexRefusal({ ...ok, capped: 'auto' })).toContain('only with Full access');
    expect(askCodexRefusal({ ...ok, caps: ['ask-chat-v1', 'ask-model-v1', 'chat-codex-v2'] })).toBe(
      "devbox's agent cannot run an ask on Codex yet (it lacks ask-codex-v1); update the box (`termag box update devbox`), or ask on a Claude model (--model opus|sonnet|haiku)",
    );
  });
});

describe('inheritedAskModel: the chat\'s model only where the target can run it, else the ask as before, saying why', () => {
  const facts = (over: Partial<InheritFacts> = {}): InheritFacts => ({
    box: 'devbox', project: 'api', honours: true, modelOn: true, connected: true,
    fireworksRefusal: async () => null, fireworksKeyRefusal: async () => null, codexRefusal: async () => null,
    codexConfig: async () => getCodexBedrockConfig(CODEX_ENV),
    vercelRefusal: async () => null, fireworksModels: async () => null, ...over,
  });

  it('a Claude tier wherever a --model applies', async () => {
    expect(await inheritedAskModel({ model: 'haiku', label: 'Claude' }, facts())).toEqual({ model: 'haiku', note: null });
    expect(await inheritedAskModel({ model: 'haiku', label: 'Claude' }, facts({ connected: false }))).toEqual({ model: 'haiku', note: null });
    expect(await inheritedAskModel({ model: 'haiku', label: 'Claude' }, facts({ honours: false, modelOn: false }))).toEqual({ model: null, note: expect.stringContaining('ask-model-choice-enabled') });
    expect(await inheritedAskModel({ model: 'haiku', label: 'Claude' }, facts({ honours: false }))).toEqual({ model: null, note: expect.stringContaining('predates --model') });
  });

  it('inherits Vercel only when the target can run the selected model', async () => {
    const parent = { model: 'vercel:meta/muse-ember' as const, label: 'Vercel AI Gateway' };
    expect(await inheritedAskModel(parent, facts())).toEqual({ model: parent.model, note: null });
    expect(await inheritedAskModel(parent, facts({ vercelRefusal: async () => 'Add your Vercel API key' })))
      .toMatchObject({ model: null, note: expect.stringContaining('Add your Vercel API key') });
  });

  it('Codex on a box that runs it; an older agent, the flag off or a box not connected yet starts as before, with the reason', async () => {
    vi.stubEnv('CODEX_BEDROCK_MODELS', CODEX_ENV.CODEX_BEDROCK_MODELS!);
    vi.stubEnv('CODEX_GATEWAY_URL', CODEX_ENV.CODEX_GATEWAY_URL!);
    try {
      const codex = { model: 'codex:gpt-6.2-astra' as const, label: 'Codex' };
      expect(await inheritedAskModel(codex, facts())).toEqual({ model: 'codex:gpt-6.2-astra', note: null });
      const old = await inheritedAskModel(codex, facts({ codexRefusal: async () => "devbox's agent cannot run an ask on Codex yet (it lacks ask-codex-v1)" }));
      expect(old).toEqual({ model: null, note: "this new thread does not start on the asking chat's model (codex:gpt-6.2-astra): devbox's agent cannot run an ask on Codex yet (it lacks ask-codex-v1); it starts on api's model, or devbox's default" });
      expect((await inheritedAskModel(codex, facts({ connected: false })))?.note).toContain('not connected');
      expect((await inheritedAskModel({ model: 'codex:gpt-6-luna', label: 'Codex' }, facts()))?.note).toContain('is not one of');
    } finally { vi.unstubAllEnvs(); }
  });

  it('Fireworks only while the gateway would take the asker\'s key; the note names what the thread starts on instead', async () => {
    const LISTED = { models: [{ id: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3', context: null }], defaultModel: 'accounts/fireworks/models/kimi-k3', fastModel: 'accounts/fireworks/models/kimi-k3' };
    const kimi = { model: 'fireworks:kimi-k3' as const, label: 'Claude' };
    expect(await inheritedAskModel(kimi, facts({ fireworksModels: async () => LISTED }))).toEqual({ model: 'fireworks:accounts/fireworks/models/kimi-k3', note: null });
    const refused = await inheritedAskModel(kimi, facts({ fireworksModels: async () => LISTED, fireworksKeyRefusal: async () => 'Fireworks rejected your Fireworks API key.' }));
    expect(refused).toEqual({ model: null, note: "this new thread does not start on the asking chat's model (fireworks:kimi-k3): Fireworks rejected your Fireworks API key.; it starts on api's model, or devbox's default" });
    const cursor = { model: null, label: 'Cursor', unsupported: "the asking chat runs on Cursor, which an ask can't run" };
    expect((await inheritedAskModel(cursor, facts(), "termag's default for your asks (opus)"))?.note).toMatch(/runs on Cursor.*; it starts on termag's default for your asks \(opus\)$/);
  });

  it('an engine an ask can\'t run is said; no chat is nothing to inherit', async () => {
    expect(await inheritedAskModel({ model: null, label: 'Cursor', unsupported: "the asking chat runs on Cursor, which an ask can't run" }, facts())).toEqual({ model: null, note: expect.stringContaining('runs on Cursor') });
    expect(await inheritedAskModel(null, facts())).toBeNull();
  });
});

describe("defaultAskModel: termag's default for asks (ask-default-model), where the target can run it, else the ask as before", () => {
  const GLM_FLASH = 'accounts/fireworks/models/glm-5p3-flash';
  const LISTED = { models: [{ id: GLM_FLASH, label: 'GLM 5.3 Flash', context: null }], defaultModel: GLM_FLASH, fastModel: GLM_FLASH };
  const facts = (over: Partial<InheritFacts> = {}): InheritFacts => ({
    box: 'devbox', project: 'api', honours: true, modelOn: true, connected: true,
    fireworksRefusal: async () => null, fireworksKeyRefusal: async () => null, codexRefusal: async () => null, vercelRefusal: async () => null, fireworksModels: async () => LISTED, ...over,
  });

  it('empty (the fallback) is no default', async () => {
    expect(await defaultAskModel('', facts(), null)).toBeNull();
    expect(await defaultAskModel('  ', facts(), null)).toBeNull();
  });

  it('a Fireworks model, bare or named, resolved against the asker\'s list on the box', async () => {
    expect(await defaultAskModel('fireworks', facts(), null)).toEqual({ model: `fireworks:${GLM_FLASH}`, note: null });
    expect(await defaultAskModel('fireworks:glm-5p3-flash', facts(), null)).toEqual({ model: `fireworks:${GLM_FLASH}`, note: null });
    expect(await defaultAskModel('fireworks:kimi-k3', facts(), null)).toEqual({ model: null, note: expect.stringContaining('kimi-k3 is not one of your Fireworks models on devbox') });
  });

  it('a Claude tier, so the flag can also hold people on Claude (or move them back)', async () => {
    expect(await defaultAskModel('opus', facts(), null)).toEqual({ model: 'opus', note: null });
    expect(await defaultAskModel('haiku', facts({ connected: false }), null)).toEqual({ model: 'haiku', note: null });
  });

  it('a Vercel AI Gateway model, where the box and the owner\'s key take it', async () => {
    expect(await defaultAskModel('vercel:meta/muse-ember', facts(), null)).toEqual({ model: 'vercel:meta/muse-ember', note: null });
    expect(await defaultAskModel('vercel:meta/muse-ember', facts({ vercelRefusal: async () => 'Add your Vercel key' }), null))
      .toMatchObject({ model: null, note: expect.stringContaining('Add your Vercel key') });
    expect((await defaultAskModel('vercel:meta/muse-ember', facts({ connected: false }), null))?.note).toContain('devbox is not connected');
  });

  it('one the box can\'t run starts the ask as before, saying why: never a refusal', async () => {
    const off = await defaultAskModel('fireworks', facts({ fireworksRefusal: async () => 'running an ask on Fireworks is not on for you (flag ask-fireworks-enabled)' }), null);
    expect(off).toEqual({
      model: null,
      note: "this new thread does not start on termag's default for your asks (fireworks, flag ask-default-model): running an ask on Fireworks is not on for you (flag ask-fireworks-enabled); it starts as it would without one",
    });
    expect((await defaultAskModel('fireworks', facts({ connected: false }), null))?.note).toContain('devbox is not connected');
    // The gateway would refuse the asker's calls (a key it requires and they have none, or one Fireworks rejected).
    const keyless = await defaultAskModel('fireworks', facts({ fireworksKeyRefusal: async () => 'Add your Fireworks API key in termag Settings (Credentials on your boxes) to use Fireworks through the termag gateway.' }), null);
    expect(keyless).toEqual({ model: null, note: expect.stringContaining(': Add your Fireworks API key in termag Settings') });
    expect((await defaultAskModel('sonnet', facts({ honours: false, modelOn: false }), null))?.note).toContain('ask-model-choice-enabled');
  });

  it('an --effort the default model takes none of keeps the ask off it', async () => {
    expect(await defaultAskModel('fireworks', facts(), 'high')).toEqual({ model: null, note: expect.stringContaining('it takes no --effort high') });
    expect(await defaultAskModel('fireworks', facts(), 'default')).toMatchObject({ model: `fireworks:${GLM_FLASH}` });
    expect(await defaultAskModel('opus', facts(), 'high')).toEqual({ model: 'opus', note: null });
  });

  it('a value that is no ask model is not applied, and logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const bad of ['gpt-6', 'fireworks:$(x)', 'Opus 5.5']) {
        expect(await defaultAskModel(bad, facts(), null)).toEqual({ model: null, note: expect.stringContaining('is not a model an ask takes') });
      }
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('ask-default-model serves "gpt-6"'));
    } finally { warn.mockRestore(); }
  });
});
