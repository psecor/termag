import { describe, expect, it } from 'vitest';
import {
  CHAT_MODELS, chatAgentName, chatNoticeAgentName, chatEffortFor, chatModelEffortLevels, chatModelTakesEffort, chatModelTakesImages, isCodexModel, staleCodexPick, withOwnCodexModel, noRepoCreateFields, chatModelFromWire, chatModelLabel, chatModelOptions, chatModelWire, chatModelTakesFiles, chatAttachmentsRefusal, chatModelTakesPdfs, claudeModelForCreate, isChatModel, parseChatModelId, modelFamily, newChatCreateFields, repoListView, repoTriggerLabel, REPO_EMPTY, REPO_LOAD_ERROR, REPO_LOAD_ERROR_NO_PASTE, withOwnSelfhostModel,
} from './composer';
import { catalogFromWire, degradedCatalog, type RepoPick } from '../utils/repoPick';
import { modelPickerLabel, modelSections } from './ModelPicker';

const listed: RepoPick = { kind: 'listed', fullName: 'acme/web', defaultBranch: 'main' };

describe('new chat model and repository', () => {
  it('offers the three Claude tiers termag accepts, and no Auto', () => {
    expect(CHAT_MODELS.map(m => m.id)).toEqual(['opus', 'sonnet', 'haiku']);
    expect(CHAT_MODELS.map(m => m.label)).toEqual(['Opus 5.5', 'Sonnet 5.5', 'Haiku 4.5']);
    expect(claudeModelForCreate('sonnet')).toBe('sonnet');
    expect(claudeModelForCreate('opus')).toBe('opus');
  });

  it('builds a start from a listed repository and the chosen model', () => {
    expect(newChatCreateFields(listed, 'haiku')).toEqual({
      repoUrl: 'https://github.com/acme/web.git',
      defaultBranch: 'main',
      claudeModel: 'haiku',
    });
    expect(newChatCreateFields(listed, 'sonnet')).toMatchObject({ claudeModel: 'sonnet' });
    expect(repoTriggerLabel(listed)).toBe('acme/web');
  });

  it('offers self-hosted GLM under Self-hosted and starts it on Pi', () => {
    const model = 'selfhost:glm-5.3-flash';
    // The backend's catalog marks GLM text-only (services/modelChoices.ts): the picker carries that answer.
    const options = chatModelOptions([], [], [], 'codex', [{ id: 'glm-5.3-flash', label: 'GLM 5.3 Flash', imageInput: false }]);
    expect(modelSections(options).at(-1)).toMatchObject({
      heading: 'Self-hosted · Pi', items: [{ id: model, label: 'GLM 5.3 Flash' }],
    });
    expect(options.find(o => o.id === model)).toMatchObject({ imageInput: false });
    expect(chatModelTakesImages(model, options)).toBe(false);
    // Even a catalog without the flag is still GLM, text only: a pick the menu no longer lists offers no images.
    expect(chatModelTakesImages(model, chatModelOptions([], [], [], 'codex', [{ id: 'glm-5.3-flash', label: 'GLM 5.3 Flash' }]))).toBe(false);
    expect(chatModelTakesImages(model, [])).toBe(false);
    expect(newChatCreateFields(listed, model)).toMatchObject({
      provider: 'pi-chat', backend: 'selfhost', model: 'glm-5.3-flash',
    });
    expect(chatModelWire(model)).toEqual({ backend: 'selfhost', model: 'glm-5.3-flash' });
    expect(chatModelFromWire('glm-5.3-flash', 'selfhost')).toBe(model);
    // A saved pick (a worktree's first send, a reload) restores it: the same test the picker uses.
    expect(isChatModel(model)).toBe(true);
    expect(parseChatModelId(model)).toBe(model);
    // Text only: the composer offers no files, PDFs or images, rather than accepting them and refusing the send.
    expect(chatModelTakesFiles(model)).toBe(false);
    expect(chatModelTakesPdfs(model)).toBe(false);
    expect(chatAttachmentsRefusal(model, { images: [{ mediaType: 'image/png' }] })).toMatch(/text messages/);
    // A chat on GLM keeps its row even where the backend no longer offers it.
    expect(withOwnSelfhostModel([], model)).toEqual([{ id: model, label: 'GLM 5.3 Flash', selfhost: true, imageInput: false }]);
    expect(withOwnSelfhostModel(options, model)).toBe(options);
  });

  it('accepts a pasted GitHub URL and refuses anything that is not a repository', () => {
    const pasted: RepoPick = { kind: 'pasted', url: 'https://github.com/acme/other' };
    expect(newChatCreateFields(pasted, 'opus')).toEqual({
      repoUrl: 'https://github.com/acme/other',
      defaultBranch: null,
      claudeModel: 'opus',
    });
    expect(repoTriggerLabel(pasted)).toBe('acme/other');
    expect(newChatCreateFields({ kind: 'pasted', url: 'not a url' }, 'opus')).toBeNull();
    expect(newChatCreateFields({ kind: 'empty' }, 'opus')).toBeNull();
    expect(newChatCreateFields({ kind: 'starter', templateId: 'x', url: 'https://github.com/acme/web' }, 'opus')).toBeNull();
  });
});

