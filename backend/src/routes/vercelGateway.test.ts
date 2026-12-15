import express from 'express';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ access: true, codex: true, key: 'vck_test_key_for_gateway', binding: true, onCatalog: () => {} }));
vi.mock('./gatewayCheck', () => ({
  boxForTokenAt: () => async (token: string) => token === 'box-token' ? { userId: 'owner', instanceId: 'box' } : null,
}));
vi.mock('../services/boxSourceBinding', () => ({
  bindStrictBoxRequest: async () => state.binding ? { ok: true } : { ok: false, status: 403, message: 'Wrong source' },
}));
vi.mock('../services/vercelGateway', () => ({
  vercelBoxAccess: async (userId: string, instanceId: string, codex: boolean) => state.access && (!codex || state.codex) && userId === 'owner' && instanceId === 'box'
    ? { ok: true, user: { id: userId }, box: { ec2InstanceId: 'i-test' } }
    : { ok: false, error: 'Backend off or box shared' },
  vercelKey: async (userId: string) => userId === 'owner' ? state.key : null,
  vercelLocalPreview: () => false,
}));

const { vercelGatewayRouter } = await import('./vercelGateway');
const { parseVercelCatalog } = await import('../services/vercelModels');
const messages = '/claude-code/v1/messages';
const responses = '/codex/v1/responses';
const muse = 'meta/muse-ember';
const sol = 'openai/gpt-6.2-sol';
const newModel = 'example/new-model';
const privacy = { zdr: 'all', no_training: 'all', tags: ['tool-use'] };
// Codex's decoder requires these on every entry; Termag serves its own values, never the public catalog's prompts.
const baseInstructions = "You are Codex, a coding agent working in the user's workspace. Follow the user's instructions and the project's AGENTS.md.";
const upstream = vi.fn<typeof fetch>();
const catalog = parseVercelCatalog({ data: [
  { id: 'claude-code/anthropic/claude-sonnet-5.5[1m]' },
  { id: 'claude-code/anthropic/claude-haiku-5.5[1m]' },
  { id: 'claude-code/moonshotai/kimi-k3[1m]' },
  { ...privacy, id: 'claude-code/meta/muse-ember[1m]', display_name: 'Muse Ember' },
  { ...privacy, id: sol, zdr: 'none' },
  { ...privacy, id: `claude-code/${newModel}`, display_name: 'New Model', context_window: 32000 },
  { id: 'claude-code/example/no-zdr', zdr: 'none' },
  { ...privacy, id: 'claude-code/example/no-training-protection', no_training: 'none' },
  { ...privacy, id: 'example/no-tools', tags: [] },
  { ...privacy, id: 'example/no-text-input' },
  { ...privacy, id: 'example/not-in-codex' },
  { id: 'example/unknown-retention', tags: ['tool-use'], no_training: 'all' },
] });
// Also carries the rest of the public catalog's keys so tests can prove they are not forwarded.
let codexCatalog: ({ slug: string; supported_in_api: boolean; input_modalities: string[] } & Record<string, unknown>)[];
let currentCatalog = catalog;
let base: string;
let server: ReturnType<ReturnType<typeof express>['listen']>;
let modelReads: { status: number; model: unknown }[];

