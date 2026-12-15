// A session's own permissions and orchestrator choice (Workstream.chatReadOnly,
// chatOrchestrator; services/chatTrust.ts sessionChatTrust): a session kept
// read-only sends dontAsk under a trusted project and is never told to
// orchestrate, the composer hears why, and its owner lifts a `picked` ceiling
// from the session without touching the project's tick.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const CAPS = ['chat-runner-v1', 'chat-trust-v1', 'chat-orchestrator-v1'];

const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), update: vi.fn() },
  workstream: { findUnique: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })), update: vi.fn(async () => ({})) },
  // Joined chat members: none unless a test says.
  chatMember: { count: vi.fn(async () => 0), updateMany: vi.fn(async () => ({ count: 0 })) },
  // The raise and its confirms go in one transaction under the project's lock (Devin, Bugbot, #2672).
  $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
  $queryRaw: vi.fn(async () => []),
  chatResume: { findFirst: vi.fn(async () => null) },
  chatContinueLock: { findUnique: vi.fn(async () => null) },
  chatHeldMessage: { count: vi.fn(async () => 0) },
  chatTranscript: { findFirst: vi.fn(async () => null), count: vi.fn(async () => 0) },
  workflow: { update: vi.fn() },
  user: { findUnique: vi.fn(async () => ({ claudeGatewayEnabled: false })) },
}));
vi.mock('../db', () => ({ prisma }));
// What the box answers a chat-compact, when a test gives its own.
const compactReply = vi.hoisted(() => ({ next: null as null | (() => unknown) }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: CAPS })),
  isProjectAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async (_host: unknown, type: string) => {
    if (type === 'tmux-foreground-cmd') return { cmd: 'bash', dead: false };
    if (type === 'chat-history') return { running: false, sessionId: 'abcd1234-0000-0000-0000-000000000000', entries: [] };
    if (type === 'chat-compact' && compactReply.next) { const next = compactReply.next; compactReply.next = null; return next(); }
    return { queued: false, turnId: 't1' };
  }),
}));
const access = vi.hoisted(() => ({ isOwner: true }));
vi.mock('../services/sessionAccess', () => ({
  SessionAccessError: class extends Error { status = 403; },
  projectSessionAccess: vi.fn(async () => () => ({
    host: { userId: 'owner', instanceId: 'box1' }, isOwner: access.isOwner, session: 'owner_proj_agent',
    project: { ownerUsername: 'owner' },
  })),
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async () => false) }));
vi.mock('../services/automations/chatGate', () => ({ runChatRefusalFor: vi.fn(async () => null), RUN_CHAT_REFUSAL_TEXT: {} }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj/.worktrees/fix'),
  sessionName: vi.fn(() => 'owner_proj_agent_fix'),
}));

import { chatContextFor, chatHistoryFor, chatReclaimFor, chatSendFor, chatTrustFor, isolatedCompactRoutes } from './chat';
import { sendForProject } from '../services/agentRegistry';

const TRUSTED_AT = new Date('2026-11-01T00:00:00Z');

function stored(opts: { trustedAt?: Date | null; projectOrchestrator?: boolean; chatReadOnly?: string | null; chatOrchestrator?: boolean | null; provider?: string; backend?: string | null; kind?: string; workstream?: string; askThread?: boolean }) {
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: 'https://github.com/example-org/termag.git', kind: opts.kind ?? null,
    chatTrustedAt: opts.trustedAt === undefined ? TRUSTED_AT : opts.trustedAt, chatOrchestrator: opts.projectOrchestrator ?? false,
    instance: { id: 'box1', name: 'devbox', kind: 'ec2', hostHome: '/home/owner', userId: 'owner' },
    workflows: [{
      id: 'wf1', provider: opts.provider ?? 'claude-chat', backend: opts.backend ?? null, model: opts.provider === 'codex-chat' ? null : 'sonnet',
      workstream: {
        id: 'ws1', name: opts.workstream ?? 'fix', chatReadOnly: opts.chatReadOnly ?? null, chatOrchestrator: opts.chatOrchestrator ?? null,
        askThread: opts.askThread
          ? {
            id: 'thread1', workstream: 'main', baseSha: null, repoName: null, targetPr: null, targetBranch: null,
            parentProjectId: null, parentWorkstream: null, parentClaudeSession: null,
            originUser: { displayName: 'O', unixUsername: 'owner', googleEmail: 'o@example.com' },
          }
          : null,
      },
    }],
  });
}