describe('repository list states', () => {
  const row = { fullName: 'acme/web', defaultBranch: 'main' };
  const group = { owner: 'acme', kind: 'user', status: 'ok', repos: [row] };

  it('is loading until a catalog arrives, then ready', () => {
    expect(repoListView(null)).toEqual({ kind: 'loading' });
    expect(repoListView(catalogFromWire({ status: 'ok', groups: [group] }))).toEqual({ kind: 'ready' });
  });

  it('says when the list failed or the account has no repositories', () => {
    expect(repoListView(degradedCatalog())).toEqual({ kind: 'error', text: REPO_LOAD_ERROR });
    expect(repoListView(catalogFromWire({ status: 'ok', groups: [] }))).toEqual({ kind: 'empty' });
    expect(REPO_EMPTY).toMatch(/Paste a URL/);
    const reconnect = catalogFromWire({ status: 'reconnect', reconnect: { sentence: 'Reconnect GitHub in Settings' } });
    expect(repoListView(reconnect)).toEqual({ kind: 'error', text: 'Reconnect GitHub in Settings' });
  });

  it('offers no paste where there is no paste field', () => {
    expect(repoListView(degradedCatalog(), false)).toEqual({ kind: 'error', text: REPO_LOAD_ERROR_NO_PASTE });
    expect(REPO_LOAD_ERROR_NO_PASTE).not.toMatch(/Paste/);
    const reconnect = catalogFromWire({ status: 'reconnect', reconnect: { sentence: 'Reconnect GitHub in Settings' } });
    expect(repoListView(reconnect, false)).toEqual({ kind: 'error', text: 'Reconnect GitHub in Settings' });
  });
});

