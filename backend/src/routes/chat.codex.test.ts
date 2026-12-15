// A simple-UI chat on Codex: a send with `backend: 'codex'` puts a Claude chat on
// Codex's GPT model (the workflow's provider codex-chat), a Claude pick takes it back, and both are refused where
// the flag or the box's agent can't run them.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CODEX_ENV } from '../services/fixtures/codexBedrockEnv';

const KIMI = 'accounts/fireworks/models/kimi-k3';
const FAST = 'accounts/fireworks/models/glm-5';
const FW = { defaultModel: KIMI, fastModel: FAST, models: [{ id: KIMI, label: 'Kimi K3', context: 262144 }, { id: FAST, label: 'GLM 5', context: 131072 }] };
const ALL_CAPS = ['chat-runner-v1', 'chat-trust-v1', 'chat-backend-v1', 'fireworks-v1', 'chat-effort-v1', 'chat-codex-v2'];

const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), update: vi.fn() },
  // Every send checks for a resume onto this box whose session is still to restore: none here.
  chatResume: { findFirst: vi.fn(async () => null) },
  workflow: { update: vi.fn() },
  workstream: { findUnique: vi.fn(async () => ({ name: 'main' })) },
  // chatLaunchFor reads whether the owner has the Claude gateway on.
  user: { findUnique: vi.fn(async () => ({ claudeGatewayEnabled: true })) },
  userCredential: { findUnique: vi.fn() },
  // An ask's history reads its box for effort-choice-enabled (services/effortChoice.ts): none here.
  instance: { findUnique: vi.fn(async () => null) },
  selfhostTurnGrant: { create: vi.fn(), deleteMany: vi.fn() },
}));
vi.mock('../db', () => ({ prisma }));
const caps = vi.hoisted(() => ({ list: [] as string[], neverStarted: false, sendError: null as unknown, pane: 'bash', codex: undefined as boolean | undefined, resume: false, checkout: undefined as boolean | undefined, compactReady: false }));
const THREAD = 'abcd1234-0000-0000-0000-000000000000';
vi.mock('../services/agentRegistry', () => {
  // The registry's error classes as it defines them, so chat.ts's instanceof checks see the same classes.
  class AgentReplyError extends Error {}
  class AgentTransportError extends Error {}
  class AgentNotConnectedError extends AgentTransportError {}
  return {
  AgentReplyError, AgentTransportError, AgentNotConnectedError,
  instanceAgentTransport: vi.fn(() => ({ capabilities: caps.list })),
  isProjectAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async (_host: unknown, type: string, payload?: { keys?: string; compact?: boolean }) => {
    // `codex` is the box's own classification of a Node foreground
    // (agent/tmux-args.js foregroundCommandLine), when it made one.
    if (type === 'tmux-foreground-cmd') return { cmd: caps.pane, dead: false, ...(typeof caps.codex === 'boolean' ? { codex: caps.codex } : {}) };
    if (type === 'chat-history') return { running: false, sessionId: THREAD, entries: [] };
    // chat-codex-checkout-v1: the box's own answer for the chat's checkout. Undefined is an agent that
    // doesn't know the RPC, which answers "Unknown command" as the registry's AgentReplyError.
    if (type === 'chat-codex-checkout') {
      if (caps.checkout === undefined) throw new AgentReplyError('Unknown command');
      return { ok: caps.checkout, refusal: caps.checkout ? null : 'Codex runs only on the project\'s own tree, and here the checkout is a pull request\'s', ...(payload?.compact ? { compactReady: caps.compactReady } : {}) };
    }
    if (type === 'chat-resume-claim') return caps.resume
      ? { claimed: true, line: '"$HOME/.termag/chat-resume/p1--main"' }
      : { claimed: false, running: true };
    if (type === 'tmux-send-keys') {
      caps.pane = payload?.keys === '/exit' ? 'bash' : 'codex';
      // Codex exited: the shell it returned to has no Node classification.
      if (payload?.keys === '/exit') caps.codex = undefined;
    }
    // A send that failed: whether the box saw it depends on the error (timeout vs never sent), as in the registry.
    if (type === 'chat-send' && caps.sendError) throw caps.sendError;
    // A send the box took but could not start (agent/chat-runner.js `notStarted`): a refused checkout, a failed start.
    if (type === 'chat-send' && caps.neverStarted) return { queued: false, turnId: 't1', notStarted: true };
    return { queued: false, turnId: 't1' };
  }),
  };
});
vi.mock('../services/sessionAccess', () => ({
  SessionAccessError: class extends Error { status = 403; },
  projectSessionAccess: vi.fn(async () => () => ({
    host: { userId: 'owner', instanceId: 'box1' }, isOwner: true, session: 'owner_proj_agent',
    project: { ownerUsername: 'owner' },
  })),
}));
const ld = vi.hoisted(() => ({ codex: true as boolean | ((box: unknown) => boolean), migration: false, review: false, astra: true, askModelChoice: true, selfhost: false }));
// The chat's Project files and My files destinations (services/projectFiles.ts
// turnFilesFor): what chat-send and chat-resume-claim carry for the box.
const files = vi.hoisted(() => ({ value: undefined as { project: string | null; mine: string | null } | undefined }));
vi.mock('../services/projectFiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/projectFiles')>()),
  turnFilesFor: vi.fn(async () => files.value),
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async (key: string, _user: unknown, _fallback: boolean, box?: unknown) => {
    if (key === 'chat-codex-enabled') return typeof ld.codex === 'function' ? ld.codex(box) : ld.codex;
    if (key === 'chat-codex-migration-enabled') return ld.migration && box != null;
    if (key === 'review-chat-approvals-enabled') return ld.review;
    if (key === 'chat-codex-astra-enabled') return ld.astra;
    if (key === 'ask-model-choice-enabled') return ld.askModelChoice;
    if (key === 'chat-selfhost-enabled') return ld.selfhost;
    if (key === 'chat-handoff-ui-enabled') return true;
    return false;
  }),
}));
const flags = vi.hoisted(() => ({ box: null as unknown, viewer: null as unknown }));
vi.mock('../services/fireworksFlag', () => ({
  fireworksModelsForBox: vi.fn(async () => flags.box),
  fireworksOfferedTo: vi.fn(async () => flags.viewer),
}));
const vercel = vi.hoisted(() => ({ offered: false, launch: vi.fn() }));
vi.mock('../services/vercelGateway', async importOriginal => ({
  ...await importOriginal<typeof import('../services/vercelGateway')>(),
  vercelOfferedTo: async () => vercel.offered,
  vercelCodexLaunchFor: vercel.launch,
  vercelBoxAccess: vi.fn(),
  vercelLaunchFor: vi.fn(),
}));
vi.mock('../services/automations/chatGate', () => ({ runChatRefusalFor: vi.fn(async () => null), RUN_CHAT_REFUSAL_TEXT: {} }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner_proj_agent'),
}));

import { chatContextFor, chatHandoffFor, chatHistoryFor, chatReclaimFor, chatSendFor, chatTerminalFor, deliverHeldMessage } from './chat';
import { AgentNotConnectedError, AgentReplyError, AgentTransportError, sendForProject } from '../services/agentRegistry';
import { vercelBoxAccess, vercelLaunchFor } from '../services/vercelGateway';

function storedOn(provider: string, backend: string | null, model: string | null, askThread: unknown = null, orchestrator = false, trusted = orchestrator, automationWorkstream?: string) {
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: trusted ? new Date() : null, chatOrchestrator: orchestrator,
    kind: automationWorkstream ? 'automation' : 'normal',
    instance: { id: 'box1', name: 'box1', kind: 'ec2', hostHome: '/home/owner', userId: 'owner' },
    user: { claudeGatewayEnabled: true },
    workflows: [{ id: 'wf1', provider, backend, model, workstream: { id: 'ws1', name: automationWorkstream ?? 'main', askThread } }],
  });
}

/** An ask thread's row (services/askChat.ts): its chat runs a person's message in the thread's clone. */
const ASK_THREAD = {
  id: 'thread00001', workstream: 'main', baseSha: null, repoName: null, targetPr: null, targetBranch: null,
  parentProjectId: null, parentWorkstream: null, parentClaudeSession: null,
  originUser: { id: 'owner', displayName: 'O', unixUsername: 'owner', googleEmail: 'o@example.com' },
};
const ASK_CAPS = [...ALL_CAPS, 'ask-chat-v1', 'ask-model-v1', 'ask-codex-v1'];

