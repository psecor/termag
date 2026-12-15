import { beforeEach, describe, expect, it, vi } from 'vitest';
// These tests pin a box pane's launch, not the checkout guard: the keys are kept as an unmarked checkout runs them.
import { unguardedSend } from './fixtures/unguardedLaunch';

// A typed launch's settle (settleLaunchedAgent): the agent takes the pane, or a
// shell that never ran the line gets one interrupt-and-retype, and what a
// second attempt leaves is logged rather than silently absent.
const state = {
  sent: [] as { type: string; payload: Record<string, unknown> }[],
  // The pane's foreground command, until the launch takes it over.
  foreground: 'zsh',
  // What the pane's foreground becomes once the launch is typed. 'zsh' is a
  // shell that mangled the line and never ran it.
  foregroundAfterSend: 'claude',
  // Make the pane unreadable from the first send-keys on.
  probeFailsAfterSend: false,
  // Whether the box says the pane's Codex client runs no bridge (an orphan).
  codexOrphan: false as boolean | undefined,
  warnLines: [] as string[],
  capabilities: [] as string[],
};

const warn = vi.spyOn(console, 'warn').mockImplementation((...parts: unknown[]) => {
  state.warnLines.push(parts.map(String).join(' '));
});

const prisma = {
  project: {
    findFirst: vi.fn(async () => ({ id: 'p1', setupStatus: 'ready' })),
    findMany: vi.fn(async () => [] as unknown[]),
  },
  user: { findUnique: vi.fn(async () => ({ defaultAgentProvider: 'claude' })) },
  workflow: { findFirst: vi.fn(async (): Promise<{ backend: string | null; model?: string | null } | null> => null) },
};

const sendForProject = vi.fn(async (_host: unknown, type: string, payload: Record<string, unknown> = {}) => {
  state.sent.push(unguardedSend({ type, payload }));
  if (type === 'tmux-foreground-cmd') {
    if (state.probeFailsAfterSend && state.sent.some(s => s.type === 'tmux-send-keys')) throw new Error('agent gone');
    return { cmd: state.foreground, ...(state.codexOrphan ? { codexOrphan: true } : {}) };
  }
  if (type === 'tmux-send-keys') state.foreground = state.foregroundAfterSend;
  return {};
});

vi.mock('../db', () => ({ prisma }));
vi.mock('./agentRegistry', () => ({
  isProjectAgentConnected: vi.fn(() => true),
  instanceAgentTransport: vi.fn(() => ({ conn: {}, capabilities: state.capabilities, agentCommit: null, agentCommitAt: null, helloReceived: true })),
  projectAgentCapabilities: vi.fn(() => state.capabilities),
  sendForProject,
}));
vi.mock('./agentSpawnStore', () => ({ claimSpawnLaunch: vi.fn(async () => null), releaseSpawnLaunch: vi.fn(async () => {}), isParkedSpawn: vi.fn(async () => false), unparkOnLaunch: vi.fn(async () => {}), spawnTelemetryFor: vi.fn(async () => null) }));
vi.mock('./spawnStatusLog', () => ({ watchLaunchedSpawn: vi.fn(async () => {}) }));
vi.mock('./agentHandoffStore', () => ({ claimHandoffLaunch: vi.fn(async () => null), releaseHandoffLaunch: vi.fn(async () => {}) }));
// The fireworks-models flag for the owner and box (null = Fireworks off).
const fireworksFlag = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('./fireworksFlag', async () => {
  const { parseFireworksModels } = await import('./fireworksGateway');
  return { fireworksModelsForBox: vi.fn(async () => parseFireworksModels(fireworksFlag.value)), fireworksToolSearchForBox: vi.fn(async () => false) };
});

const { ensureAgentSessionsAndLaunch, reconstructInstanceSessions, setPaneLaunchSettleForTests, setLaunchVerifyForTests } = await import('./agentRuntime');
setPaneLaunchSettleForTests(0);
// The settle's polls run on real timers here; keep them far under the test.
setLaunchVerifyForTests(50, 5);

