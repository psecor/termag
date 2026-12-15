import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { MAX_CAPABILITIES, MAX_CAPABILITIES_FLOOR, MAX_CAPABILITIES_CEILING, clampMaxCapabilities, parseAgentHello, parseHostSample, wellFormedCapabilities } from './agentHello';

// The agent's hello list and the modules its fullest case needs, plain JS
// the build does not touch (the same route chatTrust.test.ts takes).
const agentRequire = createRequire(import.meta.url);
const { helloCapabilities } = agentRequire('../../../agent/hello-capabilities.js') as { helloCapabilities: (state: Record<string, unknown>) => string[] };
const browserPane = agentRequire('../../../agent/browser-pane.js');
const portTunnel = agentRequire('../../../agent/port-tunnel.js');
const toolUpdate = agentRequire('../../../agent/tool-update.js');

const SHA = 'a3f1c2d4e5b6a7c8d9e0f1a2b3c4d5e6f7a8b9c0';

describe('parseAgentHello', () => {
  it('accepts a full payload', () => {
    expect(parseAgentHello({
      type: 'hello',
      unixUser: 'ada',
      home: '/home/ada',
      hostname: 'box-01',
      agentVersion: '1.0.0',
      agentCommit: SHA,
      warm: true,
    })).toEqual({
      unixUser: 'ada',
      home: '/home/ada',
      hostname: 'box-01',
      agentVersion: '1.0.0',
      agentCommit: SHA,
      warm: true,
      capabilities: [],
      agentCommitAt: null,
      host: null,
    });
  });

  it('nulls the optional fields when they are absent', () => {
    expect(parseAgentHello({ type: 'hello', unixUser: 'ada', home: '/home/ada' }))
      .toEqual({
        unixUser: 'ada',
        home: '/home/ada',
        hostname: null,
        agentVersion: null,
        agentCommit: null,
        warm: false,
        capabilities: [],
        agentCommitAt: null,
        host: null,
      });
  });

  it('trims surrounding whitespace', () => {
    expect(parseAgentHello({
      type: 'hello', unixUser: ' ada ', home: ' /home/ada ', hostname: ' box-01 ',
    })).toEqual({
      unixUser: 'ada',
      home: '/home/ada',
      hostname: 'box-01',
      agentVersion: null,
      agentCommit: null,
      warm: false,
      capabilities: [],
      agentCommitAt: null,
      host: null,
    });
  });

  it('rejects a non-hello type', () => {
    expect(parseAgentHello({ type: 'terminal-data', unixUser: 'ada', home: '/home/ada' }))
      .toBe(null);
  });

  it('rejects a missing home', () => {
    expect(parseAgentHello({ type: 'hello', unixUser: 'ada' })).toBe(null);
  });

  it('rejects a relative home', () => {
    expect(parseAgentHello({ type: 'hello', unixUser: 'ada', home: 'home/ada' }))
      .toBe(null);
  });

  it('rejects a home with a .. segment', () => {
    expect(parseAgentHello({ type: 'hello', unixUser: 'ada', home: '/home/ada/../root' }))
      .toBe(null);
  });

  it('rejects a newline in unixUser', () => {
    expect(parseAgentHello({ type: 'hello', unixUser: 'pse\ncor', home: '/home/ada' }))
      .toBe(null);
  });

  it('rejects a NUL byte in home', () => {
    expect(parseAgentHello({ type: 'hello', unixUser: 'ada', home: '/home/pse\0cor' }))
      .toBe(null);
  });

  it('rejects an over-long home', () => {
    expect(parseAgentHello({
      type: 'hello', unixUser: 'ada', home: `/home/${'a'.repeat(512)}`,
    })).toBe(null);
  });

  it('rejects an over-long unixUser', () => {
    expect(parseAgentHello({
      type: 'hello', unixUser: 'a'.repeat(513), home: '/home/ada',
    })).toBe(null);
  });

  it('rejects an empty unixUser', () => {
    expect(parseAgentHello({ type: 'hello', unixUser: '   ', home: '/home/ada' }))
      .toBe(null);
  });

  it('treats a non-boolean warm as not warm', () => {
    expect(parseAgentHello({
      type: 'hello', unixUser: 'ada', home: '/home/ada', warm: 'true',
    })).toEqual({
      unixUser: 'ada',
      home: '/home/ada',
      hostname: null,
      agentVersion: null,
      agentCommit: null,
      warm: false,
      capabilities: [],
      agentCommitAt: null,
      host: null,
    });
  });

  it('nulls a non-string hostname', () => {
    expect(parseAgentHello({
      type: 'hello', unixUser: 'ada', home: '/home/ada', hostname: 42, agentVersion: null,
    })).toEqual({
      unixUser: 'ada',
      home: '/home/ada',
      hostname: null,
      agentVersion: null,
      agentCommit: null,
      warm: false,
      capabilities: [],
      agentCommitAt: null,
      host: null,
    });
  });

  it('rejects a non-object message', () => {
    expect(parseAgentHello(null)).toBe(null);
    expect(parseAgentHello('hello')).toBe(null);
    expect(parseAgentHello(['hello'])).toBe(null);
  });

  it('keeps a full lower-case sha as the commit and nulls anything else', () => {
    const hello = (agentCommit: unknown) =>
      parseAgentHello({ type: 'hello', unixUser: 'ada', home: '/home/ada', agentCommit })?.agentCommit;
    expect(hello(SHA)).toBe(SHA);
    expect(hello(SHA.slice(0, 12))).toBe(null);
    expect(hello(SHA.toUpperCase())).toBe(null);
    expect(hello('HEAD')).toBe(null);
    expect(hello(`${SHA}\n`)).toBe(null);
    expect(hello(42)).toBe(null);
    expect(hello(undefined)).toBe(null);
  });

  it('keeps well-formed capabilities and drops the rest', () => {
    expect(parseAgentHello({
      type: 'hello', unixUser: 'ada', home: '/home/ada',
      capabilities: ['credentials-v1', 42, 'Bad Name', '../x', 'x'.repeat(65)],
    })?.capabilities).toEqual(['credentials-v1']);
    expect(parseAgentHello({
      type: 'hello', unixUser: 'ada', home: '/home/ada', capabilities: 'credentials-v1',
    })?.capabilities).toEqual([]);
  });

  it('keeps every capability a fully set-up box can announce, derived from the agent itself', () => {
    // agent/hello-capabilities.js is where the hello's list is built
    // (agent.js sendHello calls it with its runtime state); called at its
    // fullest here, it is the list a fully set-up box sends. The pin this
    // test replaces was a hand-copied October snapshot, and it went stale
    // twice while the real list outgrew the bound — 32 in October 2026, then
    // 128 in November, which cut the port-forward capabilities last in the
    // list and made the orchestrator refuse a port forward on a current agent.
    const fullest = helloCapabilities({
      boxUpdateCapable: true,
      toolComponents: Object.keys(toolUpdate.TOOL_UNITS), // every tool whose update unit a box can have
      askRunnerInstalled: true,
      askChats: true,
      askPushCapable: true,
      askModeCapable: true,
      projectCloneCapable: true,
      warm: true,
      isLinux: true,
      browserPaneCaps: [...browserPane.CAPABILITIES, browserPane.GUEST_CAPABILITY, browserPane.PROFILES_CAPABILITY],
      wrapperCapabilities: ['claude-runner-wrapper-v2', 'claude-runner-wrapper-v3'],
      t3Installed: true,
      t3Updatable: true,
      portForwardCaps: portTunnel.capabilities({ canCheckPorts: () => true }),
      // A box that can run Codex on both harnesses (agent/chat-runner.js claudeCodexCapabilities/
      // fireworksCodexCapabilities), so the fullest list is the one a current box announces.
      chatCapabilities: ['chat-codex-claude-bedrock-v1', 'chat-codex-claude-pdfs-v1', 'chat-codex-fireworks-v1'],
    });
    expect(fullest.length).toBeGreaterThan(100); // a change that empties the list is a bug in the canary, not a pass
    // At or under the flag's floor, so no value the flag can serve cuts a
    // current box's list; the canary fails here long before the fallback.
    // Raising the floor (and, past it, MAX_CAPABILITIES) is the fix, not
    // trimming this assertion.
    expect(fullest.length).toBeLessThanOrEqual(MAX_CAPABILITIES_FLOOR);
    expect(MAX_CAPABILITIES_FLOOR).toBeLessThanOrEqual(MAX_CAPABILITIES);
    // Every entry survives the parse: the parser's shape filter must agree
    // with the agent's own capability spellings, or a real one reads as missing.
    expect(parseAgentHello({ type: 'hello', unixUser: 'ada', home: '/home/ada', capabilities: fullest })?.capabilities)
      .toEqual(fullest);
    // The port-forward capabilities are the list's tail, what an outgrown bound cuts first.
    const portCaps: string[] = portTunnel.capabilities({ canCheckPorts: () => true });
    expect(portCaps).toContain('port-forward-v1');
    expect(fullest.slice(-portCaps.length)).toEqual(portCaps);
  });

  it(`keeps at most ${MAX_CAPABILITIES} capabilities`, () => {
    const many = Array.from({ length: MAX_CAPABILITIES + 5 }, (_, i) => `cap-${i}-v1`);
    expect(parseAgentHello({ type: 'hello', unixUser: 'ada', home: '/home/ada', capabilities: many })?.capabilities)
      .toEqual(many.slice(0, MAX_CAPABILITIES));
  });

  it('keeps a hello past the old cap of 128 intact, port forward last', () => {
    // A fully set-up box sent ~134 capabilities in November 2026, the
    // port-forward ones spread last, and the old cap of 128 cut exactly
    // those: the orchestrator refused the native port
    // forward on a current agent. The count and the ordering are the point,
    // so the boundary test above (which follows the constant) does not
    // cover this shape.
    const many = [
      ...Array.from({ length: 132 }, (_, i) => `pad-${i}-v1`),
      'preview-link-v1',
      'port-forward-v1',
    ];
    expect(parseAgentHello({ type: 'hello', unixUser: 'ada', home: '/home/ada', capabilities: many })?.capabilities).toEqual(many);
  });

  it('keeps at most the passed bound', () => {
    const many = Array.from({ length: 40 }, (_, i) => `cap-${i}-v1`);
    expect(parseAgentHello({ type: 'hello', unixUser: 'ada', home: '/home/ada', capabilities: many }, 30)?.capabilities)
      .toEqual(many.slice(0, 30));
  });

  it('clamps a served bound to the floor..4096 and falls back to MAX_CAPABILITIES on nonsense', () => {
    expect(MAX_CAPABILITIES_FLOOR).toBe(256);
    expect(clampMaxCapabilities(300)).toBe(300);
    expect(clampMaxCapabilities(1024.9)).toBe(1024);
    expect(clampMaxCapabilities(128)).toBe(MAX_CAPABILITIES_FLOOR);
    expect(clampMaxCapabilities(-1)).toBe(MAX_CAPABILITIES_FLOOR);
    expect(clampMaxCapabilities(100_000)).toBe(MAX_CAPABILITIES_CEILING);
    expect(clampMaxCapabilities('256')).toBe(MAX_CAPABILITIES);
    expect(clampMaxCapabilities(Number.NaN)).toBe(MAX_CAPABILITIES);
    expect(clampMaxCapabilities(undefined)).toBe(MAX_CAPABILITIES);
  });

  it('wellFormedCapabilities keeps the well-formed ones, in order, up to the ceiling', () => {
    expect(wellFormedCapabilities(['a-v1', 42, 'Bad', 'b-v1'])).toEqual(['a-v1', 'b-v1']);
    expect(wellFormedCapabilities('a-v1')).toEqual([]);
    expect(wellFormedCapabilities(Array.from({ length: MAX_CAPABILITIES_CEILING + 3 }, (_, i) => `c-${i}`))).toHaveLength(MAX_CAPABILITIES_CEILING);
  });
});