const sent = () => vi.mocked(sendForProject).mock.calls.filter(c => c[1] === 'chat-send').map(c => c[2] as Record<string, unknown>);
const viewer = { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude' } as never;

beforeEach(() => {
  vi.clearAllMocks();
  access.isOwner = true;
  prisma.workflow.update.mockResolvedValue({});
});

describe('a session follow\'s update', () => {
  it('runs under the unattended ceiling, never bypass: auto on a runner with it, else read-only', async () => {
    const { FOLLOW_MARK } = await import('../services/prFollowMessage');
    const update = `[termag] Update on termag#2047: a conflict.${FOLLOW_MARK}This is an automatic update from termag`;
    stored({});
    expect((await chatSendFor('owner', 'p1', { workstream: 'fix', text: update }, viewer)).status).toBe(202);
    const { instanceAgentTransport } = await import('../services/agentRegistry');
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: [...CAPS, 'chat-auto-v1'] } as never);
    stored({});
    expect((await chatSendFor('owner', 'p1', { workstream: 'fix', text: update }, viewer)).status).toBe(202);
    stored({});
    expect((await chatSendFor('owner', 'p1', { workstream: 'fix', text: 'hi' }, viewer)).status).toBe(202);
    vi.mocked(instanceAgentTransport).mockImplementation(() => ({ capabilities: CAPS }) as never);
    expect(sent().map(p => p.permissionMode)).toEqual(['dontAsk', 'auto', 'bypassPermissions']);
  });

  it("is refused on a Codex chat before any box starts or turn is sent, and the follow ends (review, #2035)", async () => {
    const { FOLLOW_MARK } = await import('../services/prFollowMessage');
    const update = `[termag] Update on termag#2047: a conflict.${FOLLOW_MARK}This is an automatic update from termag`;
    // The follow's own send, as sendFollowUpdate makes it: refused in holdIfContinuing, before a parked box would start.
    stored({ provider: 'codex-chat' });
    const r = await chatSendFor('owner', 'p1', { workstream: 'fix', text: update }, viewer, { noLive: true, noContinue: true, agentWritten: true });
    expect(r).toMatchObject({ status: 409, body: { code: 'follow-codex' } });
    expect((r.body as { error: string }).error).toMatch(/Codex.*Claude model/);
    // An update held for a parked box, whose chat went to Codex before it went in.
    stored({ provider: 'codex-chat' });
    expect(await chatSendFor('owner', 'p1', { workstream: 'fix', text: update }, viewer, { delivering: true, noLive: true })).toMatchObject({ status: 409, body: { code: 'follow-codex' } });
    // What the delivery makes of it: the follow ends.
    const { followSendResult } = await import('./chat');
    expect(followSendResult(r).kind).toBe('gone');
    expect(sent()).toHaveLength(0);
  });

  it("is refused on a Self-hosted chat before the browser-only grant gate, and the follow ends", async () => {
    const { FOLLOW_MARK } = await import('../services/prFollowMessage');
    const update = `[termag] Update on termag#2047: a conflict.${FOLLOW_MARK}This is an automatic update from termag`;
    // The follow's own send, as sendFollowUpdate makes it: refused in holdIfContinuing, before the browser gate and
    // before a parked box would start.
    stored({ provider: 'pi-chat', backend: 'selfhost' });
    const r = await chatSendFor('owner', 'p1', { workstream: 'fix', text: update }, viewer, { noLive: true, noContinue: true, agentWritten: true });
    expect(r).toMatchObject({ status: 409, body: { code: 'follow-selfhost' } });
    expect((r.body as { error: string }).error).toMatch(/Self-hosted.*Claude model/);
    // An update held for a parked box, whose chat went to Self-hosted before it went in.
    stored({ provider: 'pi-chat', backend: 'selfhost' });
    expect(await chatSendFor('owner', 'p1', { workstream: 'fix', text: update }, viewer, { delivering: true, noLive: true })).toMatchObject({ status: 409, body: { code: 'follow-selfhost' } });
    // What the delivery makes of it: the follow ends.
    const { followSendResult } = await import('./chat');
    expect(followSendResult(r).kind).toBe('gone');
    expect(sent()).toHaveLength(0);
  });
});