const sent = (type: string) => vi.mocked(sendForProject).mock.calls.filter(c => c[1] === type).map(c => c[2] as Record<string, unknown>);
const viewer = { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude' } as never;

beforeEach(() => {
  vi.clearAllMocks();
  caps.list = ALL_CAPS;
  caps.neverStarted = false;
  caps.sendError = null;
  caps.pane = 'bash';
  caps.codex = undefined;
  caps.resume = false;
  caps.checkout = undefined;
  caps.compactReady = false;
  flags.box = FW;
  flags.viewer = FW;
  ld.codex = true;
  ld.migration = false;
  ld.review = false;
  ld.astra = true;
  ld.askModelChoice = true;
  vercel.offered = false;
  files.value = undefined;
  prisma.workflow.update.mockResolvedValue({});
  for (const [k, v] of Object.entries(CODEX_ENV)) vi.stubEnv(k, v);
});
afterEach(() => { vi.unstubAllEnvs(); });

const GATEWAY = CODEX_ENV.CODEX_GATEWAY_URL;

describe('a chat send that picks managed Self-hosted', () => {
  const signedIn = { selfhostAuthorized: true };
  beforeEach(() => {
    vi.stubEnv('SELFHOST_UPSTREAM_URL', 'http://gpu.internal:8080');
    vi.stubEnv('SELFHOST_ROLE_ARN', 'arn:aws:iam::123456789012:role/test-selfhost');
    vi.stubEnv('ALLOWED_USERS', 'o@example.com:owner');
    ld.selfhost = true;
    caps.list = [...ALL_CAPS, 'chat-pi-headless-gateway-v2'];
  });

  it('starts a Pi turn on the chosen model and keeps that provider on follow-ups', async () => {
    const choice = { backend: 'selfhost', model: 'glm-5.3-flash' };
    storedOn('claude-chat', null, 'sonnet');
    expect((await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', ...choice }, viewer, signedIn)).status).toBe(202);
    expect(sent('chat-send')[0]).toMatchObject({ engine: 'pi', selfhostGateway: true, selfhostGrant: expect.stringMatching(/^dft_/), model: choice.model });
    expect(prisma.selfhostTurnGrant.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 'owner', boxId: 'box1', workstreamId: 'ws1', model: choice.model, tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/) }) });
    expect(sent('chat-send')[0]).not.toHaveProperty('backend');
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf1' }, data: { provider: 'pi-chat', ...choice } });
    storedOn('pi-chat', choice.backend, choice.model);
    expect((await chatSendFor('owner', 'p1', { text: 'follow up' }, viewer, signedIn)).status).toBe(202);
    expect(sent('chat-send')[1]).toMatchObject({ engine: 'pi', selfhostGateway: true, model: choice.model });
    expect(sent('chat-send')[1].selfhostGrant).not.toBe(sent('chat-send')[0].selfhostGrant);
  });

  it("refuses a send from another account and avoids falling back on an older box", async () => {
    storedOn('pi-chat', 'selfhost', 'glm-5.3-flash');
    expect(await chatSendFor('collaborator', 'p1', { text: 'hi' }, viewer)).toMatchObject({ status: 403 });
    caps.list = ALL_CAPS;
    expect(await chatSendFor('owner', 'p1', { text: 'hi' }, viewer, signedIn)).toMatchObject({ status: 409, body: { code: 'engine-missing' } });
    expect(sent('chat-send')).toEqual([]);
  });

  it('refuses non-browser sends and revocation of the user entitlement before issuing a grant', async () => {
    storedOn('pi-chat', 'selfhost', 'glm-5.3-flash');
    const message = { text: 'hi', selfhostAuthorized: true };
    expect(await chatSendFor('owner', 'p1', message, viewer)).toMatchObject({ status: 403, body: { code: 'selfhost-browser-required' } });
    ld.selfhost = false;
    expect(await chatSendFor('owner', 'p1', message, viewer, signedIn)).toMatchObject({ status: 403, body: { code: 'selfhost-off' } });
    expect(prisma.selfhostTurnGrant.create).not.toHaveBeenCalled();
    expect(sent('chat-send')).toEqual([]);
  });

  it("keeps an accepted turn's grant when its acknowledgment is lost", async () => {
    storedOn('pi-chat', 'selfhost', 'glm-5.3-flash');
    // A timeout says the request went out: the box may have taken and started the turn, whose inference needs the grant.
    caps.sendError = new AgentTransportError('Agent request timed out: chat-send');
    expect(await chatSendFor('owner', 'p1', { text: 'hi', selfhostAuthorized: true }, viewer, signedIn)).toMatchObject({ status: 502 });
    expect(sent('chat-send')[0]).toMatchObject({ selfhostGrant: expect.stringMatching(/^dft_/) });
    // Issuing deletes expired grants, so only a revoke (a tokenHash delete) counts: none here, or the turn would fail.
    expect(prisma.selfhostTurnGrant.deleteMany).not.toHaveBeenCalledWith({ where: { tokenHash: expect.any(String) } });
  });

  it('revokes the grant at once when the send never reached the box, or the box refused it', async () => {
    storedOn('pi-chat', 'selfhost', 'glm-5.3-flash');
    caps.sendError = new AgentNotConnectedError('Instance agent not connected');
    expect(await chatSendFor('owner', 'p1', { text: 'hi', selfhostAuthorized: true }, viewer, signedIn)).toMatchObject({ status: 502 });
    expect(prisma.selfhostTurnGrant.deleteMany).toHaveBeenCalledWith({ where: { tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    // The box answered with an error (a definite refusal): the turn never began, so its unused grant goes too.
    prisma.selfhostTurnGrant.deleteMany.mockClear();
    caps.sendError = new AgentReplyError('chat-busy');
    expect(await chatSendFor('owner', 'p1', { text: 'hi', selfhostAuthorized: true }, viewer, signedIn))
      .toMatchObject({ status: 409, body: { code: 'chat-busy' } });
    expect(prisma.selfhostTurnGrant.deleteMany).toHaveBeenCalledWith({ where: { tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  });

  it('returns Lab\'s Codex pane, then sends a GLM draft through the chat\'s send path', async () => {
    // The pane holds the chat's own engine (Codex); the draft only picks the next turn's model. Return to chat must
    // free the pane, not refuse because the draft runs on Pi.
    caps.list = [...ALL_CAPS, 'chat-pi-headless-gateway-v2', 'chat-codex-resume-v1'];
    caps.pane = 'codex';
    storedOn('codex-chat', null, 'gpt-6.2-sol', null, false, true);
    const r = await chatReclaimFor('owner', 'p1', { workstream: 'main', text: 'hi', backend: 'selfhost', model: 'glm-5.3-flash' }, viewer, signedIn);
    expect(r).toMatchObject({ status: 202, body: { reclaimed: true, typed: true, sent: true } });
    expect(sent('tmux-send-keys').filter(k => k.keys === '/exit')).toEqual([expect.objectContaining({ exact: true })]);
    // The draft goes the way Send does: Pi with a fresh grant, and the provider is saved only once the box took it.
    expect(sent('chat-send')).toHaveLength(1);
    expect(sent('chat-send')[0]).toMatchObject({ engine: 'pi', selfhostGateway: true, model: 'glm-5.3-flash', selfhostGrant: expect.stringMatching(/^dft_/) });
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf1' }, data: { provider: 'pi-chat', backend: 'selfhost', model: 'glm-5.3-flash' } });
  });

  it('refuses a GLM draft with images before it exits the pane', async () => {
    caps.list = [...ALL_CAPS, 'chat-pi-headless-gateway-v2', 'chat-codex-resume-v1'];
    caps.pane = 'codex';
    storedOn('codex-chat', null, 'gpt-6.2-sol', null, false, true);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
    const r = await chatReclaimFor('owner', 'p1', {
      workstream: 'main', text: 'hi', backend: 'selfhost', model: 'glm-5.3-flash', images: [{ mediaType: 'image/png', data: png }],
    }, viewer, signedIn);
    expect(r).toMatchObject({ status: 409, body: { code: 'images-unsupported' } });
    // The pane is still the chat's: nothing was typed, and no turn was sent.
    expect(sent('tmux-send-keys').filter(k => k.keys === '/exit')).toHaveLength(0);
    expect(sent('chat-send')).toHaveLength(0);
  });

  it('types nothing for a GLM draft that is not the browser\'s, and refuses a chat already on GLM', async () => {
    caps.list = [...ALL_CAPS, 'chat-pi-headless-gateway-v2', 'chat-codex-resume-v1'];
    caps.pane = 'codex';
    storedOn('codex-chat', null, 'gpt-6.2-sol', null, false, true);
    expect(await chatReclaimFor('owner', 'p1', { workstream: 'main', text: 'hi', backend: 'selfhost', model: 'glm-5.3-flash' }, viewer))
      .toMatchObject({ status: 403, body: { code: 'selfhost-browser-required' } });
    expect(sent('tmux-send-keys').filter(k => k.keys === '/exit')).toHaveLength(0);
    // A chat already on GLM has no terminal to reclaim.
    storedOn('pi-chat', 'selfhost', 'glm-5.3-flash');
    expect(await chatReclaimFor('owner', 'p1', { workstream: 'main', text: 'hi', backend: 'selfhost', model: 'glm-5.3-flash' }, viewer, signedIn))
      .toMatchObject({ status: 409, body: { code: 'engine-no-terminal' } });
  });

  it("refuses Self-hosted in an automation project's chat, whose runs copy its row and would start Claude", async () => {
    // 'main' is not a run, so turnTarget's automationRun guard never fired: the owner could store GLM on it, and the
    // next run copies main's row (automations/runner.ts chatLaunchFor), which starts Claude with no Self-hosted grant.
    // projects.ts refuses Self-hosted at create for any non-normal kind; a send refuses it here too.
    storedOn('claude-chat', null, 'sonnet', null, false, false, 'main');
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', backend: 'selfhost', model: 'glm-5.3-flash' }, viewer, signedIn))
      .toMatchObject({ status: 403, body: { code: 'selfhost-unavailable' } });
    expect(prisma.selfhostTurnGrant.create).not.toHaveBeenCalled();
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    expect(sent('chat-send')).toEqual([]);
  });
});

describe('Open in Lab on a managed Self-hosted chat', () => {
  it('refuses it as reclaim does, before the pane types a Claude resume of its pi session', async () => {
    // The chat runs pi in the chat runner, not the pane: paneEngineFor would take it for a Claude pane and
    // chatLaunchFor would map the Darkreference choice to Sonnet, typing a Claude resume of a pi session id.
    storedOn('pi-chat', 'selfhost', 'glm-5.3-flash');
    expect(await chatTerminalFor('owner', 'p1', { workstream: 'main' }, viewer))
      .toMatchObject({ status: 409, body: { code: 'engine-no-terminal' } });
    expect(sent('chat-resume-claim')).toEqual([]);
    expect(sent('tmux-send-keys')).toEqual([]);
  });
});

const NATIVE_PROXY = 'https://claude-gateway.example.test';
const CLAUDE_PINS = {
  haiku: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  sonnet: 'us.anthropic.claude-sonnet-5-5',
  opus: 'us.anthropic.claude-opus-5-5',
};

it('keeps legacy GPT titles on an older worker and limits the review preference to review-capable engines', async () => {
  storedOn('codex-chat', null, null, null, false, true);
  ld.review = true;
  expect(await chatSendFor('owner', 'p1', { text: 'Continue' }, viewer)).toMatchObject({ status: 202 });
  expect(sent('chat-send').at(-1)).toMatchObject({ engine: 'codex', titles: true });
  expect(sent('chat-send').at(-1)?.approvals).not.toBe(true);
  caps.list = [...ALL_CAPS, 'chat-codex-labels-v1'];
  expect(await chatSendFor('owner', 'p1', { text: 'Continue again' }, viewer)).toMatchObject({ status: 202 });
  expect(sent('chat-send').at(-1)).toMatchObject({ engine: 'codex', headings: true, titles: true });
});

function readyClaudeMigration() {
  ld.migration = true;
  caps.list = [...ALL_CAPS, 'chat-codex-claude-bedrock-v1', 'chat-codex-full-policy-v1', 'chat-approvals-v1',
    'chat-live-v1', 'chat-codex-steer-v1', 'chat-codex-images-v1', 'chat-images-v1', 'chat-pdfs-v1'];
  vi.stubEnv('CLAUDE_GATEWAY_URL', NATIVE_PROXY);
  vi.stubEnv('CLAUDE_BEDROCK_REGION', 'us-east-2');
  vi.stubEnv('CLAUDE_BEDROCK_MODELS', Object.entries(CLAUDE_PINS).map(([tier, pin]) => `${tier}=${pin}`).join(','));
}

it.each(Object.entries(CLAUDE_PINS))('dispatches regular %s through the native Claude proxy without changing the stored choice', async (tier, model) => {
  readyClaudeMigration();
  storedOn('claude-chat', null, tier, null, false, true);
  const sendId = 'd96a8d30-a065-4401-9b7e-2098d69b03b4';
  const message = { text: 'Use a tool', sendId };
  for (const _ of [1, 2]) {
    expect((await chatSendFor('owner', 'p1', message, viewer)).status).toBe(202);
  }
  const [first, retry] = sent('chat-send');
  expect(first).toMatchObject({ engine: 'codex', model, codexGateway: NATIVE_PROXY, permissionMode: 'bypassPermissions',
    requireFullPolicy: true, ownerTurn: true, showEngineSwitch: true, sendId, liveInput: true, titles: true });
  expect(first).not.toHaveProperty('headings');
  expect(retry).toMatchObject({ choiceKey: first.choiceKey, sendId });
  expect(prisma.workflow.update).not.toHaveBeenCalled();
});

it('keeps same-route titles and headings for a migrated Claude chat on a labels-capable worker', async () => {
  readyClaudeMigration();
  caps.list = [...caps.list, 'chat-codex-labels-v1'];
  storedOn('claude-chat', null, 'haiku', null, false, true);
  expect((await chatSendFor('owner', 'p1', { text: 'Use a tool' }, viewer)).status).toBe(202);
  expect(sent('chat-send')[0]).toMatchObject({
    engine: 'codex', model: CLAUDE_PINS.haiku, codexGateway: NATIVE_PROXY, titles: true, headings: true,
  });
});

it('uses legacy Claude on missing capability, rollback, restricted mode, review, agent notices and unsupported attachments', async () => {
  readyClaudeMigration();
  const send = async (text: string, extras = {}, opts = {}) => {
    expect((await chatSendFor('owner', 'p1', { text, ...extras }, viewer, opts)).status).toBe(202);
    expect(sent('chat-send').at(-1)).not.toHaveProperty('engine', 'codex');
  };
  storedOn('claude-chat', null, 'haiku', null, false, true);
  const newWorker = caps.list;
  caps.list = newWorker.filter(cap => cap !== 'chat-codex-claude-bedrock-v1');
  await send('older worker');
  caps.list = newWorker;
  ld.migration = false;
  await send('after rollback');
  ld.migration = true;
  ld.review = true;
  await send('review');
  ld.review = false;
  await send('agent notice', {}, { agentWritten: true });
  await send('PDF', { images: [{ data: Buffer.from('%PDF-1.7\n').toString('base64') }] });
  storedOn('claude-chat', null, 'haiku');
  await send('restricted');
});

describe('the migration and the chat\'s checkout (chat-codex-checkout-v1)', () => {
  const probed = () => vi.mocked(sendForProject).mock.calls.filter(c => c[1] === 'chat-codex-checkout');

  it('migrates an approvals-enabled owner chat on the project\'s own tree, where approvals change nothing', async () => {
    readyClaudeMigration();
    caps.list = [...caps.list, 'chat-codex-checkout-v1'];
    caps.checkout = true;
    ld.review = true;
    storedOn('claude-chat', null, 'haiku', null, false, true);
    expect((await chatSendFor('owner', 'p1', { text: 'Use a tool' }, viewer)).status).toBe(202);
    expect(probed()).toHaveLength(1);
    expect(sent('chat-send')[0]).toMatchObject({ engine: 'codex', model: CLAUDE_PINS.haiku, codexGateway: NATIVE_PROXY, requireFullPolicy: true });
    // A migrated turn runs on Codex, whose sends never carry approvals (sendsApprovals).
    expect(sent('chat-send')[0]).not.toHaveProperty('approvals');
  });

  it('keeps a pull request\'s review chat on Claude, with its approvals, when the box refuses Codex there', async () => {
    readyClaudeMigration();
    caps.list = [...caps.list, 'chat-codex-checkout-v1'];
    caps.checkout = false;
    ld.review = true;
    storedOn('claude-chat', null, 'haiku', null, false, true);
    expect((await chatSendFor('owner', 'p1', { text: 'Review this' }, viewer)).status).toBe(202);
    expect(probed()).toHaveLength(1);
    expect(sent('chat-send')[0]).not.toHaveProperty('engine', 'codex');
    expect(sent('chat-send')[0]).toMatchObject({ approvals: true });
  });

  it('keeps the approvals guard on a worker that cannot answer, and asks only a worker that can', async () => {
    readyClaudeMigration();
    ld.review = true;
    storedOn('claude-chat', null, 'haiku', null, false, true);
    // No chat-codex-checkout-v1: the old rule, and no RPC spent on it.
    expect((await chatSendFor('owner', 'p1', { text: 'older worker' }, viewer)).status).toBe(202);
    expect(probed()).toHaveLength(0);
    expect(sent('chat-send')[0]).not.toHaveProperty('engine', 'codex');
    // A worker that announces it but cannot answer (an error, a dropped box): the same guard, not a migration.
    caps.list = [...caps.list, 'chat-codex-checkout-v1'];
    caps.checkout = undefined;
    expect((await chatSendFor('owner', 'p1', { text: 'unreadable answer' }, viewer)).status).toBe(202);
    expect(probed()).toHaveLength(1);
    expect(sent('chat-send')[1]).not.toHaveProperty('engine', 'codex');
    // With approvals off there was never anything to preserve, so the guard doesn't hold the turn back.
    ld.review = false;
    expect((await chatSendFor('owner', 'p1', { text: 'no approvals' }, viewer)).status).toBe(202);
    expect(sent('chat-send')[2]).toMatchObject({ engine: 'codex' });
  });

  it('migrates an approvals-enabled Fireworks chat on the project\'s own tree, keeping the stored model', async () => {
    caps.list = [...ALL_CAPS, 'chat-codex-fireworks-v1', 'chat-codex-full-policy-v1', 'chat-approvals-v1', 'chat-codex-checkout-v1'];
    vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example/fireworks');
    ld.migration = true;
    ld.review = true;
    caps.checkout = true;
    storedOn('claude-chat', 'fireworks', KIMI, null, false, true);
    expect((await chatSendFor('owner', 'p1', { text: 'Use a tool' }, viewer)).status).toBe(202);
    expect(sent('chat-send')[0]).toMatchObject({ engine: 'codex', model: KIMI, codexGateway: 'https://gateway.example/fireworks/inference/v1', requireFullPolicy: true });
    expect(sent('chat-send')[0]).not.toHaveProperty('backend');
    // The same chat on a pull request's checkout keeps Claude and its Fireworks choice.
    caps.checkout = false;
    expect((await chatSendFor('owner', 'p1', { text: 'Review this' }, viewer)).status).toBe(202);
    expect(sent('chat-send')[1]).not.toHaveProperty('engine', 'codex');
    expect(sent('chat-send')[1]).toMatchObject({ backend: 'fireworks', model: KIMI, approvals: true });
  });

  it('offers Fireworks compact only when the existing context is already a Codex thread', async () => {
    caps.list = [...ALL_CAPS, 'chat-codex-fireworks-v1', 'chat-codex-full-policy-v1', 'chat-approvals-v1', 'chat-codex-checkout-v1', 'chat-context-v1', 'chat-codex-context-v1'];
    vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example/fireworks');
    ld.migration = true;
    ld.review = true;
    caps.checkout = true;
    // A null stored choice follows the configured default; the probe must compare the thread with that resolved id.
    storedOn('claude-chat', 'fireworks', null, null, false, true);
    // The session is Claude Code's: there is no Codex thread for a migrated compact to resume.
    expect(await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer)).toMatchObject({
      status: 200, body: { contextRefusals: { compact: "Compacting runs on Claude's own models; this chat runs on another backend." } },
    });
    expect(probed()[0][2]).toMatchObject({ chatKey: 'p1--ws1', compact: true, model: KIMI });
    expect(await chatContextFor('owner', 'p1', { action: 'compact', workstream: 'main' }, viewer)).toMatchObject({ status: 409, body: { code: 'context-unsupported' } });
    expect(sent('chat-compact')).toHaveLength(0);
    // Once a migrated turn has made the thread, the same chat offers and runs native compact.
    caps.compactReady = true;
    expect(await chatContextFor('owner', 'p1', { action: 'compact', workstream: 'main' }, viewer)).toMatchObject({ status: 202 });
    expect(sent('chat-compact')[0]).toMatchObject({ engine: 'codex', model: KIMI, ownerTurn: true });
  });
});

it.each(Object.entries(CLAUDE_PINS))('routes a %s PDF through the same pin for queued sends, retries and reclaim', async (tier, model) => {
  readyClaudeMigration();
  storedOn('claude-chat', null, tier, null, false, true);
  caps.list = [...caps.list, 'chat-codex-claude-pdfs-v1'];
  const sendId = 'd96a8d30-a065-4401-9b7e-2098d69b03b4';
  const images = [{ data: Buffer.from('%PDF-1.7\n').toString('base64'), name: 'figure.pdf' }];
  const draft = { text: 'Use the attached document', images, sendId };
  expect(await chatSendFor('owner', 'p1', { ...draft, delivery: 'queue' }, viewer)).toMatchObject({ status: 202 });
  expect(await chatReclaimFor('owner', 'p1', draft, viewer)).toMatchObject({ status: 202 });
  expect(sent('chat-send')[0]).toMatchObject({ queueOnly: true });
  const choiceKey = sent('chat-send')[0].choiceKey;
  for (const payload of sent('chat-send')) {
    expect(payload).toMatchObject({ model, codexGateway: NATIVE_PROXY, images: [expect.objectContaining(images[0])], sendId, choiceKey,
      engine: 'codex', claudePdf: true, requireFullPolicy: true, ownerTurn: true });
  }
  expect(prisma.workflow.update).not.toHaveBeenCalled();
  storedOn('claude-chat', null, tier);
  expect(await chatSendFor('owner', 'p1', draft, viewer)).toMatchObject({ status: 202 });
  expect(sent('chat-send').at(-1)).not.toHaveProperty('claudePdf');
  expect(sent('chat-send').at(-1)).not.toHaveProperty('engine', 'codex');
});

it('preserves the stored Fireworks router through normal dispatch, compact, handoff and cohort rollback', async () => {
  const router = 'accounts/fireworks/routers/coding';
  flags.box = { ...FW, models: [...FW.models, { id: router, label: 'Coding router', context: 64_000 }] };
  caps.list = [...ALL_CAPS, 'chat-codex-fireworks-v1', 'chat-codex-full-policy-v1', 'chat-approvals-v1', 'chat-context-v1', 'chat-codex-context-v1', 'chat-handoff-v1', 'chat-confined-mcp-v1', 'chat-codex-labels-v1'];
  vi.stubEnv('FIREWORKS_GATEWAY_URL', 'https://gateway.example/fireworks');
  ld.migration = true;
  storedOn('claude-chat', 'fireworks', router, null, false, true);
  const message = { text: 'Use a tool' };
  expect((await chatSendFor('owner', 'p1', message, viewer)).status).toBe(202);
  const payload = sent('chat-send')[0];
  expect(payload).toMatchObject({ engine: 'codex', model: router, context: 64_000, ownerTurn: true,
    requireFullPolicy: true, codexGateway: 'https://gateway.example/fireworks/inference/v1', titles: true });
  expect(payload).not.toHaveProperty('headings');
  expect(payload).not.toHaveProperty('backend');
  expect(prisma.workflow.update).not.toHaveBeenCalled();
  expect((await chatContextFor('owner', 'p1', { action: 'compact' }, viewer)).status).toBe(202);
  expect(sent('chat-compact')[0]).toMatchObject({ engine: 'codex', model: router, ownerTurn: true });
  expect(await chatHandoffFor('owner', 'p1', { mode: 'clear' }, viewer)).toMatchObject({ status: 202 });
  expect(sent('chat-send').at(-1)).toMatchObject({ backend: 'fireworks', model: router, ownerTurn: true, permissionMode: 'dontAsk', brokerMcp: { connectors: 'none' } });
  expect(sent('chat-send').at(-1)).not.toHaveProperty('codexGateway');
  flags.box = FW;
  expect(await chatSendFor('owner', 'p1', message, viewer)).toMatchObject({ status: 409, body: { code: 'engine-refused' } });
  ld.migration = false;
  flags.box = { ...FW, models: [...FW.models, { id: router, label: 'Coding router', context: 64_000 }] };
  expect(await chatHandoffFor('owner', 'p1', { mode: 'clear' }, viewer)).toMatchObject({ status: 202 });
  expect(sent('chat-send').at(-1)).toMatchObject({ backend: 'fireworks', model: router });
  expect(sent('chat-send').at(-1)).not.toHaveProperty('codexGateway');
  expect((await chatSendFor('owner', 'p1', message, viewer)).status).toBe(202);
  expect(sent('chat-send').at(-1)).toMatchObject({ backend: 'fireworks', model: router });
  expect(sent('chat-send').at(-1)).not.toHaveProperty('engine', 'codex');
});

it('dispatches Bedrock handoffs without owner grants or a native gateway before and after rollback', async () => {
  readyClaudeMigration();
  caps.list = [...caps.list, 'chat-handoff-v1', 'chat-confined-mcp-v1'];
  storedOn('claude-chat', null, 'haiku', null, false, true);
  expect(await chatSendFor('owner', 'p1', { text: 'Start the native thread' }, viewer)).toMatchObject({ status: 202 });
  expect(sent('chat-send').at(-1)).toMatchObject({ engine: 'codex', model: CLAUDE_PINS.haiku, codexGateway: NATIVE_PROXY });
  ld.review = true;
  await vi.mocked(sendForProject).withImplementation(async (_host, type) => type === 'tmux-foreground-cmd'
    ? { cmd: 'bash', dead: false } : { queued: false, handoffCompleted: true }, async () => {
    for (const inCohort of [true, false]) {
      ld.migration = inCohort;
      expect(await chatHandoffFor('owner', 'p1', { mode: 'clear' }, viewer)).toMatchObject({ status: 202, body: { completed: true } });
      const payload = sent('chat-send').at(-1);
      expect(payload).toMatchObject({ ownerTurn: true, permissionMode: 'dontAsk', brokerMcp: { connectors: 'none' } });
      for (const field of ['codexGateway', 'requireFullPolicy', 'approvals', 'reviewBypass']) expect(payload).not.toHaveProperty(field);
    }
  });
});

it('reclaims a draft onto the same eligible Claude migration route with a stable receipt', async () => {
  readyClaudeMigration();
  storedOn('claude-chat', null, 'haiku', null, false, true);
  const sendId = 'd96a8d30-a065-4401-9b7e-2098d69b03b4';
  const draft = { text: 'Continue in Simple UI', sendId };
  expect(await chatReclaimFor('owner', 'p1', draft, viewer)).toMatchObject({ status: 202 });
  expect(sent('chat-send')[0]).toMatchObject({ engine: 'codex', model: CLAUDE_PINS.haiku, sendId,
    requireFullPolicy: true, ownerTurn: true, showEngineSwitch: true, choiceKey: expect.any(String) });
  expect(await chatSendFor('owner', 'p1', draft, viewer)).toMatchObject({ status: 202 });
  expect(sent('chat-send')[1]).toMatchObject({ sendId, choiceKey: sent('chat-send')[0].choiceKey });
});

it('requires an explicit Bedrock choice for Claude on the paid Vercel route in the cohort', async () => {
  readyClaudeMigration();
  const model = 'anthropic/claude-haiku-4.5';
  const codexGateway = 'https://termag.example/termag/api/cli/v1/inference/vercel/codex/v1';
  vercel.offered = true;
  vercel.launch.mockResolvedValue({ ok: true, model: { id: model }, codexGateway });
  storedOn('codex-chat', null, model, null, false, true);
  expect(await chatSendFor('owner', 'p1', { text: 'Continue' }, viewer))
    .toMatchObject({ status: 409, body: { code: 'claude-provider-choice' } });
  expect(sent('chat-send')).toHaveLength(0);
  expect(prisma.workflow.update).not.toHaveBeenCalled();
  expect((await chatSendFor('owner', 'p1', { text: 'Use Bedrock', model: 'haiku' }, viewer)).status).toBe(202);
  expect(sent('chat-send')[0]).toMatchObject({ engine: 'codex', model: CLAUDE_PINS.haiku, codexGateway: NATIVE_PROXY });
  expect(prisma.workflow.update).toHaveBeenLastCalledWith({ where: { id: 'wf1' }, data: { provider: 'claude-chat', backend: null, model: 'haiku' } });
  ld.migration = false;
  expect((await chatSendFor('owner', 'p1', { text: 'Continue' }, viewer)).status).toBe(202);
  expect(sent('chat-send').at(-1)).toMatchObject({ model, codexGateway });
});

it('passes the attended owner and the broker grant to Codex compact', async () => {
  const brokerSpy = vi.spyOn(await import('../services/chatConfinedMcp'), 'brokerMcpFor');
  const grant = { connectors: 'owner', broker: 'https://mcp.example.test', allow: [], deny: [] } as const;
  brokerSpy.mockResolvedValueOnce({ ...grant, allow: [], deny: [] });
  try {
    caps.list = [...ALL_CAPS, 'chat-context-v1', 'chat-codex-context-v1', 'chat-codex-mcp-v1', 'chat-confined-mcp-v1', 'chat-approvals-v1'];
    storedOn('codex-chat', null, 'gpt-6.2-sol', null, false, true);
    expect(await chatContextFor('owner', 'p1', { action: 'compact', workstream: 'main' }, viewer)).toMatchObject({ status: 202 });
    expect(brokerSpy).toHaveBeenCalledWith(expect.objectContaining({ engine: 'codex', isOwner: true }));
    expect(sent('chat-compact')).toEqual([expect.objectContaining({ engine: 'codex', model: 'us.openai.gpt-6.2-sol', codexGateway: GATEWAY, ownerTurn: true, brokerMcp: grant })]);
  } finally {
    brokerSpy.mockRestore();
  }
});

describe('a Codex chat in Lab', () => {
  it('claims the native thread and keeps chat sends out until the pane exits', async () => {
    caps.list = [...ALL_CAPS, 'chat-codex-resume-v1', 'project-files-v1'];
    caps.resume = true;
    // The chat's Project files and My files, granted to its box: the resume
    // claim must carry them so `termag space put --mine` works in Lab.
    files.value = { project: 'proj-files', mine: 'my-files' };
    storedOn('codex-chat', null, 'gpt-6.2-sol', null, false, true);
    const body = { workstream: 'main' };
    expect(await chatTerminalFor('owner', 'p1', body, viewer)).toEqual({
      status: 200, body: { resumed: true, sessionId: THREAD, settled: true },
    });
    expect(sent('chat-resume-claim')).toEqual([expect.objectContaining({
      engine: 'codex', model: 'us.openai.gpt-6.2-sol', codexGateway: GATEWAY, permissionMode: 'bypassPermissions',
      files: { project: 'proj-files', mine: 'my-files' },
    })]);
    expect(sent('tmux-send-keys')).toEqual([expect.objectContaining({
      keys: '"$HOME/.termag/chat-resume/p1--main"', literal: true, exact: true, withEnter: true,
    })]);
    expect(sent('chat-resume-release')).toEqual([expect.objectContaining({ park: true, seen: true })]);
    expect((await chatHistoryFor('owner', 'p1', body)).body).toMatchObject({ terminalHolds: true });
    expect(sent('chat-history').at(-1)).toMatchObject({ paneProbe: 'codex', resumeQueue: false });

    // A pending model change must not make the send miss the Codex still in Lab.
    expect(await chatSendFor('owner', 'p1', { ...body, model: 'sonnet', text: 'Wait for Lab first' }, viewer))
      .toMatchObject({ status: 409, body: { code: 'terminal-holds', error: expect.stringMatching(/^Codex/) } });
    expect(sent('chat-send')).toHaveLength(0);
    expect(await chatReclaimFor('owner', 'p1', body, viewer)).toMatchObject({ status: 200, body: { reclaimed: true, typed: true } });
    expect(sent('tmux-send-keys').at(-1)).toMatchObject({ keys: '/exit', literal: true, exact: true });
    expect(sent('chat-note-pane').map(p => p.paneProbe)).toEqual(['codex', 'shell']);
  });

  it('holds the chat when tmux names npm-installed Codex as node', async () => {
    caps.list = [...ALL_CAPS, 'chat-codex-resume-v1'];
    // tmux reports the npm launcher's Node process; the agent's probe resolves
    // it to this command line (agent/agent.js foregroundCommandLine).
    caps.pane = `node /usr/local/lib/node_modules/@openai/codex/bin/codex.js resume ${THREAD}`;
    storedOn('codex-chat', null, 'gpt-6.2-sol', null, false, true);
    const body = { workstream: 'main' };
    expect(await chatSendFor('owner', 'p1', { ...body, text: 'Wait for Lab' }, viewer))
      .toMatchObject({ status: 409, body: { code: 'terminal-holds', error: expect.stringMatching(/^Codex/) } });
    expect(sent('chat-send')).toHaveLength(0);
    expect(await chatReclaimFor('owner', 'p1', body, viewer)).toMatchObject({ status: 200, body: { reclaimed: true, typed: true } });
    expect(sent('tmux-send-keys').at(-1)).toMatchObject({ keys: '/exit', literal: true, exact: true });
    expect(sent('chat-note-pane').map(p => p.paneProbe)).toEqual(['codex', 'shell']);
  });

  it('holds a live Codex whose npm link sits under a path with spaces', async () => {
    caps.list = [...ALL_CAPS, 'chat-codex-resume-v1'];
    // /proc/<pid>/cmdline kept the spaced link whole and the box classified it
    // as Codex (agent/tmux-args.js processArgv); the flat line alone cannot be
    // parsed, so the classification is what holds the chat.
    caps.pane = `node /opt/Developer Tools/bin/codex resume ${THREAD}`;
    caps.codex = true;
    storedOn('codex-chat', null, 'gpt-6.2-sol', null, false, true);
    const body = { workstream: 'main' };
    expect(await chatSendFor('owner', 'p1', { ...body, text: 'Wait for Lab' }, viewer))
      .toMatchObject({ status: 409, body: { code: 'terminal-holds' } });
    expect(sent('chat-send')).toHaveLength(0);
    expect(await chatReclaimFor('owner', 'p1', body, viewer)).toMatchObject({ status: 200, body: { reclaimed: true, typed: true } });
    expect(sent('tmux-send-keys').at(-1)).toMatchObject({ keys: '/exit', literal: true, exact: true });
  });

  it('leaves an unrelated Node job alone when the box says it is not Codex', async () => {
    caps.list = [...ALL_CAPS, 'chat-codex-resume-v1'];
    // `node server.js --provider codex`: the box resolved the entry script and
    // classified it (agent/tmux-args.js foregroundCommandLine), which the old
    // argument scan read as Codex. Send must go through, and Return to chat
    // must type nothing into the server.
    caps.pane = 'node server.js --provider codex';
    caps.codex = false;
    storedOn('codex-chat', null, 'gpt-6.2-sol', null, false, true);
    const body = { workstream: 'main' };
    await chatSendFor('owner', 'p1', { ...body, text: 'go' }, viewer);
    expect(sent('chat-send')).toHaveLength(1);
    expect(await chatReclaimFor('owner', 'p1', body, viewer))
      .toMatchObject({ status: 409, body: { reclaimed: false, typed: false, reason: 'pane-busy' } });
    expect(sent('tmux-send-keys').filter(k => k.keys === '/exit')).toHaveLength(0);
  });

  it('returns Codex to the chat without the flag when there is no draft, and still refuses a draft', async () => {
    caps.list = [...ALL_CAPS, 'chat-codex-resume-v1'];
    caps.pane = 'codex';
    // A collaborator without chat-codex-enabled: an exit-only reclaim sends no
    // message, so it resolves no turn and must still get the pane back.
    ld.codex = false;
    storedOn('codex-chat', null, 'gpt-6.2-sol', null, false, true);
    const body = { workstream: 'main' };
    expect(await chatReclaimFor('owner', 'p1', body, viewer)).toMatchObject({ status: 200, body: { reclaimed: true, typed: true } });
    expect(sent('tmux-send-keys').at(-1)).toMatchObject({ keys: '/exit', literal: true, exact: true });
    expect(sent('chat-send')).toHaveLength(0);
    // A draft is a Codex turn: the flag is still required, before any exit keys.
    caps.pane = 'codex';
    expect(await chatReclaimFor('owner', 'p1', { ...body, text: 'back to the chat' }, viewer))
      .toMatchObject({ status: 403, body: { code: 'codex-off' } });
    expect(sent('tmux-send-keys').filter(k => k.keys === '/exit')).toHaveLength(1);
  });

  it('requires an updated box and Full access before claiming the thread', async () => {
    storedOn('codex-chat', null, 'gpt-6.2-sol');
    expect(await chatTerminalFor('owner', 'p1', {}, viewer)).toMatchObject({ status: 409, body: { code: 'runner-update' } });
    caps.list = [...ALL_CAPS, 'chat-codex-resume-v1'];
    expect(await chatTerminalFor('owner', 'p1', {}, viewer)).toMatchObject({ status: 403, body: { code: 'codex-resume-access' } });
    expect(sent('chat-resume-claim')).toHaveLength(0);
  });
});

it("delivers an ask reply on the thread's Vercel model and refuses an old agent", async () => {
  storedOn('claude-chat', 'vercel', 'meta/muse-ember', ASK_THREAD);
  caps.list = ASK_CAPS;
  const body = { workstream: 'main', text: 'and this?' };
  expect(await chatSendFor('owner', 'p1', body, viewer)).toMatchObject({ status: 409, body: { code: 'vercel_unavailable' } });
  expect(sent('chat-send')).toEqual([]);
  caps.list = [...ASK_CAPS, 'ask-backend-v1', 'vercel-gateway-v1'];
  const launch = { backend: 'vercel', model: 'meta/muse-ember', fastModel: 'meta/muse-ember', context: 1_048_576, models: 'W10=' } as const;
  vi.mocked(vercelLaunchFor).mockResolvedValueOnce({ ok: true, launch });
  expect((await chatSendFor('owner', 'p1', body, viewer)).status).toBe(202);
  expect(sent('chat-send')[0]).toMatchObject({ ...launch, ask: { threadId: 'thread00001' } });
  expect(sent('chat-send')[0]).not.toHaveProperty('showEngineSwitch');
});

it('switches a Codex ask to Claude Code on Vercel after its access check', async () => {
  const model = 'meta/muse-ember';
  const body = { workstream: 'main', text: 'try Muse Ember', backend: 'vercel', model };
  storedOn('codex-chat', null, 'gpt-6.2-sol', ASK_THREAD);
  caps.list = ASK_CAPS;
  expect(await chatSendFor('owner', 'p1', body, viewer)).toMatchObject({ status: 409, body: { code: 'vercel_unavailable' } });
  expect(prisma.workflow.update).not.toHaveBeenCalled();

  caps.list = [...ASK_CAPS, 'ask-backend-v1', 'vercel-gateway-v1'];
  const launch = { backend: 'vercel', model, fastModel: model, context: 1_048_576, models: 'W10=' } as const;
  vi.mocked(vercelLaunchFor).mockResolvedValueOnce({ ok: true, launch });
  expect((await chatSendFor('owner', 'p1', body, viewer)).status).toBe(202);
  expect(sent('chat-send')).toHaveLength(1);
  expect(sent('chat-send')[0]).toMatchObject({ ...launch, ask: { threadId: 'thread00001' } });
  expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf1' }, data: { provider: 'claude-chat', backend: 'vercel', model } });
});

it.each(['claude-chat', 'codex-chat'])('accepts an explicit Gateway pick on a completed %s automation run', async provider => {
  const model = 'meta/muse-ember';
  const workstream = 'run-20261124-0800';
  const body = { workstream, text: 'follow up', backend: 'vercel', model };
  storedOn(provider, null, null, null, false, false, workstream);
  caps.list = [...ALL_CAPS, 'vercel-gateway-v1'];
  const refused = { ok: false, status: 403, body: { error: 'Vercel AI Gateway is off for this box owner.', code: 'backend-off' } } as const;
  vi.mocked(vercelLaunchFor).mockResolvedValueOnce(refused);
  expect(await chatSendFor('owner', 'p1', body, viewer)).toMatchObject({ status: refused.status, body: refused.body });
  expect(sent('chat-send')).toHaveLength(0);
  expect(prisma.workflow.update).not.toHaveBeenCalled();

  const launch = { backend: 'vercel', model, fastModel: model } as const;
  vi.mocked(vercelLaunchFor).mockResolvedValueOnce({ ok: true, launch });
  expect((await chatSendFor('owner', 'p1', body, viewer)).status).toBe(202);
  expect(vercelLaunchFor).toHaveBeenLastCalledWith('owner', 'box1', caps.list, model);
  expect(sent('chat-send')[0]).toMatchObject({ ...launch, workstream });
  expect(prisma.workflow.update).toHaveBeenCalledWith({
    where: { id: 'wf1' },
    data: { ...(provider === 'codex-chat' && { provider: 'claude-chat' }), backend: 'vercel', model },
  });
});

it('only offers Vercel in an ask when its box is eligible and the owner has a key', async () => {
  storedOn('claude-chat', null, 'opus', ASK_THREAD);
  const history = () => chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer);
  caps.list = ASK_CAPS;
  expect(await history()).toMatchObject({ status: 200 });
  expect(vercelBoxAccess).not.toHaveBeenCalled();

  caps.list = [...ASK_CAPS, 'ask-backend-v1', 'vercel-gateway-v1'];
  vi.mocked(vercelBoxAccess).mockResolvedValueOnce({ ok: false, error: 'Vercel AI Gateway requires a box without shared projects.' });
  const refused = await history();
  expect(refused.status).toBe(200);
  expect(refused.body).not.toHaveProperty('askVercel');
  expect(vercelBoxAccess).toHaveBeenCalledWith('owner', 'box1');
  expect(prisma.userCredential.findUnique).not.toHaveBeenCalled();

  // An eligible box without the owner's saved credential still cannot run a Gateway ask
  // (vercelLaunchFor fails with vercel-key-required), so the composer does not offer it.
  const eligible = { ok: true, box: { id: 'box1' } as never } as const;
  vi.mocked(vercelBoxAccess).mockResolvedValueOnce(eligible).mockResolvedValueOnce(eligible);
  prisma.userCredential.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ provider: 'vercel-gateway' });
  expect((await history()).body).not.toHaveProperty('askVercel');
  expect(await history()).toMatchObject({ status: 200, body: { askVercel: true } });
});

it('offers Gateway models in an automation chat with an eligible box and a saved key', async () => {
  const workstream = 'run-20261124-0800';
  storedOn('claude-chat', null, 'sonnet', null, false, false, workstream);
  const history = () => chatHistoryFor('owner', 'p1', { workstream }, viewer);
  expect((await history()).body).not.toHaveProperty('automationVercel');
  expect(vercelBoxAccess).not.toHaveBeenCalled();

  caps.list = [...ALL_CAPS, 'vercel-gateway-v1'];
  vi.mocked(vercelBoxAccess).mockResolvedValueOnce({ ok: false, error: 'Vercel AI Gateway is off for this box owner.' });
  expect((await history()).body).not.toHaveProperty('automationVercel');
  expect(prisma.userCredential.findUnique).not.toHaveBeenCalled();

  const eligible = { ok: true, box: { id: 'box1' } as never } as const;
  vi.mocked(vercelBoxAccess).mockResolvedValueOnce(eligible).mockResolvedValueOnce(eligible);
  prisma.userCredential.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ provider: 'vercel-gateway' });
  expect((await history()).body).not.toHaveProperty('automationVercel');
  expect(await history()).toMatchObject({ status: 200, body: { automationVercel: true } });
  expect(vercelBoxAccess).toHaveBeenLastCalledWith('owner', 'box1');
});