describe('Fireworks models in the chat picker', () => {
  const KIMI = 'accounts/fireworks/models/kimi-k3';
  const id = `fireworks:${KIMI}`;

  it('sends a Fireworks pick as its model and backend, and a tier as itself', () => {
    expect(chatModelWire(id)).toEqual({ model: KIMI, backend: 'fireworks' });
    expect(chatModelTakesPdfs(id)).toBe(false);
    expect(chatModelTakesPdfs('sonnet')).toBe(true);
    expect(chatModelTakesPdfs(null)).toBe(true);
    expect(chatModelWire('sonnet')).toEqual({ model: 'sonnet' });
  });

  it("reads a history's model and backend, and nothing it cannot show", () => {
    expect(chatModelFromWire(KIMI, 'fireworks')).toBe(id);
    expect(chatModelFromWire('haiku')).toBe('haiku');
    // A Fireworks chat whose model is unknown is still on Fireworks, not on a Claude tier.
    expect(chatModelFromWire('haiku', 'fireworks')).toBe('fireworks:');
    expect(chatModelFromWire(null, 'fireworks')).toBe('fireworks:');
    expect(chatModelLabel('fireworks:')).toBe('Fireworks');
    expect(chatModelOptions([{ id: KIMI, label: 'Kimi K3' }]).some(o => o.id === 'fireworks:')).toBe(false);
    expect(parseChatModelId('fireworks:')).toBeNull();
    expect(chatModelFromWire(KIMI)).toBeNull();
    expect(parseChatModelId(id)).toBe(id);
    expect(parseChatModelId('fireworks:opus;rm')).toBeNull();
  });

  it("lists Claude's tiers, then the viewer's Fireworks models by their labels", () => {
    const options = chatModelOptions([{ id: KIMI, label: 'Kimi K3' }]);
    expect(options.map(o => o.label)).toEqual(['Opus 5.5', 'Sonnet 5.5', 'Haiku 4.5', 'Kimi K3']);
    expect(options[options.length - 1]).toEqual({ id, label: 'Kimi K3', fireworks: true });
    expect(chatModelLabel(id, options)).toBe('Kimi K3');
    expect(chatModelLabel(id)).toBe('kimi-k3');
  });

  it("keeps the viewer's Fireworks models in the flag's order", () => {
    const glmFlash = 'accounts/fireworks/models/glm-5p3-flash';
    const options = chatModelOptions([{ id: glmFlash, label: 'GLM 5.3 Flash' }, { id: KIMI, label: 'Kimi K3' }]);
    expect(options.filter(o => o.fireworks).map(o => o.label)).toEqual(['GLM 5.3 Flash', 'Kimi K3']);
  });

  it('marks a Fireworks model the flag gives imageInput: false as taking no images, and a tier as taking them', () => {
    const glm = 'accounts/fireworks/models/glm-5p3';
    const options = chatModelOptions([{ id: glm, label: 'GLM 5.3', imageInput: false }, { id: KIMI, label: 'Kimi K3' }]);
    expect(chatModelTakesImages(`fireworks:${glm}`, options)).toBe(false);
    expect(chatModelTakesImages(id, options)).toBe(true);
    // A tier, and a model the flag says nothing of, take images as before.
    expect(chatModelTakesImages('sonnet', options)).toBe(true);
    expect(chatAttachmentsRefusal(`fireworks:${glm}`, { images: [{ mediaType: 'image/png' }] }, options)).toBe(
      'This model only accepts text. Remove the images or choose a model with image support.',
    );
    expect(chatAttachmentsRefusal(id, { images: [{ mediaType: 'image/png' }] }, options)).toBeNull();
  });

  it('keeps Nexus Auto marked as a mode, with its explanation, for the picker', () => {
    const auto = 'auto';
    const options = chatModelOptions([{ id: auto, label: 'Fireworks Auto', kind: 'auto', description: 'Fireworks picks the model for each turn.' }]);
    expect(options[options.length - 1]).toEqual({
      id: `fireworks:${auto}`,
      label: 'Fireworks Auto',
      fireworks: true,
      kind: 'auto',
      description: 'Fireworks picks the model for each turn.',
    });
    expect(chatModelWire(`fireworks:${auto}`)).toEqual({ model: auto, backend: 'fireworks' });
    expect(chatModelFromWire(auto, 'fireworks')).toBe(`fireworks:${auto}`);
  });

  it('addresses the composer to the chosen model: Claude on a tier, the Fireworks model by name without its version', () => {
    const options = chatModelOptions([{ id: KIMI, label: 'Kimi K3' }]);
    expect(chatAgentName('opus', options)).toBe('Claude');
    expect(chatAgentName('haiku')).toBe('Claude');
    expect(chatAgentName(id, options)).toBe('Kimi');
    // No label: the id's last segment, still without the version.
    expect(chatAgentName(id)).toBe('kimi');
    // Not yet known, or a Fireworks chat whose model the history could not say: no name rather than a wrong one.
    expect(chatAgentName(null, options)).toBeNull();
    expect(chatAgentName('fireworks:', options)).toBeNull();
  });

  it('names a read-only turn after the model another backend runs, never "Claude" for a chat that is not', () => {
    const options = chatModelOptions([{ id: KIMI, label: 'Kimi K3' }]);
    const claude = { name: 'Claude', claudeCode: true };
    expect(chatNoticeAgentName(id, options, claude)).toBe('Kimi');
    // A Fireworks chat whose model the history could not say is still not Claude.
    expect(chatNoticeAgentName('fireworks:', options, claude)).toBe('Fireworks');
    // A Claude tier, a model not yet known, and a GPT model name as the placeholder does.
    expect(chatNoticeAgentName('sonnet', options, claude)).toBe('Claude');
    expect(chatNoticeAgentName(null, options, claude)).toBe('Claude');
    expect(chatNoticeAgentName('codex:gpt-6.2-sol', options, claude)).toBe('Codex');
    // Another engine's chat keeps its own agent, whatever its history's model.
    expect(chatNoticeAgentName('sonnet', options, { name: 'Cursor', claudeCode: false })).toBe('Cursor');
    expect(chatNoticeAgentName(id, options, { name: 'Devin', claudeCode: false })).toBe('Devin');
  });

  it("drops a model label's version for the placeholder", () => {
    expect(modelFamily('Kimi K3')).toBe('Kimi');
    expect(modelFamily('Kimi K2.5')).toBe('Kimi');
    expect(modelFamily('DeepSeek V4.1 Flash')).toBe('DeepSeek');
    expect(modelFamily('GLM 5.3')).toBe('GLM');
    expect(modelFamily('MiniMax M3')).toBe('MiniMax');
    expect(modelFamily('GLM-4.6')).toBe('GLM');
    expect(modelFamily('Qwen3 Coder')).toBe('Qwen');
    expect(modelFamily('Llama 3.3 70B Instruct')).toBe('Llama');
    // Nothing to drop, or nothing left once it is dropped: the label as it is.
    expect(modelFamily('Mixtral')).toBe('Mixtral');
    expect(modelFamily('4o')).toBe('4o');
  });

  it("starts a chat on Fireworks through its agent's backend, with no Claude tier", () => {
    const listed = { kind: 'listed', fullName: 'acme/widget', url: 'https://github.com/acme/widget.git', defaultBranch: 'main' } as never;
    expect(claudeModelForCreate(id)).toBeNull();
    expect(newChatCreateFields(listed, id)).toMatchObject({ claudeModel: null, backend: 'fireworks', model: KIMI });
    expect(newChatCreateFields(listed, 'opus')).not.toHaveProperty('backend');
  });
});