describe('a managed run checkout (kind automation-checkout)', () => {
  it('never runs any workstream, main included, at bypass: auto on a runner with it, else read-only', async () => {
    const { instanceAgentTransport } = await import('../services/agentRegistry');
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: [...CAPS, 'chat-auto-v1'] } as never);
    stored({ kind: 'automation-checkout', workstream: 'main' });
    expect((await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi' }, viewer)).status).toBe(202);
    vi.mocked(instanceAgentTransport).mockImplementation(() => ({ capabilities: CAPS }) as never);
    stored({ kind: 'automation-checkout', workstream: 'main' });
    expect((await chatSendFor('owner', 'p1', { workstream: 'main', text: 'hi' }, viewer)).status).toBe(202);
    expect(sent().map(p => p.permissionMode)).toEqual(['auto', 'dontAsk']);
  });

  it("caps an ask in its chat thread the same way, trusted or not, and refuses a runner that can't (Cursor Security, #2432)", async () => {
    const { instanceAgentTransport } = await import('../services/agentRegistry');
    const caps = [...CAPS, 'ask-chat-v1', 'ask-mode-cap-v1', 'chat-auto-v1'];
    // The trust tick is irrelevant: the checkout is the automation's, never the asker's own tree.
    for (const trustedAt of [new Date(), null]) {
      vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: caps } as never);
      stored({ kind: 'automation-checkout', workstream: 'ask-abc', askThread: true, trustedAt });
      expect((await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: 'hi' }, viewer)).status).toBe(202);
      expect(sent().at(-1)).toMatchObject({ permissionMode: 'auto', ask: { permissionMode: 'auto' } });
    }
    // An older runner cannot cap it: dontAsk, and the ask record carries that too.
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: [...CAPS, 'ask-chat-v1', 'ask-mode-cap-v1'] } as never);
    stored({ kind: 'automation-checkout', workstream: 'ask-abc', askThread: true });
    expect((await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: 'hi' }, viewer)).status).toBe(202);
    expect(sent().at(-1)).toMatchObject({ permissionMode: 'dontAsk', ask: { permissionMode: 'dontAsk' } });
    // One that cannot cap at all would run it as bypassPermissions: refused, and nothing is sent.
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: [...CAPS, 'ask-chat-v1', 'chat-auto-v1'] } as never);
    stored({ kind: 'automation-checkout', workstream: 'ask-abc', askThread: true });
    const refused = await chatSendFor('owner', 'p1', { workstream: 'ask-abc', text: 'hi' }, viewer);
    expect(refused).toMatchObject({ status: 409, body: { code: 'ask-mode-cap' } });
    expect(sent()).toHaveLength(3);
  });
});