it('offers goal editing in a Codex chat only while Codex is on for the viewer', async () => {
  // goalControls says the chat is goal-capable (the composer's typed `/goal` guard keeps attachments
  // out of the objective); goalEditing additionally needs Codex on for a Codex engine, because a goal's
  // Save runs codexTurn, which refuses every send to a chat already on Codex while the flag is off
  // (codex-off). Off, the chat still reads and still rejects `/goal` attachments, but offers no editor
  // (Devin, #2773).
  caps.list = [...ALL_CAPS, 'chat-goals-v1'];
  storedOn('codex-chat', null, 'gpt-6.2-sol', null, false, true);
  const history = () => chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer);
  expect(await history()).toMatchObject({ status: 200, body: { goalControls: true, goalEditing: true } });

  ld.codex = false;
  expect(await history()).toMatchObject({ status: 200, body: { goalControls: true, goalEditing: false } });
});

describe('a chat send that picks Codex', () => {
  it.each([
    { label: 'a saved Vercel chat', storedBackend: 'vercel', body: {} },
    { label: 'an older client', storedBackend: null, body: { backend: 'vercel', model: 'claude-code/meta/muse-ember[1m]' } },
  ])('runs $label on Codex and saves the model only after start', async ({ storedBackend, body }) => {
    const model = 'meta/muse-ember';
    const codexGateway = 'https://termag.example/codex/v1';
    storedOn('claude-chat', storedBackend, storedBackend ? model : 'sonnet', null, false, true);
    vercel.offered = true;
    caps.list = [...ALL_CAPS, 'chat-codex-vercel-v1'];
    vercel.launch.mockResolvedValue({ ok: true, model: { id: model }, codexGateway });

    caps.neverStarted = true;
    const message = { text: 'keep the Gateway model', ...body };
    expect((await chatSendFor('owner', 'p1', message, viewer)).status).toBe(202);
    expect(sent('chat-send')[0]).toMatchObject({ engine: 'codex', model, codexGateway, showEngineSwitch: true });
    expect(prisma.workflow.update).not.toHaveBeenCalled();

    caps.neverStarted = false;
    expect((await chatSendFor('owner', 'p1', message, viewer)).status).toBe(202);
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf1' }, data: { provider: 'codex-chat', backend: null, model } });
  });

  it('refuses a saved Gateway model when Codex cannot run it', async () => {
    storedOn('claude-chat', 'vercel', 'example/unavailable', null, false, true);
    vercel.offered = true;
    vercel.launch.mockResolvedValue({ ok: false, status: 409, body: { code: 'backend-unavailable' } });
    expect(await chatSendFor('owner', 'p1', { text: 'continue' }, viewer)).toMatchObject({ status: 409, body: { code: 'backend-unavailable' } });
    expect(sent('chat-send')).toHaveLength(0);
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it('persists a Vercel model on Codex and uses the same gateway for ordinary follow-ups', async () => {
    const model = 'meta/muse-ember';
    const codexGateway = 'https://termag.example/termag/api/cli/v1/inference/vercel/codex/v1';
    storedOn('claude-chat', null, 'sonnet', null, false, true);
    vercel.offered = true;
    caps.list = [...ALL_CAPS, 'chat-codex-vercel-v1'];
    vercel.launch.mockResolvedValue({ ok: true, model: { id: model, efforts: ['high'] }, codexGateway });
    vi.stubEnv('CODEX_BEDROCK_MODELS', '');
    expect((await chatSendFor('owner', 'p1', { text: 'first', backend: 'codex', model, effort: 'high' }, viewer)).status).toBe(202);
    expect(vercel.launch).toHaveBeenCalledWith('owner', 'box1', caps.list, model);
    expect(sent('chat-send')[0]).toMatchObject({ engine: 'codex', model, effort: 'high', codexGateway });
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf1' }, data: { provider: 'codex-chat', backend: null, model } });

    storedOn('codex-chat', null, model, null, false, true);
    prisma.workflow.update.mockClear();
    expect((await chatSendFor('owner', 'p1', { text: 'follow-up', effort: 'max' }, viewer)).status).toBe(202);
    expect(sent('chat-send')[1]).toMatchObject({ engine: 'codex', model, codexGateway });
    expect(sent('chat-send')[1]).not.toHaveProperty('effort');
    expect(prisma.workflow.update).not.toHaveBeenCalled();

    vercel.offered = false;
    expect(await chatSendFor('owner', 'p1', { text: 'another follow-up' }, viewer)).toMatchObject({ status: 403, body: { code: 'backend-off' } });
    expect(sent('chat-send')).toHaveLength(2);
  });

  it('refuses Codex on Vercel in a read-only chat and an ask thread', async () => {
    const choice = { text: 'pick', backend: 'codex', model: 'meta/muse-ember' };
    vercel.offered = true;
    caps.list = [...ASK_CAPS, 'chat-codex-vercel-v1'];
    storedOn('claude-chat', null, 'sonnet');
    expect(await chatSendFor('owner', 'p1', choice, viewer)).toMatchObject({ status: 409, body: { code: 'codex-refused' } });
    storedOn('claude-chat', null, 'sonnet', ASK_THREAD);
    expect(await chatSendFor('owner', 'p1', choice, viewer)).toMatchObject({ status: 409, body: { code: 'codex-refused' } });
    expect(sent('chat-send')).toHaveLength(0);
    expect(vercel.launch).not.toHaveBeenCalled();
  });

  it('refuses an image on a text-only Gateway model even when the box supports images', async () => {
    const model = 'deepseek/deepseek-v4-pro';
    storedOn('claude-chat', null, 'sonnet', null, false, true);
    vercel.offered = true;
    caps.list = [...ALL_CAPS, 'chat-codex-vercel-v1', 'chat-images-v1', 'chat-codex-images-v1'];
    vercel.launch.mockResolvedValue({ ok: true, model: { id: model, imageInput: false }, codexGateway: 'https://termag.example/codex/v1' });
    expect(await chatSendFor('owner', 'p1', {
      text: 'Read the attachment', backend: 'codex', model, images: [{ data: 'iVBORw0KGgo=' }],
    }, viewer)).toMatchObject({ status: 409, body: { code: 'images-unsupported' } });
    expect(sent('chat-send')).toHaveLength(0);
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it('delivers orchestrator mode on a supported box and asks for an update on an older box', async () => {
    storedOn('codex-chat', null, 'gpt-6.2-sol', null, true);
    const body = { workstream: 'main', text: 'Coordinate the guide update' };
    caps.list = [...ALL_CAPS, 'chat-orchestrator-v1'];
    expect(await chatSendFor('owner', 'p1', body, viewer)).toMatchObject({ status: 409, body: { code: 'runner-update' } });
    expect(sent('chat-send')).toEqual([]);
    caps.list = [...ALL_CAPS, 'chat-codex-orchestrator-v1'];
    expect((await chatSendFor('owner', 'p1', body, viewer)).status).toBe(202);
    expect(sent('chat-send')[0]).toMatchObject({ engine: 'codex', orchestrator: true });
  });

  it("switches a Claude chat onto Codex's GPT model: the codex engine, its us. profile, effort and the gateway on the send, codex-chat on the row", async () => {
    storedOn('claude-chat', null, 'sonnet');
    const r = await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', backend: 'codex', model: 'gpt-6.2-astra', effort: 'max' }, viewer);
    expect(r.status).toBe(202);
    const s = sent('chat-send')[0];
    expect(s).toMatchObject({ engine: 'codex', model: 'us.openai.gpt-6.2-astra', effort: 'max', codexGateway: GATEWAY });
    expect(s).not.toHaveProperty('backend');
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf1' }, data: { provider: 'codex-chat', backend: null, model: 'gpt-6.2-astra' } });
  });

  it.each([
    { name: 'attested owner Full', trusted: true, capable: true, expected: true },
    { name: 'older worker', trusted: true, capable: false, expected: false },
    { name: 'read only', trusted: false, capable: true, expected: false },
  ])('checks rollout policy for $name without rewriting the requested access', async ({ trusted, capable, expected }) => {
    storedOn('claude-chat', null, 'sonnet', null, false, trusted);
    caps.list = capable ? [...ALL_CAPS, 'chat-codex-full-policy-v1'] : ALL_CAPS;
    expect(await chatSendFor('owner', 'p1', { text: 'hi', backend: 'codex', model: 'gpt-6-luna' }, viewer)).toMatchObject({ status: 202 });
    const payload = sent('chat-send')[0];
    expect(payload.permissionMode).toBe(trusted ? 'bypassPermissions' : 'dontAsk');
    expect(payload.requireFullPolicy).toBe(expected ? true : undefined);
  });

  it('returns a stale duplicate receipt without overwriting the current model', async () => {
    storedOn('claude-chat', null, 'sonnet');
    const send = vi.mocked(sendForProject);
    const original = send.getMockImplementation()!;
    send.mockImplementation(async (...args) => args[1] === 'chat-send'
      ? { queued: true, position: 1, duplicate: true, staleChoice: true }
      : original(...args));
    try {
      const answer = await chatSendFor('owner', 'p1', { text: 'retry', sendId: 'retry-model-1', backend: 'codex', model: 'gpt-6-luna' }, viewer);
      expect(answer).toMatchObject({ status: 202, body: { duplicate: true } });
      expect(sent('chat-send')[0]).toMatchObject({ sendId: 'retry-model-1', choiceKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
      expect(prisma.workflow.update).not.toHaveBeenCalled();
    } finally {
      send.mockImplementation(original);
    }
  });

  it('requests legacy titles on older workers and same-route labels on capable workers', async () => {
    storedOn('codex-chat', null, 'gpt-6.2-sol', null, false, true);
    const send = () => chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi' }, viewer);
    expect((await send()).status).toBe(202);
    expect(sent('chat-send')[0]).toHaveProperty('titles', true);
    expect(sent('chat-send')[0]).not.toHaveProperty('headings');
    caps.list = [...ALL_CAPS, 'chat-codex-labels-v1'];
    expect((await send()).status).toBe(202);
    expect(sent('chat-send')[1]).toMatchObject({ titles: true, headings: true });
  });

  it('keeps a Codex chat on its model for a send that names none, and writes nothing', async () => {
    storedOn('codex-chat', null, 'gpt-6-luna');
    expect((await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', effort: 'high' }, viewer)).status).toBe(202);
    expect(sent('chat-send')[0]).toMatchObject({ engine: 'codex', model: 'us.openai.gpt-6-luna', effort: 'high', codexGateway: GATEWAY });
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it('blocks new and stored Astra picks when the Astra flag is off and lets the chat switch to Sol', async () => {
    ld.astra = false;
    const body = { workstream: 'main', text: 'hi' };
    storedOn('claude-chat', null, 'sonnet');
    expect(await chatSendFor('owner', 'p1', { ...body, backend: 'codex', model: 'gpt-6.2-astra' }, viewer))
      .toMatchObject({ status: 403, body: { code: 'codex-astra-off' } });
    storedOn('codex-chat', null, 'gpt-6.2-astra');
    expect(await chatSendFor('owner', 'p1', body, viewer)).toMatchObject({ status: 403, body: { code: 'codex-astra-off' } });
    expect(sent('chat-send')).toEqual([]);
    expect(prisma.workflow.update).not.toHaveBeenCalled();

    expect((await chatSendFor('owner', 'p1', { ...body, backend: 'codex', model: 'gpt-6.2-sol' }, viewer)).status).toBe(202);
    expect(sent('chat-send')[0]).toMatchObject({ model: 'us.openai.gpt-6.2-sol' });
  });

  it.each([[true, 'gpt-6.2-astra'], [false, 'gpt-6.2-sol']])('reports and uses the available Codex default with Astra access %s', async (astra, model) => {
    ld.astra = astra;
    vi.stubEnv('CODEX_DEFAULT_MODEL', 'gpt-6.2-astra');
    storedOn('codex-chat', null, null);
    expect(await chatHistoryFor('owner', 'p1', {}, viewer)).toMatchObject({ status: 200, body: { model } });
    expect((await chatSendFor('owner', 'p1', { text: 'hi' }, viewer)).status).toBe(202);
    expect(sent('chat-send')[0]).toMatchObject({ model: `us.openai.${model}` });
  });

  it('returns a held message to the sender when Astra is the only model and access is off', async () => {
    ld.astra = false;
    vi.stubEnv('CODEX_BEDROCK_MODELS', 'gpt-6.2-astra=us.openai.gpt-6.2-astra');
    storedOn('codex-chat', null, null);
    const outcome = await deliverHeldMessage({
      id: 'cmheld0000000000000000001', projectId: 'p1', workstreamId: 'ws1', senderId: 'owner',
      text: 'hi', model: null, backend: null, error: null,
    });
    expect(outcome).toEqual({ kind: 'refused', error: expect.stringContaining('Astra is unavailable') });
    expect(sent('chat-send')).toEqual([]);
  });

  it("always pins a model: no pick runs CODEX_DEFAULT_MODEL's profile, and so does a stored model no longer offered", async () => {
    storedOn('claude-chat', null, null);
    await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', backend: 'codex' }, viewer);
    expect(sent('chat-send')[0]).toMatchObject({ engine: 'codex', model: 'us.openai.gpt-6.2-sol' });
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf1' }, data: { provider: 'codex-chat', backend: null, model: null } });
    vi.mocked(sendForProject).mockClear();
    storedOn('codex-chat', null, 'gpt-6.1-sol');
    await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi' }, viewer);
    expect(sent('chat-send')[0]).toMatchObject({ engine: 'codex', model: 'us.openai.gpt-6.2-sol' });
  });

  it('refuses a Codex send on an orchestrator whose env names no Codex model', async () => {
    vi.stubEnv('CODEX_BEDROCK_MODELS', '');
    storedOn('codex-chat', null, 'gpt-6.2-sol');
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi' }, viewer)).toMatchObject({ status: 503, body: { code: 'codex-unconfigured' } });
    storedOn('claude-chat', null, 'sonnet');
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', backend: 'codex' }, viewer)).toMatchObject({ status: 503, body: { code: 'codex-unconfigured' } });
    expect(sent('chat-send')).toHaveLength(0);
  });

  it('takes a Codex chat back to Claude on a Claude pick, and to Fireworks on a Fireworks one', async () => {
    storedOn('codex-chat', null, 'gpt-6.1-sol');
    expect((await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', model: 'opus' }, viewer)).status).toBe(202);
    expect(sent('chat-send')[0]).not.toHaveProperty('engine');
    expect(sent('chat-send')[0].model).toMatch(/opus/);
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf1' }, data: { provider: 'claude-chat', backend: null, model: 'opus' } });
    vi.mocked(sendForProject).mockClear();
    expect((await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', backend: 'fireworks', model: KIMI }, viewer)).status).toBe(202);
    expect(sent('chat-send')[0]).toMatchObject({ backend: 'fireworks', model: KIMI });
    expect(prisma.workflow.update).toHaveBeenLastCalledWith({ where: { id: 'wf1' }, data: { provider: 'claude-chat', backend: 'fireworks', model: KIMI } });
  });

  it('refuses while chat-codex-enabled is off for the sender, an unknown model, and an agent without chat-codex-v2', async () => {
    storedOn('claude-chat', null, 'sonnet');
    ld.codex = false;
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', backend: 'codex' }, viewer)).toMatchObject({ status: 403, body: { code: 'codex-off' } });
    ld.codex = true;
    expect((await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', backend: 'codex', model: 'gpt-6.1-sol' }, viewer)).status).toBe(400);
    caps.list = ALL_CAPS.filter(c => c !== 'chat-codex-v2');
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', backend: 'codex' }, viewer)).toMatchObject({ status: 409, body: { code: 'engine-missing' } });
    expect(sent('chat-send')).toHaveLength(0);
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it('is a kill switch: with chat-codex-enabled off, a Codex chat\'s follow-up that picks nothing is refused too, and a Claude pick takes it back', async () => {
    storedOn('codex-chat', null, 'gpt-6.1-sol');
    ld.codex = false;
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'and now?' }, viewer)).toMatchObject({ status: 403, body: { code: 'codex-off' } });
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'and now?', effort: 'high' }, viewer)).toMatchObject({ status: 403, body: { code: 'codex-off' } });
    expect(sent('chat-send')).toHaveLength(0);
    expect(prisma.workflow.update).not.toHaveBeenCalled();
    expect((await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', model: 'sonnet' }, viewer)).status).toBe(202);
    expect(sent('chat-send')[0]).not.toHaveProperty('engine');
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf1' }, data: { provider: 'claude-chat', backend: null, model: 'sonnet' } });
  });

  it("reads chat-codex-enabled with the project's box, as the thread's asks and the gateway do: a box-targeted off refuses here too", async () => {
    // On for the person, off for this box (a box-targeted rule): only a read that names the box sees it.
    ld.codex = (box: unknown) => !(box && (box as { id?: string }).id === 'box1');
    const onBox = (askThread: unknown) => {
      prisma.project.findUnique.mockResolvedValue({
        name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
        instance: { hostHome: '/home/owner', userId: 'owner', id: 'box1', name: 'devbox', kind: 'owned' },
        workflows: [{ id: 'wf1', provider: 'codex-chat', backend: null, model: 'gpt-6.2-sol', workstream: { id: 'ws1', name: 'main', askThread } }],
      });
    };
    onBox(null);
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'and now?' }, viewer)).toMatchObject({ status: 403, body: { code: 'codex-off' } });
    caps.list = ASK_CAPS;
    onBox(ASK_THREAD);
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'and this?' }, viewer)).toMatchObject({ status: 409, body: { code: 'codex-refused', error: expect.stringContaining('chat-codex-enabled') } });
    expect(sent('chat-send')).toHaveLength(0);
    const { boolVariation } = await import('../services/featureFlags');
    const reads = vi.mocked(boolVariation).mock.calls.filter(c => c[0] === 'chat-codex-enabled');
    expect(reads.length).toBeGreaterThan(0);
    for (const c of reads) expect(c[3]).toMatchObject({ id: 'box1', name: 'devbox', kind: 'owned' });
    // Another box the rule doesn't name: the same send runs.
    ld.codex = (box: unknown) => !(box && (box as { id?: string }).id === 'other');
    expect((await chatSendFor('owner', 'p1', { workstream: 'main', text: 'and this?' }, viewer)).status).toBe(202);
  });

  it("an ask's chat on Codex (its thread started on a Codex chat's model) runs a person's message there with ask-codex-v1, and is refused without it", async () => {
    const askThread = { id: 'thread00001', workstream: 'main', baseSha: null, repoName: null, targetPr: null, targetBranch: null, parentProjectId: null, parentWorkstream: null, parentClaudeSession: null, originUser: { id: 'owner', displayName: 'O', unixUsername: 'owner', googleEmail: 'o@example.com' } };
    storedOn('codex-chat', null, 'gpt-6.1-sol', askThread);
    caps.list = [...ALL_CAPS, 'ask-chat-v1'];
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'and this?' }, viewer)).toMatchObject({ status: 409, body: { code: 'codex-refused', error: expect.stringContaining("can't run an ask's chat on Codex yet") } });
    expect(sent('chat-send')).toHaveLength(0);
    caps.list = [...ALL_CAPS, 'ask-chat-v1', 'ask-model-v1', 'ask-codex-v1'];
    expect((await chatSendFor('owner', 'p1', { workstream: 'main', text: 'and this?' }, viewer)).status).toBe(202);
    expect(sent('chat-send')[0]).toMatchObject({ engine: 'codex', codexGateway: GATEWAY, ask: { threadId: 'thread00001' } });
  });

  it("refuses a Codex message in an ask chat whose model choice is off, as the thread's asks are", async () => {
    storedOn('codex-chat', null, 'gpt-6.1-sol', ASK_THREAD);
    caps.list = ASK_CAPS;
    ld.askModelChoice = false;
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'and this?', backend: 'codex', model: 'gpt-6.2-sol' }, viewer))
      .toMatchObject({ status: 409, body: { code: 'codex-refused', error: expect.stringContaining('ask-model-choice-enabled') } });
    expect(sent('chat-send')).toHaveLength(0);
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it("refuses a Codex ask chat's follow-up that picks nothing while the model choice is off", async () => {
    storedOn('codex-chat', null, 'gpt-6.1-sol', ASK_THREAD);
    caps.list = ASK_CAPS;
    ld.askModelChoice = false;
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'and now?' }, viewer))
      .toMatchObject({ status: 409, body: { code: 'codex-refused', error: expect.stringContaining('ask-model-choice-enabled') } });
    expect(sent('chat-send')).toHaveLength(0);
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it("refuses a Codex ask chat's switch to Fireworks while ask-fireworks-enabled is off", async () => {
    storedOn('codex-chat', null, 'gpt-6.1-sol', ASK_THREAD);
    caps.list = ASK_CAPS;
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'go', backend: 'fireworks', model: KIMI }, viewer))
      .toMatchObject({ status: 409, body: { code: 'fireworks_unavailable', error: expect.stringContaining('ask-fireworks-enabled') } });
    expect(sent('chat-send')).toHaveLength(0);
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it("refuses Codex in a Cursor review's chat, which can't switch engine", async () => {
    storedOn('cursor-chat', null, null);
    caps.list = [...ALL_CAPS, 'chat-cursor-v1'];
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', backend: 'codex' }, viewer)).toMatchObject({ status: 409, body: { code: 'codex-refused' } });
  });

  it('switches to Ergo, resumes with the same profile, and rejects image attachments', async () => {
    vi.stubEnv('CODEX_BEDROCK_MODELS', `${CODEX_ENV.CODEX_BEDROCK_MODELS},ergo-1.0=us.amazon.ergo-1.0`);
    caps.list = [...ALL_CAPS, 'chat-images-v1', 'chat-codex-images-v1', 'chat-codex-resume-v1'];
    storedOn('claude-chat', null, 'sonnet', null, false, true);
    const pick = { workstream: 'main', backend: 'codex', model: 'ergo-1.0' };
    expect(await chatSendFor('owner', 'p1', { text: 'switch', ...pick }, viewer)).toMatchObject({ status: 202 });
    expect(prisma.workflow.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { provider: 'codex-chat', backend: null, model: 'ergo-1.0' },
    }));
    storedOn('codex-chat', null, 'ergo-1.0', null, false, true);
    expect((await chatSendFor('owner', 'p1', { text: 'follow up' }, viewer)).status).toBe(202);
    expect(sent('chat-send')).toHaveLength(2);
    for (const job of sent('chat-send')) expect(job).toMatchObject({ engine: 'codex', model: 'us.amazon.ergo-1.0', codexGateway: GATEWAY });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
    expect(await chatSendFor('owner', 'p1', { text: 'look', images: [{ mediaType: 'image/png', data: png }] }, viewer))
      .toMatchObject({ status: 409, body: { code: 'images-unsupported' } });
    expect(sent('chat-send')).toHaveLength(2);
    caps.resume = true;
    expect((await chatTerminalFor('owner', 'p1', { workstream: 'main' }, viewer)).status).toBe(200);
    expect(sent('chat-resume-claim')).toEqual([expect.objectContaining({ engine: 'codex', model: 'us.amazon.ergo-1.0', codexGateway: GATEWAY })]);
  });

  it('sends a Codex chat\'s images to a box that takes them (chat-codex-images-v1), and says an older one needs an update', async () => {
    storedOn('codex-chat', null, null);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
    caps.list = [...ALL_CAPS, 'chat-images-v1'];
    const old = await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', images: [{ mediaType: 'image/png', data: png }] }, viewer);
    expect(old).toMatchObject({ status: 409, body: { code: 'images-unsupported' } });
    expect(sent('chat-send')).toHaveLength(0);
    caps.list = [...ALL_CAPS, 'chat-images-v1', 'chat-codex-images-v1'];
    const r = await chatSendFor('owner', 'p1', { workstream: 'main', text: 'what is this?', images: [{ mediaType: 'image/png', data: png }] }, viewer);
    expect(r.status).toBe(202);
    expect(sent('chat-send')[0]).toMatchObject({ engine: 'codex', text: 'what is this?', images: [{ mediaType: 'image/png', data: png }] });
  });

  it('keeps the existing Claude PDF composer and delivery available with the feature capabilities', async () => {
    storedOn('claude-chat', null, 'sonnet', null, false, true);
    caps.list = [...ALL_CAPS, 'chat-images-v1', 'chat-pdfs-v1', 'chat-codex-images-v1',
      'chat-codex-full-policy-v1', 'chat-codex-genui-v1', 'chat-codex-labels-v1'];
    const history = await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer);
    expect(history.body).toMatchObject({ pdfInput: true });
    const pdf = Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64');
    const images = [{ mediaType: 'application/pdf', data: pdf, name: 'a.pdf' }];
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'read the PDF', images }, viewer)).toMatchObject({ status: 202 });
    expect(sent('chat-send')[0]).toMatchObject({ images });
    expect(sent('chat-send')[0]).not.toHaveProperty('engine', 'codex');
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it('still refuses a PDF in a Codex chat: PDFs go to Claude\'s own models', async () => {
    storedOn('codex-chat', null, null);
    caps.list = [...ALL_CAPS, 'chat-images-v1', 'chat-pdfs-v1', 'chat-codex-images-v1'];
    const pdf = Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64');
    const r = await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', images: [{ mediaType: 'application/pdf', data: pdf, name: 'a.pdf' }] }, viewer);
    expect(r).toMatchObject({ status: 409, body: { code: 'pdfs-unsupported' } });
    expect(sent('chat-send')).toHaveLength(0);
  });
});

