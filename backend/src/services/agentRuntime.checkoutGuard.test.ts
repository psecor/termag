import { beforeEach, describe, expect, it, vi } from 'vitest';

// The checkout guard's wiring in both launch paths (gotcha
// pane-pr-checkout-confined): a box's agent pane types the checkout check,
// launchCommandFor's checkoutGuarded.
const state = {
  sent: [] as { type: string; payload: Record<string, unknown> }[],
  // What the pane's foreground process is; a typed launch starts the agent.
  foreground: 'zsh',
};

const prisma = {
  project: {
    findFirst: vi.fn(async () => ({ id: 'p1', setupStatus: 'ready' })),
    findMany: vi.fn(async () => [{
      id: 'p1', name: 'research', setupStatus: 'ready', instance: { hostHome: '/home/alice' },
      workflows: [{ type: 'agent', provider: 'claude', workstream: { name: 'pr-7' } }],
    }]),
  },
  user: { findUnique: vi.fn(async () => ({ defaultAgentProvider: 'claude' })) },
  workflow: { findFirst: vi.fn(async () => null) },
};

const sendForProject = vi.fn(async (_host: unknown, type: string, payload: Record<string, unknown> = {}) => {
  state.sent.push({ type, payload });
  if (type === 'tmux-foreground-cmd') return { cmd: state.foreground };
  if (type === 'tmux-send-keys') state.foreground = 'claude';
  return {};
});

vi.mock('../db', () => ({ prisma }));
vi.mock('./agentRegistry', () => ({
  isProjectAgentConnected: vi.fn(() => true),
  instanceAgentTransport: vi.fn(() => ({ conn: {}, capabilities: [], agentCommit: null, agentCommitAt: null, helloReceived: true })),
  projectAgentCapabilities: vi.fn(() => []),
  sendForProject,
}));
vi.mock('./agentSpawnStore', () => ({ claimSpawnLaunch: vi.fn(async () => null), releaseSpawnLaunch: vi.fn(async () => {}), isParkedSpawn: vi.fn(async () => false), unparkOnLaunch: vi.fn(async () => {}), spawnTelemetryFor: vi.fn(async () => null) }));
vi.mock('./agentHandoffStore', () => ({ claimHandoffLaunch: vi.fn(async () => null), releaseHandoffLaunch: vi.fn(async () => {}) }));
vi.mock('./fireworksFlag', () => ({ fireworksModelsForBox: vi.fn(async () => null) }));

const { ensureAgentSessionsAndLaunch, reconstructInstanceSessions, setPaneLaunchSettleForTests } = await import('./agentRuntime');
setPaneLaunchSettleForTests(0);
const { confinedNotice, RESUME_FALLBACK_NOTICE } = await import('./launchCommand');

const launch = { userId: 'u1', unixUsername: 'alice', projectName: 'research', provider: 'claude', instanceId: 'box1', workstream: 'pr-7', hostHome: '/home/alice' };
const typed = () => state.sent.filter(s => s.type === 'tmux-send-keys').map(s => s.payload.keys);
const K = 'TERMAG_SESSION_KIND=interactive ';
const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const PR = `--strict-mcp-config --mcp-config "$(jq -ce '{mcpServers: (.mcpServers // {})}' ~/.claude.json 2>/dev/null || echo '{"mcpServers":{}}')" --setting-sources user`;
const FORK = `--strict-mcp-config --mcp-config '{"mcpServers":{}}' --setting-sources user --permission-mode plan`;
/** The typed check around `claude<tail>`: the launch once, then a pr checkout's arguments to it, a fork's, none. */
const guarded = (tail = '') => `{ termag_launch() { [ -z "\${TERMAG_PANE_NOTICE-}" ] || printf '%s\\n' "$TERMAG_PANE_NOTICE"; ${K}claude "$@"${tail}; }; `
  + 'case "$(git config --local --get "branch.$(git branch --show-current 2>/dev/null).termagCheckout" 2>/dev/null)" in '
  + `pr) TERMAG_PANE_NOTICE=${quoted(confinedNotice('claude', 'pr'))} termag_launch ${PR};; `
  + `fork) TERMAG_PANE_NOTICE=${quoted(confinedNotice('claude', 'fork'))} termag_launch ${FORK};; *) termag_launch;; esac; }`;

beforeEach(() => {
  state.sent = [];
  state.foreground = 'zsh';
  vi.clearAllMocks();
});

describe("a box pane's launch", () => {
  it('types the checkout check', async () => {
    await ensureAgentSessionsAndLaunch(launch);
    expect(typed()).toEqual([guarded()]);
  });

  it("guards both sides of a reconnect's resume", async () => {
    await reconstructInstanceSessions('box1', 'u1', 'alice');
    expect(typed()).toEqual([
      `{ ${guarded(' --continue')}; } || { [ $? -eq 1 ] && echo '${RESUME_FALLBACK_NOTICE}' && ${guarded()}; }`,
    ]);
  });
});