describe('an unattended compact (idle compaction, #2355)', () => {
  it('is refused for a Full access session, never run as bypass nor lowered (another mode misses its cache); goes in for one at or under the ceiling', async () => {
    const compacts = () => vi.mocked(sendForProject).mock.calls.filter(c => c[1] === 'chat-compact').map(c => (c[2] as Record<string, unknown>).permissionMode);
    const { instanceAgentTransport } = await import('../services/agentRegistry');
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: [...CAPS, 'chat-context-v1', 'chat-auto-v1'] } as never);
    stored({});
    expect(await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer, { unattended: true })).toMatchObject({ status: 409, body: { code: 'unattended-mode' } });
    // Kept read-only: dontAsk is under the ceiling, so the compact goes in in the session's own mode.
    stored({ chatReadOnly: 'picked' });
    expect((await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer, { unattended: true })).status).toBe(202);
    // The Compact button's own keeps the session's mode, Full access included.
    stored({});
    expect((await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer)).status).toBe(202);
    vi.mocked(instanceAgentTransport).mockImplementation(() => ({ capabilities: CAPS }) as never);
    expect(compacts()).toEqual(['dontAsk', 'bypassPermissions']);
  });

  it("carries generative UI's prompt and hint as the chat's sends do, so its system prompt is theirs (chat-compact-bare-v1)", async () => {
    const { instanceAgentTransport } = await import('../services/agentRegistry');
    const { boolVariation } = await import('../services/featureFlags');
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: [...CAPS, 'chat-context-v1', 'chat-genui-v1', 'chat-genui-v2'] } as never);
    vi.mocked(boolVariation).mockImplementation(async (key: string) => key === 'chat-generative-ui-enabled' || key === 'chat-generative-ui-hint-enabled');
    stored({});
    expect((await chatSendFor('owner', 'p1', { workstream: 'fix', text: 'hi' }, viewer)).status).toBe(202);
    stored({});
    expect((await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer)).status).toBe(202);
    const compact = vi.mocked(sendForProject).mock.calls.find(c => c[1] === 'chat-compact')?.[2] as Record<string, unknown>;
    expect(typeof compact.genUiPrompt).toBe('string');
    expect(compact.genUiPrompt).toBe(sent()[0].genUiPrompt);
    expect(compact.genUiHint).toBe(sent()[0].genUiHint);
    vi.mocked(boolVariation).mockImplementation(async () => false);
    vi.mocked(instanceAgentTransport).mockImplementation(() => ({ capabilities: CAPS }) as never);
  });

  it("carries the agents panel's prompt as the owner's sends do, and never termag launch's (chat-agents-panel-v1)", async () => {
    const { instanceAgentTransport } = await import('../services/agentRegistry');
    const { boolVariation } = await import('../services/featureFlags');
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: [...CAPS, 'chat-context-v1', 'chat-agents-panel-v1'] } as never);
    vi.mocked(boolVariation).mockImplementation(async (key: string) => key === 'chat-agents-panel-enabled');
    stored({});
    expect((await chatSendFor('owner', 'p1', { workstream: 'fix', text: 'hi' }, viewer)).status).toBe(202);
    stored({});
    expect((await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer)).status).toBe(202);
    const compact = vi.mocked(sendForProject).mock.calls.find(c => c[1] === 'chat-compact')?.[2] as Record<string, unknown>;
    expect(sent()[0].agentsPanel).toBe(true);
    expect(compact.agentsPanel).toBe(true);
    expect(compact.agentsLaunch).toBeUndefined();
    // Idle compaction's own (idleCompaction.ts: unattended, on a session kept read-only) carries it too.
    vi.mocked(sendForProject).mockClear();
    stored({ chatReadOnly: 'picked' });
    expect((await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer, { unattended: true })).status).toBe(202);
    const idle = vi.mocked(sendForProject).mock.calls.find(c => c[1] === 'chat-compact')?.[2] as Record<string, unknown>;
    expect(idle).toMatchObject({ agentsPanel: true, permissionMode: 'dontAsk' });
    expect(idle.agentsLaunch).toBeUndefined();
    vi.mocked(boolVariation).mockImplementation(async () => false);
    vi.mocked(instanceAgentTransport).mockImplementation(() => ({ capabilities: CAPS }) as never);
  });

  it("runs a Full access session's in its own bypass mode when the owner allows it (chat-idle-compaction-full-access-enabled), and says so", async () => {
    const compacts = () => vi.mocked(sendForProject).mock.calls.filter(c => c[1] === 'chat-compact').map(c => (c[2] as Record<string, unknown>).permissionMode);
    const { instanceAgentTransport } = await import('../services/agentRegistry');
    // A box whose compact isn't a bare /compact yet is refused: its notice would make it an unwatched message.
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: [...CAPS, 'chat-context-v1', 'chat-auto-v1'] } as never);
    stored({});
    expect(await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer, { unattended: true, fullAccess: true })).toMatchObject({ status: 409, body: { code: 'unattended-mode' } });
    expect(compacts()).toEqual([]);
    // Nor one that doesn't check the checkout is unchanged since the owner's last turn (chat-compact-unchanged-v1).
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: [...CAPS, 'chat-context-v1', 'chat-auto-v1', 'chat-compact-bare-v1'] } as never);
    expect(await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer, { unattended: true, fullAccess: true })).toMatchObject({ status: 409, body: { code: 'unattended-mode' } });
    expect(compacts()).toEqual([]);
    // Nor one that starts it with the box user's or the checkout's Claude config (chat-compact-isolated-v1): their
    // hooks, apiKeyHelper and MCP commands would run with nobody watching.
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: [...CAPS, 'chat-context-v1', 'chat-auto-v1', 'chat-compact-bare-v1', 'chat-compact-unchanged-v1'] } as never);
    expect(await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer, { unattended: true, fullAccess: true })).toMatchObject({ status: 409, body: { code: 'unattended-mode' } });
    expect(compacts()).toEqual([]);
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: [...CAPS, 'chat-context-v1', 'chat-auto-v1', 'chat-compact-bare-v1', 'chat-compact-unchanged-v1', 'chat-compact-isolated-v1'] } as never);
    compactReply.next = () => ({ compacting: true, turnId: 't1', checkoutUnchanged: true, isolated: true });
    expect(await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer, { unattended: true, fullAccess: true })).toMatchObject({ status: 202, body: { unattendedBypass: true, checkoutUnchanged: true, isolated: true } });
    const sentCompact = vi.mocked(sendForProject).mock.calls.filter(c => c[1] === 'chat-compact').at(-1)?.[2] as Record<string, unknown>;
    expect(sentCompact.unattended).toBe(true);
    // Where it sends the session and its telemetry: this orchestrator's gateway and OTLP endpoint, never the box user's
    // settings' (Bugbot on #2357).
    vi.stubEnv('CLAUDE_GATEWAY_URL', 'https://gateway.example/bedrock/');
    vi.stubEnv('CLAUDE_BEDROCK_REGION', 'us-east-1');
    vi.stubEnv('CLAUDE_BEDROCK_MODELS', 'opus=o,sonnet=s,haiku=h');
    vi.stubEnv('OBSERVABILITY_PROJECT', 'abc123');
    vi.stubEnv('OBSERVABILITY_OTLP_ENDPOINT', 'https://otel.example');
    expect((await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer, { unattended: true, fullAccess: true })).status).toBe(202);
    const routed = vi.mocked(sendForProject).mock.calls.filter(c => c[1] === 'chat-compact').at(-1)?.[2] as Record<string, unknown>;
    expect(routed.isolatedCompact).toEqual({ claudeGateway: 'https://gateway.example/bedrock', otlpEndpoint: 'https://otel.example' });
    vi.unstubAllEnvs();
    // The box's refusal of a changed checkout is the sweep's "not compacted", never a lower mode.
    compactReply.next = () => { throw new Error("checkout-changed: the checkout changed since the owner's last turn here"); };
    expect(await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer, { unattended: true, fullAccess: true })).toMatchObject({ status: 409, body: { code: 'checkout-changed' } });
    // And its refusal of a session it never isolates (a model backend's, another engine's) is the same 409 as a box that can't.
    compactReply.next = () => { throw new Error("unattended-refused: only a Claude session on this box's own Claude is compacted in Full access with nobody watching"); };
    expect(await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer, { unattended: true, fullAccess: true })).toMatchObject({ status: 409, body: { code: 'unattended-mode' } });
    // One at or under the ceiling isn't marked: it never needed the allowance.
    stored({ chatReadOnly: 'picked' });
    const ro = await chatContextFor('owner', 'p1', { workstream: 'fix', action: 'compact' }, viewer, { unattended: true, fullAccess: true });
    expect(ro.status).toBe(202);
    expect((ro.body as { unattendedBypass?: boolean } | null)?.unattendedBypass).toBeUndefined();
    expect((vi.mocked(sendForProject).mock.calls.filter(c => c[1] === 'chat-compact').at(-1)?.[2] as Record<string, unknown>).isolatedCompact).toBeUndefined();
    vi.mocked(instanceAgentTransport).mockImplementation(() => ({ capabilities: CAPS }) as never);
    expect(compacts()).toEqual(['bypassPermissions', 'bypassPermissions', 'bypassPermissions', 'bypassPermissions', 'dontAsk']);
  });

  it("names this orchestrator's Claude gateway and OTLP endpoint for an isolated compact, and null for one it has none of", () => {
    expect(isolatedCompactRoutes({})).toEqual({ claudeGateway: null, otlpEndpoint: null });
    expect(isolatedCompactRoutes({
      CLAUDE_GATEWAY_URL: 'https://gateway.example/bedrock', CLAUDE_BEDROCK_REGION: 'us-east-1', CLAUDE_BEDROCK_MODELS: 'opus=o,sonnet=s,haiku=h',
      OBSERVABILITY_PROJECT: 'abc123', OBSERVABILITY_OTLP_ENDPOINT: 'https://otel.example',
    })).toEqual({ claudeGateway: 'https://gateway.example/bedrock', otlpEndpoint: 'https://otel.example' });
    // Never a plain-http gateway, as getClaudeGatewayConfig refuses one.
    expect(isolatedCompactRoutes({ CLAUDE_GATEWAY_URL: 'http://gateway.example', CLAUDE_BEDROCK_REGION: 'us-east-1', CLAUDE_BEDROCK_MODELS: 'opus=o,sonnet=s,haiku=h' }).claudeGateway).toBeNull();
  });
});