describe("an ask chat's history: whether its menu offers Codex's GPT models (askCodex)", () => {
  const history = async () => (await chatHistoryFor('owner', 'p1', { workstream: 'main' }, viewer)).body as Record<string, unknown>;

  it('offers them on a box with ask-codex-v1, Full access and both flags on, whether the thread is on Codex or Claude', async () => {
    caps.list = ASK_CAPS;
    storedOn('codex-chat', null, 'gpt-6.2-sol', ASK_THREAD);
    expect(await history()).toMatchObject({ model: 'gpt-6.2-sol', backend: 'codex', askCodex: true });
    storedOn('claude-chat', null, 'opus', ASK_THREAD);
    expect(await history()).toMatchObject({ askCodex: true });
  });

  it('offers none wherever a send would be refused: an older box, chat-codex-enabled or ask-model-choice-enabled off, no GPT models set up', async () => {
    storedOn('codex-chat', null, 'gpt-6.2-sol', ASK_THREAD);
    caps.list = [...ALL_CAPS, 'ask-chat-v1', 'ask-model-v1'];
    expect(await history()).not.toHaveProperty('askCodex');
    caps.list = ASK_CAPS;
    ld.codex = false;
    expect(await history()).not.toHaveProperty('askCodex');
    ld.codex = true;
    ld.askModelChoice = false;
    expect(await history()).not.toHaveProperty('askCodex');
    ld.askModelChoice = true;
    vi.stubEnv('CODEX_BEDROCK_MODELS', '');
    expect(await history()).not.toHaveProperty('askCodex');
  });

  it("is never said of a chat that isn't an ask's, whose menu follows the viewer's flag alone", async () => {
    storedOn('claude-chat', null, null);
    expect(await history()).not.toHaveProperty('askCodex');
  });

  it('a Claude ask chat with askCodex takes a GPT pick, and its next turn runs on that model', async () => {
    caps.list = ASK_CAPS;
    storedOn('claude-chat', null, 'opus', ASK_THREAD);
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'on gpt', backend: 'codex', model: 'gpt-6-luna' }, viewer)).toMatchObject({ status: 202 });
    expect(sent('chat-send')[0]).toMatchObject({ engine: 'codex', model: 'us.openai.gpt-6-luna', ask: { threadId: 'thread00001' } });
    expect(prisma.workflow.update).toHaveBeenCalledWith({ where: { id: 'wf1' }, data: expect.objectContaining({ provider: 'codex-chat', model: 'gpt-6-luna' }) });
  });

  it("keeps a rejected GPT switch off an ask's chat: a turn the box never started is no model switch (Devin on #2206)", async () => {
    // The runner's source-checkout refusal (agent/ask-chat.js codexSourceRefusal on a pull-request checkout) answers
    // notStarted: saving the GPT pick would make every follow-up fail the same way until the person switched back.
    caps.list = ASK_CAPS;
    caps.neverStarted = true;
    storedOn('claude-chat', null, 'opus', ASK_THREAD);
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'on gpt', backend: 'codex', model: 'gpt-6-luna' }, viewer)).toMatchObject({ status: 202, body: { notStarted: true } });
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it("keeps a Claude chat off Codex when its first turn never started, so its next message runs on Claude (Devin on #2206)", async () => {
    caps.neverStarted = true;
    storedOn('claude-chat', null, 'sonnet');
    expect(await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi', backend: 'codex', model: 'gpt-6.2-astra' }, viewer)).toMatchObject({ status: 202, body: { notStarted: true } });
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });
});