const launch = { userId: 'u1', unixUsername: 'alice', projectName: 'research', provider: 'claude', instanceId: 'box1', workstream: 'main', hostHome: '/home/alice' };
// What a pane types ahead of every agent's command (services/launchCommand.ts PANE_KIND_ENV).
const K = 'TERMAG_SESSION_KIND=interactive ';
const LINE = `${K}claude --continue`;
const typed = () => state.sent.filter(s => s.type === 'tmux-send-keys').map(s => s.payload.keys);

beforeEach(() => {
  state.sent = [];
  state.foreground = 'zsh';
  state.foregroundAfterSend = 'claude';
  state.probeFailsAfterSend = false;
  state.codexOrphan = false;
  state.warnLines = [];
  state.capabilities = ['credentials-v1', 'tmux-create-command-v1', 'pane-interrupt-v1'];
  warn.mockClear();
});

describe('a typed launch settles the pane', () => {
  it('types the launch alone when the agent takes the pane', async () => {
    await ensureAgentSessionsAndLaunch({ ...launch, resume: true });
    expect(typed()).toEqual([LINE]);
    expect(state.sent.find(s => s.type === 'tmux-send-keys')?.payload).toMatchObject({ interruptFirst: true });
    expect(state.warnLines).toEqual([]);
  });

  it('interrupts a shell that never ran the line, and types the launch once more', async () => {
    state.foregroundAfterSend = 'zsh';
    await ensureAgentSessionsAndLaunch({ ...launch, resume: true });
    expect(typed()).toEqual([LINE, LINE]);
    expect(state.sent.filter(s => s.type === 'tmux-send-keys').every(s => s.payload.interruptFirst === true)).toBe(true);
    expect(state.warnLines.join('\n')).toContain('interrupting it and typing the launch again');
    expect(state.warnLines.join('\n')).toContain('the launch still did not take');
  });

  it('leaves a git job alone to finish, and does not retype', async () => {
    state.foregroundAfterSend = 'git';
    await ensureAgentSessionsAndLaunch({ ...launch, resume: true });
    expect(typed()).toEqual([LINE]);
    expect(state.warnLines).toEqual([]);
  });

  it('leaves a pane it cannot read after the launch alone, and says so', async () => {
    state.probeFailsAfterSend = true;
    await ensureAgentSessionsAndLaunch({ ...launch, resume: true });
    expect(typed()).toEqual([LINE]);
    expect(state.warnLines.join('\n')).toContain('the pane\'s foreground is unknown after the launch; not typing again');
  });

  it('an older agent gets no interrupt and no settle', async () => {
    state.capabilities = ['credentials-v1', 'tmux-create-command-v1'];
    state.foregroundAfterSend = 'zsh';
    await ensureAgentSessionsAndLaunch({ ...launch, resume: true });
    expect(typed()).toEqual([LINE]);
    expect(state.sent.find(s => s.type === 'tmux-send-keys')?.payload.interruptFirst).toBeUndefined();
    expect(state.warnLines).toEqual([]);
  });

  it('a pane a job holds (a make, an editor) is left alone: no interrupt, no keys', async () => {
    state.foreground = 'make';
    await ensureAgentSessionsAndLaunch({ ...launch, resume: true });
    expect(typed()).toEqual([]);
    expect(state.warnLines.join('\n')).toContain('make is in the foreground');
  });

  it('a reconnect reconstruction with make in the foreground sends no keys', async () => {
    prisma.project.findMany.mockResolvedValueOnce([{
      id: 'p1', name: 'research', setupStatus: 'ready', instance: { hostHome: '/home/alice' },
      workflows: [{ type: 'agent', provider: 'claude', workstream: { name: 'main', id: 'w1' } }],
    }]);
    state.foreground = 'make';
    await reconstructInstanceSessions('box1', 'u1', 'alice');
    expect(typed()).toEqual([]);
    expect(state.warnLines.join('\n')).toContain('make is in the foreground');
  });

  it('a reconnect restarts an orphaned Codex bridge, and leaves a live one alone', async () => {
    const codexProject = {
      id: 'p1', name: 'research', setupStatus: 'ready', instance: { hostHome: '/home/alice' },
      workflows: [{ type: 'agent', provider: 'codex', workstream: { name: 'main', id: 'w1' } }],
    };
    prisma.project.findMany.mockResolvedValueOnce([codexProject]);
    // The client is in the foreground, but the box says no bridge runs it: the
    // shell guard does not keep its bridge start from interrupting it.
    state.foreground = 'codex';
    state.codexOrphan = true;
    await reconstructInstanceSessions('box1', 'u1', 'alice');
    expect(state.sent.some(s => s.type === 'codex-session-start')).toBe(true);
    expect(typed()).toEqual([]);

    // A live standalone client is the agent running: no start, no keys.
    state.sent = [];
    state.codexOrphan = false;
    await reconstructInstanceSessions('box1', 'u1', 'alice');
    expect(state.sent.filter(s => s.type === 'codex-session-start' || s.type === 'tmux-send-keys')).toEqual([]);
  });

  it('a login shell reported as -zsh is a shell the launch may type into', async () => {
    state.foreground = '-zsh';
    await ensureAgentSessionsAndLaunch({ ...launch, resume: true });
    expect(typed()).toEqual([LINE]);
    expect(state.warnLines).toEqual([]);
  });

  it('a settle reprobe gone empty is unknown, not a shell: no retype', async () => {
    state.foregroundAfterSend = '';
    await ensureAgentSessionsAndLaunch({ ...launch, resume: true });
    expect(typed()).toEqual([LINE]);
    expect(state.warnLines.join('\n')).toContain('the pane\'s foreground is not-running (unreadable) after the launch; not typing again');
  });

  it('a refusal line is typed once and never settled', async () => {
    // The workstream names Fireworks, which is off for the owner and box: the
    // launch is a refusal's echo, the shell stays its foreground, and the
    // create's caller must not wait through two polling windows for it.
    prisma.workflow.findFirst.mockResolvedValueOnce({ backend: 'fireworks', model: null });
    state.foregroundAfterSend = 'zsh';
    await ensureAgentSessionsAndLaunch({ ...launch, resume: true });
    expect(typed()).toHaveLength(1);
    expect(typed()[0]).toContain('echo');
    expect(state.warnLines.join('\n')).not.toContain('interrupting it and typing the launch again');
  });

  it('a reconnect reconstruction interrupts a stuck shell and retypes once', async () => {
    prisma.project.findMany.mockResolvedValueOnce([{
      id: 'p1', name: 'research', setupStatus: 'ready', instance: { hostHome: '/home/alice' },
      workflows: [{ type: 'agent', provider: 'claude', workstream: { name: 'main', id: 'w1' } }],
    }]);
    state.foregroundAfterSend = 'zsh';
    await reconstructInstanceSessions('box1', 'u1', 'alice');
    expect(typed()).toHaveLength(2);
    expect(state.sent.filter(s => s.type === 'tmux-send-keys').every(s => s.payload.interruptFirst === true)).toBe(true);
    expect(state.warnLines.join('\n')).toContain('interrupting it and typing the launch again');
  });

  it('setLaunchVerifyForTests(0) skips the settle', async () => {
    setLaunchVerifyForTests(0);
    try {
      state.foregroundAfterSend = 'zsh';
      await ensureAgentSessionsAndLaunch({ ...launch, resume: true });
      expect(typed()).toEqual([LINE]);
      expect(state.warnLines).toEqual([]);
    } finally {
      setLaunchVerifyForTests(50, 5);
    }
  });
});