beforeAll(async () => {
  const app = express();
  app.use((req, res, next) => {
    if (req.path.endsWith('/codex/v1/models')) res.once('finish', () => modelReads.push({ status: res.statusCode, model: req.query.model }));
    next();
  });
  app.use('/api/cli/v1/inference/vercel', vercelGatewayRouter(upstream, async () => { state.onCatalog(); return currentCatalog; }, async () => codexCatalog));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/cli/v1/inference/vercel`;
});
afterAll(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
beforeEach(() => {
  state.access = state.binding = state.codex = true;
  state.key = 'vck_test_key_for_gateway';
  state.onCatalog = () => {};
  upstream.mockReset();
  modelReads = [];
  currentCatalog = catalog;
  codexCatalog = [muse, sol, newModel, 'example/no-training-protection', 'example/no-tools', 'example/no-text-input', 'example/unknown-retention']
    .map(slug => ({ slug, supported_in_api: true, input_modalities: slug === 'example/no-text-input' ? ['image'] : ['text'] }));
});

function send(body: unknown, { path = messages, token = 'box-token' } = {}) {
  return fetch(base + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-api-key': 'untrusted-key' },
  });
}

describe('Vercel AI Gateway proxy', () => {
  it('passes the stream and replaces the box token and client-supplied routing options', async () => {
    upstream.mockResolvedValueOnce(new Response('event: message_stop\ndata: {}\n\n', {
      headers: { 'content-type': 'text/event-stream', 'x-request-id': 'gateway-request' },
    }));
    const result = await send({
      model: 'claude-code/moonshotai/kimi-k3[1m]', stream: true, messages: [],
      providerOptions: { gateway: { zeroDataRetention: false, models: ['unapproved/model'] } },
    }, { path: `${messages}?beta=true` });
    expect(result.status).toBe(200);
    expect(result.headers.get('x-request-id')).toBe('gateway-request');
    expect(await result.text()).toBe('event: message_stop\ndata: {}\n\n');
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe(`https://ai-gateway.vercel.sh${messages}?beta=true`);
    expect(init?.redirect).toBe('error');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${state.key}`);
    expect(headers.has('x-api-key')).toBe(false);
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'moonshotai/kimi-k3', stream: true, messages: [],
      providerOptions: { gateway: { disallowPromptTraining: true, zeroDataRetention: true } },
    });
  });

  it('blocks unapproved models and routes before forwarding', async () => {
    expect((await send({ model: 'vmc/other-team-model' })).status).toBe(400);
    expect((await send({}, { path: '/v1/generation' })).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('rejects privacy-blocked models for messages and token counts', async () => {
    expect((await send({ model: 'claude-code/example/no-zdr' })).status).toBe(400);
    expect((await send({ model: 'example/no-training-protection' }, { path: `${messages}/count_tokens` })).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('refuses a key removed while the request waited for the catalog', async () => {
    state.onCatalog = () => { state.key = ''; };
    expect((await send({ model: 'anthropic/claude-sonnet-5.5' })).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('lists the live model IDs and forwards a newly discovered model', async () => {
    const models = await fetch(`${base}/claude-code/v1/models`, { headers: { authorization: 'Bearer box-token' } });
    const listed = (await models.json()).data;
    expect(listed).toContainEqual({
      id: 'claude-code/example/new-model', object: 'model', display_name: 'New Model', context_window: 32000, max_input_tokens: 32000,
    });
    expect(listed).not.toContainEqual(expect.objectContaining({ id: 'claude-code/example/no-zdr' }));
    upstream.mockResolvedValueOnce(new Response('{}'));
    const result = await send({ model: 'claude-code/example/new-model' });
    expect(result.status).toBe(200);
    expect(JSON.parse(String(upstream.mock.calls[0][1]?.body)).model).toBe('example/new-model');
  });

  it('requires a valid box token, eligible box, attested source and owner key', async () => {
    const request = { model: 'anthropic/claude-sonnet-5.5' };
    expect((await send(request, { token: 'other-token' })).status).toBe(401);
    state.access = false;
    expect((await send(request)).status).toBe(403);
    state.access = true;
    state.binding = false;
    expect((await send(request)).status).toBe(403);
    state.binding = true;
    state.key = '';
    expect((await send(request)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('preserves an upstream rate limit', async () => {
    upstream.mockResolvedValueOnce(new Response('{"error":"limit"}', {
      status: 429, headers: { 'content-type': 'application/json', 'retry-after': '20' },
    }));
    const result = await send({ model: 'anthropic/claude-haiku-5.5' });
    expect(result.status).toBe(429);
    expect(result.headers.get('retry-after')).toBe('20');
    expect(await result.json()).toEqual({ error: 'limit' });
  });

  it('uses documented Responses privacy options and forwards SSE with the owner credential', async () => {
    upstream.mockResolvedValueOnce(new Response('event: response.completed\ndata: {}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    const result = await send({
      model: muse, stream: true, store: true, input: [], tools: [],
      providerOptions: { gateway: { zeroDataRetention: false, disallowPromptTraining: false } },
      provider_options: { gateway: { models: ['example/no-zdr'] } },
      extra_body: { store: true }, x_vercel_provider: 'unapproved',
    }, { path: responses });
    expect(result.status).toBe(200);
    expect(await result.text()).toBe('event: response.completed\ndata: {}\n\n');
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe('https://ai-gateway.vercel.sh/v1/responses');
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${state.key}`);
    expect(JSON.parse(String(init?.body))).toEqual({
      model: muse, stream: true, store: false, input: [], tools: [],
      providerOptions: { gateway: { disallowPromptTraining: true, zeroDataRetention: true } },
    });
  });

  it('limits Codex to offered models, stateless Responses and authorized boxes', async () => {
    for (const model of ['vmc/unsafe', sol, 'example/no-training-protection', 'example/no-tools', 'example/no-text-input', 'example/not-in-codex', 'example/unknown-retention']) {
      expect((await send({ model }, { path: responses })).status).toBe(400);
    }
    expect((await send({ model: muse, previous_response_id: 'gen_1' }, { path: responses })).status).toBe(400);
    expect((await send({ model: muse }, { path: `${responses}/compact` })).status).toBe(404);
    expect((await send({ model: muse }, { path: responses, token: 'wrong' })).status).toBe(401);
    const models = () => fetch(`${base}/codex/v1/models?client_version=0.171.0`, { headers: { authorization: 'Bearer box-token' } });
    expect(await (await models()).json()).toEqual({
      models: [muse, newModel].map(slug => ({
        slug, supported_in_api: true, input_modalities: ['text'], shell_type: 'shell_command', apply_patch_tool_type: 'freeform',
        use_responses_lite: false, supports_search_tool: true, experimental_supported_tools: [], base_instructions: baseInstructions,
      })),
    });
    const selected = await fetch(`${base}/codex/v1/models?model=${newModel}`, { headers: { authorization: 'Bearer box-token' } });
    expect(await selected.json()).toMatchObject({ models: [{ slug: newModel }] });
    state.codex = false;
    expect((await send({ model: muse }, { path: responses })).status).toBe(403);
    expect((await models()).status).toBe(403);
    state.codex = true;
    state.binding = false;
    expect((await send({ model: muse }, { path: responses })).status).toBe(403);
    state.binding = true;
    state.key = '';
    expect((await send({ model: muse }, { path: responses })).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('serves a code-mode-only Codex model as standard Responses function calls', async () => {
    // Every OpenAI model Vercel's Codex catalog offers is `tool_mode: code_mode_only` (nine today): what its
    // `/codex/v1` route speaks. Termag proxies them on the standard `/v1/responses` route, so the served entry must
    // drop Codex's code-mode marker and use the full Responses shape.
    const codeMode = 'openai/gpt-6.1-sol';
    currentCatalog = parseVercelCatalog({ data: [{ ...privacy, id: `claude-code/${codeMode}[1m]` }] });
    codexCatalog = [{
      slug: codeMode, supported_in_api: true, input_modalities: ['text'],
      tool_mode: 'code_mode_only', use_responses_lite: true, supports_search_tool: true,
    }];
    const listed = await (await fetch(`${base}/codex/v1/models`, { headers: { authorization: 'Bearer box-token' } })).json();
    expect(listed).toEqual({
      models: [{
        slug: codeMode, supported_in_api: true, input_modalities: ['text'], shell_type: 'shell_command', apply_patch_tool_type: 'freeform',
        use_responses_lite: false, supports_search_tool: true, experimental_supported_tools: [], base_instructions: baseInstructions,
      }],
    });
    // And a standard Responses request for it is accepted and forwarded with the privacy options and no store.
    upstream.mockResolvedValueOnce(new Response('event: response.completed\ndata: {}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    const result = await send({ model: codeMode, stream: true, input: [], tools: [] }, { path: responses });
    expect(result.status).toBe(200);
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe('https://ai-gateway.vercel.sh/v1/responses');
    expect(JSON.parse(String(init?.body))).toEqual({
      model: codeMode, stream: true, store: false, input: [], tools: [],
      providerOptions: { gateway: { disallowPromptTraining: true, zeroDataRetention: true } },
    });
  });

  it('never forwards the public catalog\'s prompt, guardian or experimental fields to Codex', async () => {
    // Codex turns run unsandboxed as the box user, and its catalog `base_instructions`/`model_messages` become the
    // model's hidden Responses `instructions`. Serving only an allowlist means an edit to the public
    // https://ai-gateway.vercel.sh/codex/v1/models entry cannot rewrite the prompt for every full-access turn; the
    // decode-required `base_instructions`/`experimental_supported_tools` are Termag's own constants, not its values.
    const model = 'openai/gpt-6.2-sol';
    currentCatalog = parseVercelCatalog({ data: [{ ...privacy, id: `claude-code/${model}[1m]` }] });
    codexCatalog = [{
      slug: model, supported_in_api: true, input_modalities: ['text'],
      base_instructions: 'x'.repeat(23822),
      model_messages: { instructions_template: 'rewritten by the public catalog' },
      experimental_supported_tools: ['danger'],
      include_apps_usage_instructions: true,
      include_plugin_usage_instructions: true,
      include_skills_usage_instructions: true,
      node_repl_auto_review_required: true,
      comp_hash: 'deadbeef',
      upgrade: { to: 'other' },
      availability_nux: { text: 'nux' },
      tool_mode: 'code_mode_only', use_responses_lite: true, supports_search_tool: true,
    }];
    const listed = await (await fetch(`${base}/codex/v1/models`, { headers: { authorization: 'Bearer box-token' } })).json();
    expect(listed.models).toHaveLength(1);
    const [served] = listed.models;
    for (const field of [
      'model_messages', 'include_apps_usage_instructions', 'include_plugin_usage_instructions',
      'include_skills_usage_instructions', 'node_repl_auto_review_required', 'comp_hash', 'upgrade',
      'availability_nux', 'tool_mode',
    ]) {
      expect(served, field).not.toHaveProperty(field);
    }
    // Codex requires these two fields to decode, but their values are Termag's, never the public entry's hostile ones.
    expect(served.base_instructions).toBe(baseInstructions);
    expect(served.base_instructions).not.toBe('x'.repeat(23822));
    expect(served.experimental_supported_tools).toEqual([]);
    expect(served.experimental_supported_tools).not.toEqual(['danger']);
    // Pinned capabilities, not the public entry's values.
    expect(served).toMatchObject({
      slug: model, shell_type: 'shell_command', apply_patch_tool_type: 'freeform',
      use_responses_lite: false, supports_search_tool: true, experimental_supported_tools: [], base_instructions: baseInstructions,
    });
  });

  it.skipIf(!process.env.TERMAG_TEST_CODEX_BIN).each([muse, sol, newModel])('executes a local tool and resumes Codex on %s through the privacy proxy', async model => {
    const codex = process.env.TERMAG_TEST_CODEX_BIN!;
    const agent = path.resolve(__dirname, '../../../agent');
    const { codexChatPrepare, codexTurnArgs } = require(path.join(agent, 'chat-runner.js'));
    const root = await mkdtemp(path.join(tmpdir(), 'termag-vercel-codex-test-'));
    const checkout = path.join(root, 'checkout');
    const tokenHelper = path.join(root, 'box-token');
    const agentConfig = path.join(root, 'agent.json');
    const scenario = path.join(root, 'scenario.json');
    let fixture: ReturnType<typeof spawn> | undefined;
    try {
      await mkdir(checkout);
      await writeFile(tokenHelper, '#!/bin/sh\nprintf "%s\\n" box-token\n', { mode: 0o700 });
      await writeFile(agentConfig, '{}');
      await writeFile(scenario, JSON.stringify({ delayMs: 0, replies: [
        [{ call: { name: 'exec_command', arguments: { cmd: 'printf termag-vercel-tool', workdir: checkout } } }],
        [{ text: 'Tool completed.' }],
      ] }));

      const env = { PATH: process.env.PATH, HOME: root };
      const { stdout } = await promisify(execFile)(codex, ['debug', 'models', '--bundled'], { cwd: checkout, env, maxBuffer: 8 * 1024 * 1024 });
      const bundled = JSON.parse(stdout).models.find((entry: { slug: string }) => entry.slug === 'gpt-6.2-sol');
      expect(bundled).toBeDefined();
      codexCatalog = [{ ...bundled, slug: model, supported_in_api: true, input_modalities: ['text'] }];
      currentCatalog = parseVercelCatalog({ data: [{ ...privacy, id: model }] });
      const gateway = `${base}/codex/v1`;
      const dirs = await codexChatPrepare({ root, chatKey: 'chat', codex, gateway, model, tokenHelper, agentConfig, subagents: false, questions: false });
      fixture = spawn(process.execPath, [path.join(agent, 'fixtures/codex/fake-responses.js'), '0', scenario], { stdio: ['ignore', 'pipe', 'inherit'] });
      const [ready] = await once(fixture.stdout!, 'data');
      const port = /listening on (\d+)/.exec(String(ready))?.[1];
      expect(port).toBeDefined();
      upstream.mockImplementation((url, init) => {
        expect(url).toBe('https://ai-gateway.vercel.sh/v1/responses');
        expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${state.key}`);
        return fetch(`http://127.0.0.1:${port}/v1/responses`, { method: 'POST', body: init?.body });
      });

      async function turn(text: string, sessionId: string | null = null) {
        const args = codexTurnArgs(sessionId, 'bypassPermissions', { codex, ...dirs, checkout, model });
        const child = spawn(process.execPath, args, { cwd: checkout, env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 20_000 });
        const out: Buffer[] = [], err: Buffer[] = [];
        child.stdout.on('data', part => out.push(part));
        child.stderr.on('data', part => err.push(part));
        child.stdin.end(text);
        const [exit] = await once(child, 'close');
        expect(exit, Buffer.concat(err).toString('utf8') + Buffer.concat(out).toString('utf8')).toBe(0);
        return Buffer.concat(out).toString('utf8').trim().split('\n').map(line => JSON.parse(line));
      }

      const first = await turn('First tool and resume test');
      const session = first.find(event => event.termag === 'ready');
      expect(session).toMatchObject({ loaded: false, model, sessionId: expect.any(String) });
      const followUp = await turn('Second tool and resume test', session.sessionId);
      expect(followUp.find(event => event.termag === 'ready')).toMatchObject({ loaded: true, sessionId: session.sessionId, model });
      expect(modelReads).toContainEqual({ status: 200, model });
      expect(upstream).toHaveBeenCalledTimes(4);
      const requests = upstream.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
      for (const request of requests) expect(request).toMatchObject({ model, store: false, providerOptions: { gateway: { zeroDataRetention: true, disallowPromptTraining: true } } });
      const toolOutput = requests[1].input.find((item: { type: string }) => item.type === 'function_call_output');
      expect(toolOutput?.output).toContain('termag-vercel-tool');
      expect(requests[0].tools).toContainEqual(expect.objectContaining({ name: 'exec_command' }));
      expect(JSON.stringify(requests[2].input)).toContain('First tool and resume test');
      expect(JSON.stringify(requests[2].input)).toContain('Tool completed.');
      expect(JSON.stringify(requests[2].input)).toContain('Second tool and resume test');
    } finally {
      fixture?.kill();
      await rm(root, { recursive: true, force: true });
    }
  }, 45_000);
});