describe('a session kept read-only', () => {
  it('sends dontAsk under a trusted project, and a session with no ceiling still sends bypass', async () => {
    stored({ chatReadOnly: 'picked' });
    expect((await chatSendFor('owner', 'p1', { workstream: 'fix', text: 'hi' }, viewer)).status).toBe(202);
    stored({});
    expect((await chatSendFor('owner', 'p1', { workstream: 'fix', text: 'hi' }, viewer)).status).toBe(202);
    expect(sent().map(p => p.permissionMode)).toEqual(['dontAsk', 'bypassPermissions']);
  });

  it('never raises an untrusted project, and reads an unknown ceiling as read-only for good', async () => {
    stored({ trustedAt: null, chatReadOnly: null });
    await chatSendFor('owner', 'p1', { workstream: 'fix', text: 'hi' }, viewer);
    stored({ chatReadOnly: 'something-new' });
    await chatSendFor('owner', 'p1', { workstream: 'fix', text: 'hi' }, viewer);
    expect(sent().map(p => p.permissionMode)).toEqual(['dontAsk', 'dontAsk']);
    const h = await chatHistoryFor('owner', 'p1', { workstream: 'fix' });
    expect((h.body as { trust: unknown }).trust).toEqual({ trusted: false, reason: null, mode: 'dontAsk', sessionReadOnly: 'fetched', projectTrusted: true });
  });

  it('tells the composer why, and whether the project has its tick', async () => {
    stored({ chatReadOnly: 'picked' });
    const h = await chatHistoryFor('owner', 'p1', { workstream: 'fix' });
    expect((h.body as { trust: unknown }).trust).toEqual({ trusted: false, reason: null, mode: 'dontAsk', sessionReadOnly: 'picked', projectTrusted: true });
    stored({});
    const plain = await chatHistoryFor('owner', 'p1', { workstream: 'fix' });
    expect((plain.body as { trust: unknown }).trust).toEqual({ trusted: true, reason: 'trusted', mode: 'bypassPermissions' });
  });
});