describe("a Codex chat's history", () => {
  it('reports the codex backend with its GPT model, or Codex\'s default model', async () => {
    storedOn('codex-chat', null, 'gpt-6-luna');
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' })).body).toMatchObject({ model: 'gpt-6-luna', backend: 'codex', effortInput: true });
    storedOn('codex-chat', null, null);
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' })).body).toMatchObject({ model: 'gpt-6.2-sol', backend: 'codex' });
    // A model no longer on the list (the OpenAI-login catalog's) reads as the default.
    storedOn('codex-chat', null, 'gpt-6.1-sol');
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' })).body).toMatchObject({ model: 'gpt-6.2-sol', backend: 'codex' });
  });

  it('offers images on a box whose runner hands them to Codex, never PDFs; a Claude chat says whether a GPT pick would take them', async () => {
    storedOn('codex-chat', null, null);
    caps.list = [...ALL_CAPS, 'chat-images-v1', 'chat-pdfs-v1'];
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' })).body).toMatchObject({ imageInput: false, pdfInput: false });
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' })).body).not.toHaveProperty('codexImageInput');
    caps.list = [...ALL_CAPS, 'chat-images-v1', 'chat-pdfs-v1', 'chat-codex-images-v1'];
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' })).body).toMatchObject({ imageInput: true, codexImageInput: true, pdfInput: false });
    storedOn('claude-chat', null, null);
    expect((await chatHistoryFor('owner', 'p1', { workstream: 'main' })).body).toMatchObject({ imageInput: true, codexImageInput: true, pdfInput: true });
  });
});