describe('parseHostSample', () => {
  it('keeps whole percentages, a finite load and a count; anything else is null, an absent object is null', () => {
    expect(parseHostSample({ diskUsedPct: 93, memUsedPct: 14, load1: 11.764, keptCheckouts: 2 })).toEqual({ diskUsedPct: 93, memUsedPct: 14, load1: 11.76, keptCheckouts: 2, cores: null, memTotalMb: null, sshSessions: null, openTunnels: null });
    expect(parseHostSample({ sshSessions: 2 })).toMatchObject({ sshSessions: 2 });
    expect(parseHostSample({ sshSessions: 0 })).toMatchObject({ sshSessions: 0 });
    expect(parseHostSample({ sshSessions: -1 })).toMatchObject({ sshSessions: null });
    expect(parseHostSample({ cores: 2, memTotalMb: 3793 })).toMatchObject({ cores: 2, memTotalMb: 3793 });
    expect(parseHostSample({ cores: 0, memTotalMb: -5 })).toMatchObject({ cores: null, memTotalMb: null });
    expect(parseHostSample({ diskUsedPct: 101, memUsedPct: -1, load1: 'high', keptCheckouts: 1.5 })).toEqual({ diskUsedPct: null, memUsedPct: null, load1: null, keptCheckouts: null, cores: null, memTotalMb: null, sshSessions: null, openTunnels: null });
    expect(parseHostSample(undefined)).toBeNull();
    expect(parseHostSample('93%')).toBeNull();
  });
  it('keeps the open port forwards and leaves out the t3 relays: the desktop holds one while connected', () => {
    expect(parseHostSample({ tunnels: { t3: 1, port: 3 } })).toMatchObject({ openTunnels: 3 });
    expect(parseHostSample({ tunnels: { t3: 0, port: 0 } })).toMatchObject({ openTunnels: 0 });
    expect(parseHostSample({ tunnels: { port: 2 } })).toMatchObject({ openTunnels: 2 });
    expect(parseHostSample({ tunnels: { t3: 2, port: 0 } })).toMatchObject({ openTunnels: 0 });
    // A git transfer through the orchestrator counts as an open tunnel: the sweep must not park the box under it.
    expect(parseHostSample({ tunnels: { t3: 0, port: 0, git: 1 } })).toMatchObject({ openTunnels: 1 });
    expect(parseHostSample({ tunnels: { t3: 0, port: 2, git: 1 } })).toMatchObject({ openTunnels: 3 });
    // An attach grant's forwards are reported apart and never hold the box up.
    expect(parseHostSample({ tunnels: { t3: 0, port: 0, grant: 2 } })).toMatchObject({ openTunnels: 0 });
    expect(parseHostSample({ tunnels: { t3: 0, port: 1, grant: 2, git: 1 } })).toMatchObject({ openTunnels: 2 });
    for (const tunnels of [undefined, null, 5, [1, 2], {}, { t3: 'x', port: 1.5 }, { t3: 2 }, { t3: 2, port: -1 }]) {
      expect(parseHostSample({ tunnels }), JSON.stringify(tunnels)).toMatchObject({ openTunnels: null });
    }
  });
  it('rides on the hello, and an older agent without it parses as before', () => {
    const base = { type: 'hello', unixUser: 'ada', home: '/home/ada' };
    expect(parseAgentHello(base)?.host).toBeNull();
    expect(parseAgentHello({ ...base, host: { diskUsedPct: 50, memUsedPct: 20, load1: 1, keptCheckouts: 0 } })?.host).toEqual({ diskUsedPct: 50, memUsedPct: 20, load1: 1, keptCheckouts: 0, cores: null, memTotalMb: null, sshSessions: null, openTunnels: null });
  });
});

describe('agentCommitAt', () => {
  it('takes a plausible commit date beside the commit and nulls nonsense or an absent one', () => {
    const base = { type: 'hello', unixUser: 'ada', home: '/home/ada' };
    expect(parseAgentHello({ ...base, agentCommitAt: '2026-10-09T22:04:03-07:00' })?.agentCommitAt).toEqual(new Date('2026-10-09T22:04:03-07:00'));
    expect(parseAgentHello({ ...base, agentCommitAt: 'yesterday' })?.agentCommitAt).toBeNull();
    expect(parseAgentHello({ ...base, agentCommitAt: '1999-01-01T00:00:00Z' })?.agentCommitAt).toBeNull();
    expect(parseAgentHello({ ...base, agentCommitAt: '2099-01-01T00:00:00Z' })?.agentCommitAt).toBeNull();
    expect(parseAgentHello(base)?.agentCommitAt).toBeNull();
  });
});