describe("a session's orchestrator", () => {
  it("follows the project's when the session made no choice, and the session's own when it did", async () => {
    stored({ projectOrchestrator: true });
    await chatSendFor('owner', 'p1', { workstream: 'fix', text: 'a' }, viewer);
    stored({ projectOrchestrator: true, chatOrchestrator: false });
    await chatSendFor('owner', 'p1', { workstream: 'fix', text: 'b' }, viewer);
    stored({ projectOrchestrator: false, chatOrchestrator: true });
    await chatSendFor('owner', 'p1', { workstream: 'fix', text: 'c' }, viewer);
    expect(sent().map(p => p.orchestrator === true)).toEqual([true, false, true]);
  });

  it('is never sent to a session kept read-only', async () => {
    stored({ projectOrchestrator: true, chatOrchestrator: true, chatReadOnly: 'picked' });
    await chatSendFor('owner', 'p1', { workstream: 'fix', text: 'hi' }, viewer);
    expect(sent()[0]).not.toHaveProperty('orchestrator');
  });
});

describe('trusting from inside the session', () => {
  beforeEach(() => {
    prisma.project.findUnique.mockResolvedValue({ repoUrl: 'https://github.com/example-org/termag.git', chatTrustedAt: TRUSTED_AT });
    prisma.project.update.mockResolvedValue({ repoUrl: 'https://github.com/example-org/termag.git', chatTrustedAt: TRUSTED_AT });
  });

  it("lifts only a picked ceiling, and leaves the project's tick alone", async () => {
    prisma.workstream.findUnique
      .mockResolvedValueOnce({ id: 'ws1', chatReadOnly: 'picked' })
      // As it is under the project's lock.
      .mockResolvedValueOnce({ chatReadOnly: 'picked' });
    const r = await chatTrustFor('owner', 'p1', { workstream: 'fix', scope: 'session' });
    expect(r).toEqual({ status: 200, body: { trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' } } });
    expect(prisma.$queryRaw).toHaveBeenCalled();
    expect(prisma.workstream.update).toHaveBeenCalledWith({ where: { id: 'ws1' }, data: { chatReadOnly: null } });
    expect(prisma.project.update).not.toHaveBeenCalled();
  });

  it('a lift with no picked ceiling left (another lift won) changes nothing and clears no confirm (Bugbot, #2672)', async () => {
    prisma.workstream.findUnique
      .mockResolvedValueOnce({ id: 'ws1', chatReadOnly: 'picked' })
      .mockResolvedValueOnce({ chatReadOnly: null });
    const r = await chatTrustFor('owner', 'p1', { workstream: 'fix', scope: 'session' });
    expect(r.status).toBe(200);
    expect(prisma.workstream.update).not.toHaveBeenCalled();
    expect(prisma.chatMember.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a fetched read-only session, which stays so on its box', async () => {
    prisma.workstream.findUnique.mockResolvedValueOnce({ id: 'ws1', chatReadOnly: 'fetched' });
    const r = await chatTrustFor('owner', 'p1', { workstream: 'fix', scope: 'session' });
    expect(r.status).toBe(409);
    expect((r.body as { code: string }).code).toBe('session-fetched-read-only');
    expect(prisma.workstream.update).not.toHaveBeenCalled();
  });

  it('negative: a space orchestrator is never trusted, the project or a session (review 4623154431)', async () => {
    prisma.project.findUnique.mockResolvedValue({ kind: 'space-orchestrator' });
    for (const body of [{}, { workstream: 'fix' }, { workstream: 'fix', scope: 'session' }]) {
      const r = await chatTrustFor('owner', 'p1', body);
      expect(r.status).toBe(409);
      expect((r.body as { code: string }).code).toBe('space-orchestrator');
    }
    expect(prisma.project.update).not.toHaveBeenCalled();
    expect(prisma.workstream.update).not.toHaveBeenCalled();
  });

  it("is the owner's, and names a session", async () => {
    expect((await chatTrustFor('owner', 'p1', { scope: 'session' })).status).toBe(400);
    prisma.workstream.findUnique.mockResolvedValueOnce(null);
    expect((await chatTrustFor('owner', 'p1', { workstream: 'gone', scope: 'session' })).status).toBe(404);
    access.isOwner = false;
    expect((await chatTrustFor('guest', 'p1', { workstream: 'fix', scope: 'session' })).status).toBe(403);
    expect(prisma.workstream.update).not.toHaveBeenCalled();
  });

  it('needs the confirm to raise a chat with people in it to Full access, while multiplayer chat is on for the owner', async () => {
    const owner = { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude' } as never;
    const { boolVariation } = await import('../services/featureFlags');
    vi.mocked(boolVariation).mockImplementation(async (key: string) => key === 'chat-multiplayer-enabled');
    try {
      prisma.chatMember.count.mockResolvedValue(2);
      prisma.workstream.findUnique.mockResolvedValue({ id: 'ws1', chatReadOnly: 'picked' });
      for (const body of [{ workstream: 'fix', scope: 'session' }, {}]) {
        const r = await chatTrustFor('owner', 'p1', body, owner);
        expect(r).toMatchObject({ status: 409, body: { code: 'full-access-ack' } });
      }
      // Invited people count too, and the project's tick counts only the chats it raises (no read-only ceiling).
      const live = { in: ['invited', 'joined'] };
      expect(prisma.chatMember.count).toHaveBeenNthCalledWith(1, { where: { projectId: 'p1', status: live, workstreamId: 'ws1' } });
      expect(prisma.chatMember.count).toHaveBeenNthCalledWith(2, { where: { projectId: 'p1', status: live, workstream: { chatReadOnly: null } } });
      expect(prisma.project.update).not.toHaveBeenCalled();
      expect(prisma.workstream.update).not.toHaveBeenCalled();
      expect(prisma.chatMember.updateMany).not.toHaveBeenCalled();
      // Confirmed: the people in it are stamped after the raise.
      expect((await chatTrustFor('owner', 'p1', { fullAccessAck: true }, owner)).status).toBe(200);
      expect(prisma.chatMember.updateMany).toHaveBeenLastCalledWith({ where: { projectId: 'p1', status: live, workstream: { chatReadOnly: null } }, data: { fullAccessAckAt: expect.any(Date) } });
      // Multiplayer off for the owner: no 409, but any older confirm goes, so nobody gets in on it (Security Agent, #2672).
      vi.mocked(boolVariation).mockImplementation(async () => false);
      expect((await chatTrustFor('owner', 'p1', {}, owner)).status).toBe(200);
      expect(prisma.chatMember.updateMany).toHaveBeenLastCalledWith({ where: { projectId: 'p1', status: live, workstream: { chatReadOnly: null } }, data: { fullAccessAckAt: null } });
      // No one in it: no confirm.
      vi.mocked(boolVariation).mockImplementation(async (key: string) => key === 'chat-multiplayer-enabled');
      prisma.chatMember.count.mockResolvedValue(0);
      expect((await chatTrustFor('owner', 'p1', {}, owner)).status).toBe(200);
    } finally {
      vi.mocked(boolVariation).mockImplementation(async () => false);
      prisma.chatMember.count.mockResolvedValue(0);
      prisma.workstream.findUnique.mockReset();
    }
  });

  it("trusts the project as before, and a session kept read-only stays so: that's its own step", async () => {
    prisma.workstream.findUnique.mockResolvedValueOnce({ id: 'ws1', chatReadOnly: 'picked' });
    const r = await chatTrustFor('owner', 'p1', { workstream: 'fix' });
    expect(prisma.project.update).toHaveBeenCalledWith(expect.objectContaining({ data: { chatTrustedAt: expect.any(Date) } }));
    expect(r.body).toEqual({ trust: { trusted: false, reason: null, mode: 'dontAsk', sessionReadOnly: 'picked', projectTrusted: true } });
    // No session named: the project's trust, as the composer read it before.
    expect((await chatTrustFor('owner', 'p1')).body).toEqual({ trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' } });
    expect(prisma.workstream.update).not.toHaveBeenCalled();
  });
});

describe('demo voice turn routing', () => {
  it('passes the authenticated sender, including a sharee, to a capable host', async () => {
    const { instanceAgentTransport } = await import('../services/agentRegistry');
    const { boolVariation } = await import('../services/featureFlags');
    const { demoVoiceTurn, DEMO_VOICE_DISABLED_CONTEXT, DEMO_VOICE_TURN_CAPABILITY } = await import('../services/demoVoiceTurn');
    const host = { userId: 'owner', instanceId: 'box1' };
    vi.stubEnv('TERMAG_DEMO_VOICE_URL', 'http://runtime.test');
    vi.stubEnv('TERMAG_DEMO_VOICE_TOKEN', 'fixture-credential');
    vi.mocked(instanceAgentTransport).mockReturnValue({ capabilities: [...CAPS, DEMO_VOICE_TURN_CAPABILITY] } as never);
    vi.mocked(boolVariation).mockImplementation(async key => key === 'demo-voice-enabled');
    try {
      stored({});
      expect((await chatSendFor('owner', 'p1', { workstream: 'fix', text: 'owner' }, viewer)).status).toBe(202);
      access.isOwner = false;
      expect((await chatSendFor('sharee', 'p1', { workstream: 'fix', text: 'sharee', demoVoiceContext: sent()[0].demoVoiceContext }, undefined)).status).toBe(202);
      expect(sent().map(payload => demoVoiceTurn.actor(payload.demoVoiceContext, host))).toEqual(['owner', 'sharee']);
      expect((await chatReclaimFor('sharee', 'p1', { workstream: 'fix', text: 'reclaimed', demoVoiceContext: sent()[0].demoVoiceContext })).status).toBe(202);
      expect(demoVoiceTurn.actor(sent()[2].demoVoiceContext, host)).toBe('sharee');
      expect((await chatReclaimFor('sharee', 'p1', { workstream: 'fix' })).status).toBe(200);
      expect(sent()).toHaveLength(3);
      expect((await chatSendFor('sharee', 'p1', { workstream: 'fix', text: 'agent' }, undefined, { agentWritten: true })).status).toBe(202);
      expect(sent()[3]).not.toHaveProperty('demoVoiceContext');
      vi.mocked(boolVariation).mockResolvedValue(false);
      expect((await chatSendFor('sharee', 'p1', { workstream: 'fix', text: 'flag off' }, undefined)).status).toBe(202);
      expect(sent()[4].demoVoiceContext).toBe(DEMO_VOICE_DISABLED_CONTEXT);
    } finally {
      vi.unstubAllEnvs();
      vi.mocked(boolVariation).mockResolvedValue(false);
      vi.mocked(instanceAgentTransport).mockImplementation(() => ({ capabilities: CAPS }) as never);
    }
  });
});