describe('effort', () => {
  it('sends a level and nothing for Default, and labels each', async () => {
    const { chatEffortWire, chatEffortLabel, isChatEffort, chatModelTakesEffort } = await import('./composer');
    expect(chatEffortWire('default')).toBeNull();
    expect(chatEffortWire('xhigh')).toBe('xhigh');
    expect(chatEffortLabel('xhigh')).toBe('Extra high');
    expect(isChatEffort('max')).toBe(true);
    expect(isChatEffort('eleven')).toBe(false);
    expect(chatModelTakesEffort('opus')).toBe(true);
    expect(chatModelTakesEffort('fireworks:accounts/fireworks/models/kimi-k3')).toBe(false);
  });
});

describe("Codex's GPT models in the chat picker", () => {
  const GPT = [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gpt-5.5', label: 'GPT-5.5', efforts: ['low', 'medium', 'high', 'xhigh'] },
  ];

  it('are offered after Claude and Fireworks, under their own heading, as codex: ids', () => {
    const options = chatModelOptions([{ id: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3' }], GPT);
    expect(options.map(o => o.id)).toEqual(['opus', 'sonnet', 'haiku', 'fireworks:accounts/fireworks/models/kimi-k3', 'codex:gpt-6.2-sol', 'codex:gpt-5.5']);
    expect(modelSections(options).map(s => [s.heading, s.items.length])).toEqual([['GPT · Codex', 2], [null, 3], ['Fireworks', 1]]);
    expect(modelSections(chatModelOptions([])).map(s => s.id)).toEqual(['claude']);
    expect(parseChatModelId('codex:gpt-5.5')).toBe('codex:gpt-5.5');
    expect(isCodexModel('codex:gpt-5.5')).toBe(true);
    expect(isCodexModel('codex:')).toBe(false);
    expect(isCodexModel('sonnet')).toBe(false);
  });

  it('staleCodexPick: a GPT or GLM pick the options no longer offer, never a Claude one', () => {
    const withCodex = chatModelOptions([], [{ id: 'gpt-5.5', label: 'GPT-5.5', efforts: ['low'] }]);
    expect(staleCodexPick('codex:gpt-5.5', withCodex)).toBe(false);
    expect(staleCodexPick('codex:gpt-5.5', chatModelOptions([]))).toBe(true);
    const withSelfhost = chatModelOptions([], [], [], 'codex', [{ id: 'glm-5.3-flash', label: 'GLM 5.3 Flash' }]);
    expect(staleCodexPick('selfhost:glm-5.3-flash', withSelfhost)).toBe(false);
    expect(staleCodexPick('selfhost:glm-5.3-flash', chatModelOptions([]))).toBe(true);
    expect(staleCodexPick('opus', chatModelOptions([]))).toBe(false);
    expect(staleCodexPick(null, chatModelOptions([]))).toBe(false);
  });

  it("withOwnCodexModel: keeps the chat's own GPT model, labelled from the catalog, where the menu offers none", () => {
    const catalog = chatModelOptions([], [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }, { id: 'gpt-5.5', label: 'GPT-5.5' }]);
    const claudeOnly = chatModelOptions([]);
    expect(withOwnCodexModel(claudeOnly, catalog, 'codex:gpt-6.2-sol').map(o => o.label)).toEqual(['Opus 5.5', 'Sonnet 5.5', 'Haiku 4.5', 'GPT-6.2 Sol']);
    expect(withOwnCodexModel(catalog, catalog, 'codex:gpt-6.2-sol')).toBe(catalog);
    expect(withOwnCodexModel(claudeOnly, catalog, 'sonnet')).toBe(claudeOnly);
    // One the catalog doesn't list (the flag off for the viewer) adds nothing.
    expect(withOwnCodexModel(claudeOnly, claudeOnly, 'codex:gpt-6.2-sol')).toBe(claudeOnly);
  });

  it("go on the wire as backend codex, and come back from a Codex chat's history", () => {
    expect(chatModelWire('codex:gpt-6.2-sol')).toEqual({ model: 'gpt-6.2-sol', backend: 'codex' });
    expect(chatModelFromWire('gpt-6.2-sol', 'codex')).toBe('codex:gpt-6.2-sol');
    expect(chatModelFromWire('bad id!', 'codex')).toBeNull();
    // Native PDFs use Claude's document input. Codex can receive file paths in the message.
    expect(chatModelTakesPdfs('codex:gpt-5.5')).toBe(false);
    expect(chatModelTakesFiles('codex:gpt-5.5')).toBe(true);
    expect(chatModelTakesFiles('sonnet')).toBe(true);
    expect(chatModelTakesFiles('fireworks:accounts/fireworks/models/kimi-k3')).toBe(true);
    expect(chatModelTakesFiles(null)).toBe(true);
  });

  it('accepts images, text files and uploaded file references on Codex and holds native PDFs', () => {
    const png = { mediaType: 'image/png' };
    const pdf = { mediaType: 'application/pdf' };
    expect(chatAttachmentsRefusal('codex:gpt-6.2-sol', { images: [png, png] })).toBeNull();
    expect(chatAttachmentsRefusal('codex:gpt-6.2-sol', { images: [] })).toBeNull();
    expect(chatAttachmentsRefusal('codex:gpt-6.2-sol', { images: [png, pdf] })).toBe('Remove the PDFs or choose a Claude model.');
    expect(chatAttachmentsRefusal('codex:gpt-6.2-sol', { images: [png], files: [{}] })).toBeNull();
    expect(chatAttachmentsRefusal('codex:gpt-6.2-sol', { images: [], boxFiles: [{}] })).toBeNull();
    // A Claude model takes them all (the box says what it can't).
    expect(chatAttachmentsRefusal('sonnet', { images: [png, pdf], files: [{}], boxFiles: [{}] })).toBeNull();
  });

  it('take an effort, only the levels the model takes, and address Codex', () => {
    const options = chatModelOptions([], GPT);
    expect(chatModelTakesEffort('codex:gpt-5.5')).toBe(true);
    expect(chatModelEffortLevels('codex:gpt-5.5', options).map(l => l.id)).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(chatModelEffortLevels('opus', options)).toHaveLength(5);
    expect(chatEffortFor('codex:gpt-5.5', 'max', options)).toBe('default');
    expect(chatEffortFor('codex:gpt-5.5', 'high', options)).toBe('high');
    expect(modelPickerLabel('codex:gpt-5.5', options, 'max')).toBe('GPT-5.5');
    expect(modelPickerLabel('codex:gpt-6.2-sol', options, 'max')).toBe('GPT-6.2 Sol · Max');
    expect(chatAgentName('codex:gpt-5.5', options)).toBe('Codex');
    expect(chatModelLabel('codex:gpt-9', options)).toBe('gpt-9');
  });

  it("start a session on codex-chat, with the model and no Claude tier or backend", () => {
    expect(noRepoCreateFields('codex:gpt-6.2-astra')).toEqual({ repoUrl: null, defaultBranch: null, claudeModel: null, provider: 'codex-chat', model: 'gpt-6.2-astra' });
    expect(newChatCreateFields({ kind: 'pasted', url: 'https://github.com/acme/web' }, 'codex:gpt-5.5')).toMatchObject({ claudeModel: null, provider: 'codex-chat', model: 'gpt-5.5' });
    expect(newChatCreateFields({ kind: 'pasted', url: 'https://github.com/acme/web' }, 'codex:gpt-5.5')).not.toHaveProperty('backend');
  });
});

describe('Vercel AI Gateway models', () => {
  it('uses Claude Code input rules for a Gateway ask, including after restoring the saved pick', () => {
    const model = 'meta/muse-ember';
    const id = `vercel:${model}`;
    expect(chatModelFromWire(model, 'vercel', 'claude')).toBe(id);
    expect(parseChatModelId(`codex:${model}`, 'claude')).toBe(id);
    expect(chatModelWire(id)).toEqual({ backend: 'vercel', model });
    expect(isCodexModel(id)).toBe(false);
    expect(chatAttachmentsRefusal(id, { images: [{ mediaType: 'image/png' }], files: [{}], boxFiles: [{}] })).toBeNull();
    expect(chatModelTakesPdfs(id)).toBe(false);
  });

  it('shows one Gateway section and sends its models through Codex', () => {
    const model = { id: 'moonshotai/kimi-k3', label: 'Kimi K3' };
    const id = `codex:${model.id}`;
    const options = chatModelOptions([], [], [model]);
    expect(modelSections(options).map(section => section.id)).toEqual(['claude', 'vercel']);
    expect(modelSections(options)[1].items).toMatchObject([{ id, label: model.label }]);
    expect(chatModelTakesEffort(id)).toBe(true);
    expect(chatModelWire(id)).toEqual({ backend: 'codex', model: model.id });
    expect(newChatCreateFields(listed, id)).toMatchObject({ provider: 'codex-chat', model: model.id });
    expect(parseChatModelId(`vercel:${model.id}`)).toBe(id);
    expect(chatModelFromWire(model.id, 'vercel')).toBe(id);
    expect(chatModelFromWire(`claude-code/${model.id}[1m]`, 'vercel')).toBe(id);
    expect(chatModelFromWire(model.id, 'codex')).toBe(id);
  });
});

it('creates and sends on Ergo and rejects attachments using Bedrock model metadata', () => {
  const id = 'codex:ergo-1.0';
  const options = chatModelOptions([], [{ id: 'ergo-1.0', label: 'Amazon Ergo-1.0', imageInput: false }]);
  expect(chatModelLabel(id, options)).toBe('Amazon Ergo-1.0');
  expect(noRepoCreateFields(id)).toMatchObject({ provider: 'codex-chat', model: 'ergo-1.0' });
  expect(chatModelWire(id)).toEqual({ backend: 'codex', model: 'ergo-1.0' });
  expect(chatAttachmentsRefusal(id, { images: [{ mediaType: 'image/png' }] }, options)).toContain('only accepts text');
});
