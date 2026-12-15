import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_TELEMETRY_CAPABILITY, confinedNotice, confinesCheckout, filesEnvPrefix, inferenceEnvPrefix, launchCommandFor, PANE_KIND_ENV, replaySessionIdFrom, resourceEnvPrefix, RESUME_FALLBACK_NOTICE, resumeOrFresh, spawnEnvPrefix, TELEMETRY_REPLAY_CAPABILITY } from './launchCommand';
import { FIREWORKS_PI_MENU_CAPABILITY, fireworksMenuArg } from './fireworksGateway';

// A backend launch line: the launch it stores for the pane's shell, then the launch.
const stored = (name: string, value: string, line: string) => `{ [ -z "\${TMUX-}" ] || tmux set-environment ${name} '${value}' 2>/dev/null; ${line}; }`;

const RID = 'huuhcqcev124emZ9urmRjjPSNXLl';
const can = ['credentials-v1', 'telemetry-v1', TELEMETRY_REPLAY_CAPABILITY];
// Every agent command a pane types starts with it.
const K = PANE_KIND_ENV;
// What every Claude launch on the harness's own backend tells the box script (inferenceEnvPrefix).
const I = 'TERMAG_INFERENCE_BACKEND=default ';

describe('resourceEnvPrefix', () => {
  it('names the project and workstream for the box scripts, both or neither, ids only', () => {
    expect(resourceEnvPrefix('webapp', 'main')).toBe('TERMAG_PROJECT=webapp TERMAG_WORKSTREAM=main ');
    expect(resourceEnvPrefix('webapp', null)).toBe('');
    expect(resourceEnvPrefix(undefined, 'main')).toBe('');
    expect(resourceEnvPrefix('gon falon', 'main')).toBe('');
    expect(resourceEnvPrefix('webapp', 'ws;rm -rf')).toBe('');
    expect(resourceEnvPrefix('a'.repeat(65), 'main')).toBe('');
  });
});

describe('launchCommandFor: the project and workstream on the resource', () => {
  it('types them ahead of the Claude settings, with or without a replay', () => {
    expect(launchCommandFor('claude', { replaySessionId: RID, capabilities: can, project: 'webapp', workstream: 'main' }))
      .toBe(`${K}claude --settings "$(${K}TERMAG_PROJECT=webapp TERMAG_WORKSTREAM=main TERMAG_INFERENCE_BACKEND=default termag-credentials telemetry-launch ${RID})"`);
    expect(launchCommandFor('claude', { capabilities: can, project: 'webapp', workstream: 'feature-x' }))
      .toBe(`${K}claude --settings "$(${K}TERMAG_PROJECT=webapp TERMAG_WORKSTREAM=feature-x TERMAG_INFERENCE_BACKEND=default termag-credentials telemetry-launch -)"`);
  });

  it('types them ahead of termag-agent-otel for the wrapped agents', () => {
    const otel = [...can, AGENT_TELEMETRY_CAPABILITY];
    expect(launchCommandFor('devin', { capabilities: otel, provider: 'devin', project: 'webapp', workstream: 'main' }))
      .toBe(`${K}TERMAG_PROJECT=webapp TERMAG_WORKSTREAM=main termag-agent-otel devin -- devin`);
  });

  it('leaves a bare command bare on an older box, and drops a name that is not an id', () => {
    expect(launchCommandFor('claude', { capabilities: ['credentials-v1'], project: 'webapp', workstream: 'main' })).toBe(`${K}claude`);
    expect(launchCommandFor('claude', { capabilities: can, project: 'gon falon', workstream: 'main' }))
      .toBe(`${K}claude --settings "$(${K}${I}termag-credentials telemetry-launch -)"`);
  });

  it('gives a resume, a brief and a first prompt the settings too, right after the harness\'s word', () => {
    const env = 'TERMAG_PROJECT=webapp TERMAG_WORKSTREAM=main ';
    expect(launchCommandFor('claude --continue', { capabilities: can, project: 'webapp', workstream: 'main' }))
      .toBe(`${K}claude --settings "$(${K}${env}${I}termag-credentials telemetry-launch -)" --continue`);
    expect(launchCommandFor('claude "$(cat "$HOME/.termag/spawn/x.md")"', { capabilities: can, project: 'webapp', workstream: 'main', model: 'opus' }))
      .toBe(`${K}claude --settings "$(${K}${env}${I}TERMAG_INFERENCE_MODEL=opus termag-credentials telemetry-launch -)" --model opus "$(cat "$HOME/.termag/spawn/x.md")"`);
  });
});

describe('spawnEnvPrefix: a spawned agent\'s spawn on the resource', () => {
  const spawn = { id: 'cmvzxo7xt5v0ekz4bc2obb2ee', root: 'cmvzxjz445ngekz4bhkrf6yv8', depth: 2, parentProject: 'termag', parentWorkstream: 'main', parentBox: 'cmvtr3c1n0hg2afsfacusxv7j' };

  it('names the spawn, its root, depth and parent for the box scripts', () => {
    expect(spawnEnvPrefix(spawn)).toBe('TERMAG_SPAWN_ID=cmvzxo7xt5v0ekz4bc2obb2ee TERMAG_SPAWN_ROOT=cmvzxjz445ngekz4bhkrf6yv8 TERMAG_SPAWN_DEPTH=2 '
      + 'TERMAG_SPAWN_PARENT_PROJECT=termag TERMAG_SPAWN_PARENT_WORKSTREAM=main TERMAG_SPAWN_PARENT_BOX=cmvtr3c1n0hg2afsfacusxv7j ');
  });

  it('leaves out each bad value on its own, and everything without a good id', () => {
    expect(spawnEnvPrefix({ ...spawn, root: 'x;y', depth: 0, parentProject: 'a b', parentBox: null })).toBe('TERMAG_SPAWN_ID=cmvzxo7xt5v0ekz4bc2obb2ee ');
    expect(spawnEnvPrefix({ ...spawn, parentWorkstream: null })).not.toContain('TERMAG_SPAWN_PARENT_PROJECT');
    expect(spawnEnvPrefix({ ...spawn, id: 'CMV;rm' })).toBe('');
    expect(spawnEnvPrefix(null)).toBe('');
  });

  it('goes to the box script with the project and workstream, for Claude and the wrapped agents', () => {
    const env = `TERMAG_PROJECT=child TERMAG_WORKSTREAM=main ${spawnEnvPrefix(spawn)}`;
    expect(launchCommandFor('claude', { capabilities: can, project: 'child', workstream: 'main', spawn }))
      .toBe(`${K}claude --settings "$(${K}${env}${I}termag-credentials telemetry-launch -)"`);
    expect(launchCommandFor('devin', { capabilities: [...can, AGENT_TELEMETRY_CAPABILITY], provider: 'devin', project: 'child', workstream: 'main', spawn }))
      .toBe(`${K}${env}termag-agent-otel devin -- devin`);
  });
});

describe('launchCommandFor: the session\'s kind in the agent\'s environment', () => {
  const otel = [...can, AGENT_TELEMETRY_CAPABILITY];

  it('starts every pane agent\'s command with TERMAG_SESSION_KIND=interactive, on the command, not exported', () => {
    expect(K).toBe('TERMAG_SESSION_KIND=interactive ');
    for (const [cmd, provider] of [['claude', 'claude'], ['claude --continue', 'claude'], ['codex --no-alt-screen -a on-request', 'codex'],
      ['cursor-agent', 'cursor'], ['devin', 'devin'], ['pi', 'pi'], ['gemini', 'gemini']] as const) {
      for (const capabilities of [['credentials-v1'], can, otel]) {
        const typed = launchCommandFor(cmd, { capabilities, provider, project: 'webapp', workstream: 'main' });
        expect(typed.startsWith(K), `${provider} on ${capabilities.join(',')}: ${typed}`).toBe(true);
        expect(typed).not.toContain('export ');
      }
    }
  });

  it('names it to the box script that prints Claude Code\'s settings too, so an inherited kind never names a pane', () => {
    expect(launchCommandFor('claude', { replaySessionId: RID, capabilities: can })).toContain(`"$(${K}${I}termag-credentials telemetry-launch ${RID})"`);
    const fw = [...otel, 'fireworks-v1'];
    expect(launchCommandFor('claude', { capabilities: fw, provider: 'claude', backend: 'fireworks' }))
      .toBe(stored('TERMAG_PANE_CLAUDE', `termag-credentials launch-settings --backend fireworks`, `{ claude() { termag_settings=$(${K}termag-credentials launch-settings --backend fireworks -) && ${K}command claude --settings "$termag_settings" "$@"; }; termag_settings=$(${K}termag-credentials launch-settings --backend fireworks -) && ${K}command claude --settings "$termag_settings"; }`));
  });

  it('in a shell: the agent and its settings script see interactive over an inherited kind, and the pane\'s shell keeps what it had', () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-kind-'));
    fs.writeFileSync(path.join(bin, 'termag-credentials'), '#!/bin/sh\necho "settings:$TERMAG_SESSION_KIND" >&2\necho "{}"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "agent:$TERMAG_SESSION_KIND"\n', { mode: 0o755 });
    const typed = launchCommandFor('claude', { replaySessionId: RID, capabilities: can, project: 'webapp', workstream: 'main' });
    const run = (inherited: Record<string, string>) => {
      const r = spawnSync('sh', ['-c', `${typed}; echo "shell:\${TERMAG_SESSION_KIND-unset}"`], { env: { PATH: `${bin}:/usr/bin:/bin`, ...inherited }, encoding: 'utf8' });
      return `${r.stderr}${r.stdout}`;
    };
    expect(run({})).toBe('settings:interactive\nagent:interactive\nshell:unset\n');
    expect(run({ TERMAG_SESSION_KIND: 'ask' })).toBe('settings:interactive\nagent:interactive\nshell:ask\n');
    fs.rmSync(bin, { recursive: true, force: true });
  });

  it('types nothing for a provider with no pane command, and no kind on a refusal', () => {
    expect(launchCommandFor('', { capabilities: otel, provider: 'claude-chat' })).toBe('');
    expect(launchCommandFor('claude', { capabilities: can, provider: 'claude', backend: 'fireworks' })).not.toContain(K);
  });
});

describe('replaySessionIdFrom', () => {
  it('accepts a replay secure id and nothing else', () => {
    expect(replaySessionIdFrom(RID)).toBe(RID);
    expect(replaySessionIdFrom('a'.repeat(20))).toBe('a'.repeat(20));
    expect(replaySessionIdFrom('a'.repeat(64))).toBe('a'.repeat(64));
    for (const bad of [undefined, null, 42, '', 'short', 'a'.repeat(65), `${RID};id`, `${RID} ${RID}`, `${RID}\n`, `$(${RID})`]) {
      expect(replaySessionIdFrom(bad)).toBeNull();
    }
  });
});

describe('launchCommandFor', () => {
  it('types the replay settings for a Claude launch from a browser onto a box that can print them', () => {
    expect(launchCommandFor('claude', { replaySessionId: RID, capabilities: can }))
      .toBe(`${K}claude --settings "$(${K}${I}termag-credentials telemetry-launch ${RID})"`);
  });

  it('types `-` for no replay or a bad id, and the bare command on an older box or for another provider', () => {
    const none = `${K}claude --settings "$(${K}${I}termag-credentials telemetry-launch -)"`;
    expect(launchCommandFor('claude', { capabilities: can })).toBe(none);
    expect(launchCommandFor('claude', { replaySessionId: null, capabilities: can })).toBe(none);
    expect(launchCommandFor('claude', { replaySessionId: `${RID};id`, capabilities: can })).toBe(none);
    expect(launchCommandFor('claude', { replaySessionId: RID, capabilities: ['credentials-v1', 'telemetry-v1'] })).toBe(`${K}claude`);
    expect(launchCommandFor('claude --continue', { replaySessionId: RID, capabilities: can }))
      .toBe(`${K}claude --settings "$(${K}${I}termag-credentials telemetry-launch ${RID})" --continue`);
    expect(launchCommandFor('codex --no-alt-screen -a on-request', { replaySessionId: RID, capabilities: can }))
      .toBe(`${K}codex --no-alt-screen -a on-request`);
  });
});

describe('launchCommandFor: the other agents', () => {
  const otel = [...can, AGENT_TELEMETRY_CAPABILITY];

  it('types Cursor, Devin and pi through termag-agent-otel on a box that has it, with the replay when there is one', () => {
    expect(launchCommandFor('devin', { capabilities: otel, provider: 'devin' })).toBe(`${K}termag-agent-otel devin -- devin`);
    expect(launchCommandFor('cursor-agent', { replaySessionId: RID, capabilities: otel, provider: 'cursor' }))
      .toBe(`${K}termag-agent-otel cursor --replay ${RID} -- cursor-agent`);
    expect(launchCommandFor('pi --continue', { capabilities: otel, provider: 'pi' }))
      .toBe(`${K}termag-agent-otel pi -- pi --continue`);
  });

  it('drops a bad replay id but keeps the telemetry', () => {
    expect(launchCommandFor('devin', { replaySessionId: `${RID};id`, capabilities: otel, provider: 'devin' }))
      .toBe(`${K}termag-agent-otel devin -- devin`);
  });

  it('types the bare command on an older box, for Claude and Codex, and with no provider named', () => {
    expect(launchCommandFor('devin', { replaySessionId: RID, capabilities: can, provider: 'devin' })).toBe(`${K}devin`);
    expect(launchCommandFor('devin', { capabilities: otel })).toBe(`${K}devin`);
    expect(launchCommandFor('codex --no-alt-screen -a on-request', { capabilities: otel, provider: 'codex' }))
      .toBe(`${K}codex --no-alt-screen -a on-request`);
    expect(launchCommandFor('claude --continue', { capabilities: ['credentials-v1', AGENT_TELEMETRY_CAPABILITY], provider: 'claude' })).toBe(`${K}claude --continue`);
    expect(launchCommandFor('claude', { replaySessionId: RID, capabilities: otel, provider: 'claude' }))
      .toBe(`${K}claude --settings "$(${K}${I}termag-credentials telemetry-launch ${RID})"`);
  });
});

describe('launchCommandFor: a workstream on a non-default model backend', () => {
  const fw = [...can, AGENT_TELEMETRY_CAPABILITY, 'fireworks-v1'];

  it('keeps Claude Code as claude, with the backend\'s settings (telemetry merged in on the box) as its one --settings', () => {
    expect(launchCommandFor('claude', { capabilities: fw, provider: 'claude', backend: 'fireworks', replaySessionId: RID, project: 'webapp', workstream: 'main' }))
      .toBe(stored('TERMAG_PANE_CLAUDE', `TERMAG_PROJECT=webapp TERMAG_WORKSTREAM=main termag-credentials launch-settings --backend fireworks`, `{ claude() { termag_settings=$(${K}TERMAG_PROJECT=webapp TERMAG_WORKSTREAM=main termag-credentials launch-settings --backend fireworks -) && ${K}command claude --settings "$termag_settings" "$@"; }; termag_settings=$(${K}TERMAG_PROJECT=webapp TERMAG_WORKSTREAM=main termag-credentials launch-settings --backend fireworks ${RID}) && ${K}command claude --settings "$termag_settings"; }`));
    expect(launchCommandFor('claude --continue', { capabilities: fw, provider: 'claude', backend: 'fireworks' }))
      .toBe(stored('TERMAG_PANE_CLAUDE', `termag-credentials launch-settings --backend fireworks`, `{ claude() { termag_settings=$(${K}termag-credentials launch-settings --backend fireworks -) && ${K}command claude --settings "$termag_settings" "$@"; }; termag_settings=$(${K}termag-credentials launch-settings --backend fireworks -) && ${K}command claude --settings "$termag_settings" --continue; }`));
    expect(launchCommandFor('claude "$(cat /tmp/brief)"', { capabilities: fw, provider: 'claude', backend: 'fireworks' }))
      .toBe(stored('TERMAG_PANE_CLAUDE', `termag-credentials launch-settings --backend fireworks`, `{ claude() { termag_settings=$(${K}termag-credentials launch-settings --backend fireworks -) && ${K}command claude --settings "$termag_settings" "$@"; }; termag_settings=$(${K}termag-credentials launch-settings --backend fireworks -) && ${K}command claude --settings "$termag_settings" "$(cat /tmp/brief)"; }`));
  });

  it("starts pi through the backend's launcher, still wrapped for telemetry", () => {
    expect(launchCommandFor('pi --continue', { capabilities: fw, provider: 'pi', backend: 'fireworks', project: 'p', workstream: 'w' }))
      .toBe(stored('TERMAG_PANE_PI', 'TERMAG_PROJECT=p TERMAG_WORKSTREAM=w termag-agent-otel pi -- termag-pi-fireworks', `${K}TERMAG_PROJECT=p TERMAG_WORKSTREAM=w termag-agent-otel pi -- termag-pi-fireworks --continue`));
  });

  it('says so, instead of starting the default backend, on a box that cannot run it', () => {
    const got = launchCommandFor('claude', { capabilities: can, provider: 'claude', backend: 'fireworks' });
    expect(got).toMatch(/^echo 'termag: this box cannot run Claude on fireworks yet; update it/);
  });

  it('leaves the default backend, an unknown backend and a command that is not the harness alone', () => {
    const plain = `${K}claude --settings "$(${K}${I}termag-credentials telemetry-launch -)"`;
    expect(launchCommandFor('claude', { capabilities: fw, provider: 'claude', backend: null })).toBe(plain);
    expect(launchCommandFor('claude', { capabilities: fw, provider: 'claude', backend: 'bedrock' })).toBe(plain);
    expect(launchCommandFor('devin', { capabilities: ['credentials-v1'], provider: 'devin', backend: 'fireworks' })).toBe(`${K}devin`);
    expect(launchCommandFor('something-else', { capabilities: fw, provider: 'claude', backend: 'fireworks' })).toBe(`${K}something-else`);
  });
});

describe('launchCommandFor: the workstream\'s model', () => {
  const fw = [...can, AGENT_TELEMETRY_CAPABILITY, 'fireworks-v1'];
  const KIMI = 'accounts/fireworks/models/kimi-k3';

  it('puts --model right after the harness, on every launch form', () => {
    expect(launchCommandFor('claude', { capabilities: ['credentials-v1'], provider: 'claude', model: 'sonnet' })).toBe(`${K}claude --model sonnet`);
    expect(launchCommandFor('claude --continue', { capabilities: can, provider: 'claude', model: 'haiku' }))
      .toBe(`${K}claude --settings "$(${K}${I}TERMAG_INFERENCE_MODEL=haiku termag-credentials telemetry-launch -)" --model haiku --continue`);
    expect(launchCommandFor('claude', { capabilities: can, provider: 'claude', model: 'opus', project: 'p', workstream: 'w' }))
      .toBe(`${K}claude --settings "$(${K}TERMAG_PROJECT=p TERMAG_WORKSTREAM=w TERMAG_INFERENCE_BACKEND=default TERMAG_INFERENCE_MODEL=opus termag-credentials telemetry-launch -)" --model opus`);
  });

  it('on a backend: to the box script with the fast model and window, which keeps no model list', () => {
    const DS = 'accounts/fireworks/models/deepseek-v4p1-flash';
    expect(launchCommandFor('claude --continue', { capabilities: fw, provider: 'claude', backend: 'fireworks', model: KIMI, fastModel: DS, context: 1048576 }))
      .toBe(stored('TERMAG_PANE_CLAUDE', `termag-credentials launch-settings --backend fireworks --model ${KIMI} --fast ${DS} --context 1048576`, `{ claude() { termag_settings=$(${K}termag-credentials launch-settings --backend fireworks --model ${KIMI} --fast ${DS} --context 1048576 -) && ${K}command claude --settings "$termag_settings" "$@"; }; termag_settings=$(${K}termag-credentials launch-settings --backend fireworks --model ${KIMI} --fast ${DS} --context 1048576 -) && ${K}command claude --settings "$termag_settings" --continue; }`));
    expect(launchCommandFor('pi', { capabilities: fw, provider: 'pi', backend: 'fireworks', model: KIMI, fastModel: DS, context: 512000 }))
      .toBe(stored('TERMAG_PANE_PI', `termag-agent-otel pi -- termag-pi-fireworks --model ${KIMI} --context 512000`, `${K}termag-agent-otel pi -- termag-pi-fireworks --model ${KIMI} --context 512000`));
  });

  it("adds the flag's model list for Claude Code's /model menu on a box with fireworks-menu-v1 only", () => {
    const DS = 'accounts/fireworks/models/deepseek-v4p1-flash';
    const models = Buffer.from(JSON.stringify([{ id: KIMI, label: 'Kimi K3' }, { id: DS, label: 'DeepSeek V4.1 Flash' }])).toString('base64');
    const on = { provider: 'claude', backend: 'fireworks', model: KIMI, fastModel: DS, models };
    expect(launchCommandFor('claude', { capabilities: [...fw, 'fireworks-menu-v1'], ...on }))
      .toBe(stored('TERMAG_PANE_CLAUDE', `termag-credentials launch-settings --backend fireworks --model ${KIMI} --fast ${DS} --models ${models}`, `{ claude() { termag_settings=$(${K}termag-credentials launch-settings --backend fireworks --model ${KIMI} --fast ${DS} --models ${models} -) && ${K}command claude --settings "$termag_settings" "$@"; }; termag_settings=$(${K}termag-credentials launch-settings --backend fireworks --model ${KIMI} --fast ${DS} --models ${models} -) && ${K}command claude --settings "$termag_settings"; }`));
    // An older box script would take --models for the replay id.
    expect(launchCommandFor('claude', { capabilities: fw, ...on }))
      .toBe(stored('TERMAG_PANE_CLAUDE', `termag-credentials launch-settings --backend fireworks --model ${KIMI} --fast ${DS}`, `{ claude() { termag_settings=$(${K}termag-credentials launch-settings --backend fireworks --model ${KIMI} --fast ${DS} -) && ${K}command claude --settings "$termag_settings" "$@"; }; termag_settings=$(${K}termag-credentials launch-settings --backend fireworks --model ${KIMI} --fast ${DS} -) && ${K}command claude --settings "$termag_settings"; }`));
    expect(launchCommandFor('claude', { capabilities: [...fw, 'fireworks-menu-v1'], ...on, models: "x' ; rm" })).not.toContain('--models');
    expect(launchCommandFor('pi', { capabilities: [...fw, 'fireworks-menu-v1'], ...on, provider: 'pi' })).not.toContain('--models');
  });

  it("gives pi the flag's model list for its /model on a box with fireworks-pi-menu-v1 only", () => {
    const models = Buffer.from(JSON.stringify([{ id: KIMI, label: 'Kimi K3', context: 1048576 }])).toString('base64');
    const on = { provider: 'pi', backend: 'fireworks', model: KIMI, context: 1048576, models };
    expect(launchCommandFor('pi --continue', { capabilities: [...fw, 'fireworks-pi-menu-v1'], ...on }))
      .toBe(stored('TERMAG_PANE_PI', `termag-agent-otel pi -- termag-pi-fireworks --model ${KIMI} --context 1048576 --models ${models}`, `${K}termag-agent-otel pi -- termag-pi-fireworks --model ${KIMI} --context 1048576 --models ${models} --continue`));
    // An older launcher would pass --models on to pi, and an older pi-model refuses it.
    expect(launchCommandFor('pi', { capabilities: [...fw, 'fireworks-menu-v1'], ...on })).not.toContain('--models');
    expect(launchCommandFor('pi', { capabilities: [...fw, 'fireworks-pi-menu-v1'], ...on, models: "x' ; rm" })).not.toContain('--models');
    // Claude Code's capability is its own.
    expect(launchCommandFor('claude', { capabilities: [...fw, 'fireworks-pi-menu-v1'], ...on, provider: 'claude' })).not.toContain('--models');
  });

  it('drops a model that could not be typed safely', () => {
    expect(launchCommandFor('claude', { capabilities: ['credentials-v1'], provider: 'claude', model: 'opus; rm -rf ~' })).toBe(`${K}claude`);
  });

  it('with tool search on (fireworks-tool-search-enabled), types TERMAG_TOOL_SEARCH=1 to the box script, on every Claude launch form', () => {
    const on = { capabilities: fw, provider: 'claude', backend: 'fireworks', model: KIMI, toolSearch: true };
    expect(launchCommandFor('claude', on))
      .toBe(stored('TERMAG_PANE_CLAUDE', `TERMAG_TOOL_SEARCH=1 termag-credentials launch-settings --backend fireworks --model ${KIMI}`, `{ claude() { termag_settings=$(${K}TERMAG_TOOL_SEARCH=1 termag-credentials launch-settings --backend fireworks --model ${KIMI} -) && ${K}command claude --settings "$termag_settings" "$@"; }; termag_settings=$(${K}TERMAG_TOOL_SEARCH=1 termag-credentials launch-settings --backend fireworks --model ${KIMI} -) && ${K}command claude --settings "$termag_settings"; }`));
    expect(launchCommandFor('claude --continue', { ...on, project: 'p', workstream: 'w' }))
      .toBe(stored('TERMAG_PANE_CLAUDE', `TERMAG_PROJECT=p TERMAG_WORKSTREAM=w TERMAG_TOOL_SEARCH=1 termag-credentials launch-settings --backend fireworks --model ${KIMI}`, `{ claude() { termag_settings=$(${K}TERMAG_PROJECT=p TERMAG_WORKSTREAM=w TERMAG_TOOL_SEARCH=1 termag-credentials launch-settings --backend fireworks --model ${KIMI} -) && ${K}command claude --settings "$termag_settings" "$@"; }; termag_settings=$(${K}TERMAG_PROJECT=p TERMAG_WORKSTREAM=w TERMAG_TOOL_SEARCH=1 termag-credentials launch-settings --backend fireworks --model ${KIMI} -) && ${K}command claude --settings "$termag_settings" --continue; }`));
    // Only to the box script, never to claude itself or the pane's shell.
    const agents = launchCommandFor('claude', on).match(/&& [^;]*command claude[^;]*/g);
    expect(agents).toHaveLength(2);
    for (const agent of agents!) expect(agent).not.toContain('TERMAG_TOOL_SEARCH');
  });

  // The pane's shell after the agent exits (or from the start, when its
  // session ends): a bare `claude` typed there stays on the backend instead of
  // reading only ~/.claude/settings.json, which is Bedrock's.
  for (const shell of ['sh', 'bash', 'zsh']) {
    const has = spawnSync(shell, ['-c', 'true']).status === 0;
    it.skipIf(!has)(`in ${shell}: a claude typed after the agent exits starts on the backend, with no replay`, () => {
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-claude-'));
      fs.writeFileSync(path.join(bin, 'termag-credentials'), '#!/bin/sh\n[ -n "$FAIL" ] && { echo not set up >&2; exit 3; }\nfor a; do last=$a; done\necho "{$1 $3 $last}"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "claude $TERMAG_SESSION_KIND $TERMAG_SPACE $*"\n', { mode: 0o755 });
      const files = { project: 'ana-termag', mine: null };
      const line = launchCommandFor('claude --continue', { capabilities: [...fw, 'project-files-v1'], provider: 'claude', backend: 'fireworks', model: KIMI, replaySessionId: RID, files });
      const run = (after: string) =>
        // HOME too: a box's /etc/zsh/zshenv puts $HOME/.local/bin, where the real termag-credentials is, first.
        spawnSync(shell, ['-c', `${line}; ${after}`], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: bin }, encoding: 'utf8' });
      const typed = run('claude -r "a b"');
      expect(typed.stdout).toBe(
        `claude interactive ana-termag --settings {launch-settings fireworks ${RID}} --continue\n`
        + `claude interactive ana-termag --settings {launch-settings fireworks -} -r a b\n`);
      // A box where the backend is not set up says why, rather than start Claude Code on Bedrock.
      const refused = run('FAIL=1 claude; echo "rc=$?"');
      expect(refused.stdout.split('\n').slice(1).join('\n')).toBe('rc=3\n');
      fs.rmSync(bin, { recursive: true, force: true });
    });

    // The line is one command to its callers: a failed preLaunch (agentRuntime's
    // `<checkout> && <launch>`) starts nothing, and resumeOrFresh's fallback
    // starts the fresh agent only after a resume that exited 1.
    it.skipIf(!has)(`in ${shell}: a caller's && and resumeOrFresh guard the whole backend launch`, () => {
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-claude-'));
      fs.writeFileSync(path.join(bin, 'termag-credentials'), '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "claude $3"\n[ "$3" = --continue ] && exit "$RESUME_RC"\nexit 0\n', { mode: 0o755 });
      const on = { capabilities: fw, provider: 'claude', backend: 'fireworks' };
      const sh = (typed: string, rc = 0) =>
        spawnSync(shell, ['-c', typed], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: bin, RESUME_RC: String(rc) }, encoding: 'utf8' });
      expect(sh(`false && ${launchCommandFor('claude', on)}; echo "rc=$?"`).stdout).toBe('rc=1\n');
      const resume = resumeOrFresh(launchCommandFor('claude --continue', on), launchCommandFor('claude', on));
      expect(sh(resume, 1).stdout).toBe(`claude --continue\n${RESUME_FALLBACK_NOTICE}\nclaude \n`);
      expect(sh(resume, 0).stdout).toBe('claude --continue\n');
      expect(sh(resume, 143).stdout).toBe('claude --continue\n');
      fs.rmSync(bin, { recursive: true, force: true });
    });

    // The pane's shell reads the stored launch back (deploy/termag-pane-shell):
    // it has to reach tmux as one exact argument, and only from inside tmux.
    it.skipIf(!has)(`in ${shell}: stores the backend launch, whole, in the agent session's tmux environment`, () => {
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-store-'));
      const log = path.join(bin, 'tmux.log');
      fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\nfor a; do printf '[%s]' "$a"; done >> ${log}\necho >> ${log}\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(bin, 'termag-credentials'), '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho claude\n', { mode: 0o755 });
      fs.writeFileSync(path.join(bin, 'termag-agent-otel'), '#!/bin/sh\necho "pi${TERMAG_TRACEPARENT:+ $TERMAG_TRACEPARENT}"\n', { mode: 0o755 });
      const models = Buffer.from(JSON.stringify([{ id: KIMI, label: 'Kimi K3' }])).toString('base64');
      const on = { capabilities: [...fw, 'fireworks-menu-v1', 'fireworks-pi-menu-v1'], backend: 'fireworks', model: KIMI, models, replaySessionId: RID, project: 'p', workstream: 'w', spawn: { id: 'spawnid123' }, toolSearch: true };
      const run = (typed: string, tmux: boolean) => spawnSync(shell, ['-c', typed],
        { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: bin, ...(tmux ? { TMUX: '/tmp/fake,1,0' } : {}) }, encoding: 'utf8' });
      const read = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
      expect(run(launchCommandFor('claude --continue', { ...on, provider: 'claude' }), true).stdout).toBe('claude\n');
      expect(run(launchCommandFor('pi --continue', { ...on, provider: 'pi' }), true).stdout).toBe('pi\n');
      // A prompted pi's parent span reaches pi, and not the stored launch.
      const tp = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
      expect(run(launchCommandFor('pi hi', { ...on, provider: 'pi', traceparent: tp }), true).stdout).toBe(`pi ${tp}\n`);
      const pi = `[set-environment][TERMAG_PANE_PI][TERMAG_PROJECT=p TERMAG_WORKSTREAM=w termag-agent-otel pi -- termag-pi-fireworks --model ${KIMI} --models ${models}]\n`;
      expect(read()).toBe(
        `[set-environment][TERMAG_PANE_CLAUDE][TERMAG_PROJECT=p TERMAG_WORKSTREAM=w TERMAG_TOOL_SEARCH=1 termag-credentials launch-settings --backend fireworks --model ${KIMI} --models ${models}]\n`
        + pi + pi);
      fs.rmSync(log);
      // Outside tmux (a test, a shell that is not a pane): no store, and the launch still runs.
      expect(run(launchCommandFor('claude', { ...on, provider: 'claude' }), false).stdout).toBe('claude\n');
      expect(read()).toBe('');
      fs.rmSync(bin, { recursive: true, force: true });
    });
  }

  it('stores nothing for the default backend, a refusal or another harness', () => {
    expect(launchCommandFor('claude', { capabilities: fw, provider: 'claude', model: 'opus' })).not.toContain('TERMAG_PANE_');
    expect(launchCommandFor('claude', { capabilities: can, provider: 'claude', backend: 'fireworks' })).not.toContain('TERMAG_PANE_');
    expect(launchCommandFor('pi', { capabilities: fw, provider: 'pi' })).not.toContain('TERMAG_PANE_');
    expect(launchCommandFor('devin', { capabilities: fw, provider: 'devin', backend: 'fireworks' })).not.toContain('TERMAG_PANE_');
  });

  it('types no TERMAG_TOOL_SEARCH with the flag off, off Fireworks, or for another harness', () => {
    expect(launchCommandFor('claude', { capabilities: fw, provider: 'claude', backend: 'fireworks', model: KIMI })).not.toContain('TERMAG_TOOL_SEARCH');
    expect(launchCommandFor('claude', { capabilities: fw, provider: 'claude', backend: 'fireworks', model: KIMI, toolSearch: false })).not.toContain('TERMAG_TOOL_SEARCH');
    // The default backend: Claude Code on Bedrock defers MCP tools by itself.
    expect(launchCommandFor('claude', { capabilities: can, provider: 'claude', toolSearch: true })).not.toContain('TERMAG_TOOL_SEARCH');
    expect(launchCommandFor('pi', { capabilities: fw, provider: 'pi', backend: 'fireworks', model: KIMI, toolSearch: true })).not.toContain('TERMAG_TOOL_SEARCH');
    // A box that cannot run Fireworks still gets the refusal line.
    expect(launchCommandFor('claude', { capabilities: can, provider: 'claude', backend: 'fireworks', toolSearch: true })).toMatch(/^echo 'termag: this box cannot run Claude on fireworks yet/);
  });
});

describe('launchCommandFor: a Claude pane in a space gets no skills from it', () => {
  it('types plain claude on a box with space-memory-v1: space memory reaches a pane through its hooks only', () => {
    const caps = ['space-memory-v1', TELEMETRY_REPLAY_CAPABILITY];
    for (const cmd of ['claude', 'claude --continue', 'claude "$(cat /tmp/p)"']) {
      const typed = launchCommandFor(cmd, { capabilities: caps, provider: 'claude', project: 'web', workstream: 'main' });
      expect(typed).not.toMatch(/pane-claude|plugin-dir|termag_claude/);
      expect(typed).toBe(launchCommandFor(cmd, { capabilities: [TELEMETRY_REPLAY_CAPABILITY], provider: 'claude', project: 'web', workstream: 'main' }));
    }
  });
});

describe('resumeOrFresh: a resume with nothing to continue starts fresh', () => {
  it('braces each side, falls back only on status 1, and says why', () => {
    expect(resumeOrFresh('claude --continue', 'claude'))
      .toBe(`{ claude --continue; } || { [ $? -eq 1 ] && echo '${RESUME_FALLBACK_NOTICE}' && claude; }`);
    expect(resumeOrFresh('claude', 'claude')).toBe('claude');
    expect(resumeOrFresh('', 'claude')).toBe('');
  });

  // The typed line in a real shell (the panes' are bash or zsh), with a
  // stand-in claude whose --continue exits as the case says.
  for (const shell of ['sh', 'bash', 'zsh']) {
    const has = spawnSync(shell, ['-c', 'true']).status === 0;
    it.skipIf(!has)(`in ${shell}: no conversation (1) starts fresh; a quit (0) or a stop (143) does not`, () => {
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-or-fresh-'));
      fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "claude $*"\n[ "$1" = --continue ] && exit "$RESUME_RC"\nexit 0\n', { mode: 0o755 });
      // A backend's line has an `&&` of its own, which the braces keep whole.
      const typed = resumeOrFresh('true && claude --continue', 'true && claude');
      const run = (rc: number) => spawnSync(shell, ['-c', typed], { env: { PATH: `${bin}:/usr/bin:/bin`, RESUME_RC: String(rc) }, encoding: 'utf8' }).stdout;
      expect(run(1)).toBe(`claude --continue\n${RESUME_FALLBACK_NOTICE}\nclaude \n`);
      expect(run(0)).toBe('claude --continue\n');
      expect(run(143)).toBe('claude --continue\n');
      fs.rmSync(bin, { recursive: true, force: true });
    });
  }
});

describe('launchCommandFor: a pane in a pull request\'s or a fork\'s checkout never loads its agent config (gotcha pane-pr-checkout-confined)', () => {
  const otel = [...can, AGENT_TELEMETRY_CAPABILITY];
  const PROBE = '"$(git config --local --get "branch.$(git branch --show-current 2>/dev/null).termagCheckout" 2>/dev/null)"';
  const USER_MCP = `"$(jq -ce '{mcpServers: (.mcpServers // {})}' ~/.claude.json 2>/dev/null || echo '{"mcpServers":{}}')"`;
  const CLAUDE_PR = `--strict-mcp-config --mcp-config ${USER_MCP} --setting-sources user`;
  const CLAUDE_FORK = `--strict-mcp-config --mcp-config '{"mcpServers":{}}' --setting-sources user --permission-mode plan`;
  const PI_PR = '--no-approve';
  const PI_FORK = '--no-approve --no-extensions --no-skills --tools read,grep,find,ls';
  const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  /** One arm of the typed case: what a pr or a fork checkout runs. */
  const arm = (line: string, kind: 'pr' | 'fork') => line.split(`${kind}) `)[1].split(';; ')[0];
  /** A kind's call: its notice once, in TERMAG_PANE_NOTICE, which termag_launch prints (Claude's box script also hooks it). */
  const noticed = (notice: string, args: string) => `TERMAG_PANE_NOTICE=${quoted(notice)} termag_launch ${args}`;
  /** The launch, typed once as a function whose arguments are a kind's (`"$@"` where they go), then the check: one group. */
  const guarded = (launch: string, pr: string, fork: string) =>
    `{ termag_launch() { [ -z "\${TERMAG_PANE_NOTICE-}" ] || printf '%s\\n' "$TERMAG_PANE_NOTICE"; ${launch}; }; case ${PROBE} in pr) ${pr};; fork) ${fork};; *) termag_launch;; esac; }`;

  it('types the launch once, and each kind\'s arguments to it behind a check of the branch\'s termagCheckout', () => {
    const launch = `${K}claude --settings "$(${K}TERMAG_INFERENCE_BACKEND=default termag-credentials telemetry-launch -)" "$@"`;
    expect(launchCommandFor('claude', { capabilities: can, provider: 'claude', confineCheckout: true }))
      .toBe(guarded(launch, noticed(confinedNotice('claude', 'pr'), CLAUDE_PR), noticed(confinedNotice('claude', 'fork'), CLAUDE_FORK)));
    // A same-repo pull request keeps the person's own tools and servers; only a fork's waits on plan mode.
    expect(confinedNotice('claude', 'pr')).not.toContain('plan mode');
    expect(confinedNotice('claude', 'fork')).toContain('plan mode');
  });

  it('leaves the launch as it was without the option, and for an agent it has no confinement for', () => {
    expect(launchCommandFor('claude', { capabilities: can, provider: 'claude' })).toBe(`${K}claude --settings "$(${K}TERMAG_INFERENCE_BACKEND=default termag-credentials telemetry-launch -)"`);
    expect(launchCommandFor('claude', { capabilities: can, provider: 'claude', confineCheckout: false })).not.toContain('case ');
    for (const [cmd, provider] of [['cursor-agent', 'cursor'], ['devin', 'devin'], ['codex --no-alt-screen -a on-request', 'codex'], ['gemini', 'gemini']] as const) {
      expect(confinesCheckout(provider)).toBe(false);
      expect(launchCommandFor(cmd, { capabilities: otel, provider, confineCheckout: true })).toBe(launchCommandFor(cmd, { capabilities: otel, provider }));
    }
    expect(confinesCheckout('claude')).toBe(true);
    expect(confinesCheckout('pi')).toBe(true);
    // No pane command, a refusal, and a command that is not the harness's own stay as they are.
    expect(launchCommandFor('', { capabilities: otel, provider: 'claude-chat', confineCheckout: true })).toBe('');
    expect(launchCommandFor('claude', { capabilities: can, provider: 'claude', backend: 'fireworks', confineCheckout: true })).toMatch(/^echo 'termag: this box cannot run Claude on fireworks/);
    expect(launchCommandFor('something-else', { capabilities: can, provider: 'claude', confineCheckout: true })).toBe(`${K}something-else`);
  });

  it('puts a kind\'s arguments right after the harness\'s word, ahead of a resume\'s or a brief\'s own words', () => {
    const typed = (cmd: string, o: Partial<Parameters<typeof launchCommandFor>[1]> = {}) =>
      launchCommandFor(cmd, { capabilities: ['credentials-v1'], provider: 'claude', confineCheckout: true, ...o });
    expect(typed('claude --continue')).toContain(`termag_launch() { [ -z "\${TERMAG_PANE_NOTICE-}" ] || printf '%s\\n' "$TERMAG_PANE_NOTICE"; ${K}claude "$@" --continue; };`);
    expect(arm(typed('claude --continue'), 'pr')).toBe(noticed(confinedNotice('claude', 'pr'), CLAUDE_PR));
    expect(typed('claude "$(cat /tmp/brief)"')).toContain(`${K}claude "$@" "$(cat /tmp/brief)"; };`);
    expect(typed('claude', { model: 'opus' })).toContain(`${K}claude --model opus "$@"; };`);
    // Fireworks' Claude defines a claude() for the pane's shell, generic, so a claude typed later loads everything.
    const fireworks = typed('claude --continue', { capabilities: [...otel, 'fireworks-v1'], backend: 'fireworks' });
    expect(fireworks).toContain(`&& ${K}command claude --settings "$termag_settings" "$@" --continue; }`);
    expect(fireworks).toContain(`command claude --settings "$termag_settings" "$@"; }`);
  });

  it('gives pi the person\'s own setup without the checkout\'s .pi files, and a fork\'s read-only tools', () => {
    const n = (kind: 'pr' | 'fork', launcher: string) => confinedNotice('pi', kind, launcher);
    expect(launchCommandFor('pi --continue', { capabilities: otel, provider: 'pi', confineCheckout: true })).toBe(guarded(
      `${K}termag-agent-otel pi -- pi "$@" --continue`,
      noticed(n('pr', 'pi'), PI_PR), noticed(n('fork', 'pi'), PI_FORK)));
    // On a backend the notice names the stored launch, --model included (termag-pi-fireworks exits 2 without
    // one), but never the model menu: a bare `pi` runs the stored launch only in a zsh pane with the pane-shell
    // hook, and a bare pi there would leave the backend (Bugbot, Devin on #1400).
    const menu = fireworksMenuArg([{ id: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3' }]);
    const fw = launchCommandFor('pi', {
      capabilities: [...otel, 'fireworks-v1', FIREWORKS_PI_MENU_CAPABILITY], provider: 'pi', backend: 'fireworks',
      model: 'accounts/fireworks/models/kimi-k3', models: menu, confineCheckout: true,
    });
    expect(arm(fw, 'pr')).toBe(noticed(n('pr', 'termag-pi-fireworks --model accounts/fireworks/models/kimi-k3'), PI_PR));
    expect(arm(fw, 'fork')).toBe(noticed(n('fork', 'termag-pi-fireworks --model accounts/fireworks/models/kimi-k3'), PI_FORK));
    // Each notice is in the line once: a box's restore sends a resume and its fallback in one tmux command (Devin on #2768).
    expect(fw.split(quoted(n('pr', 'termag-pi-fireworks --model accounts/fireworks/models/kimi-k3')))).toHaveLength(2);
    // The menu goes in as often as without the guard (the stored launch and the launch): a launch line past
    // tmux's command size fails before pi starts (Devin on #1400).
    const plain = launchCommandFor('pi', {
      capabilities: [...otel, 'fireworks-v1', FIREWORKS_PI_MENU_CAPABILITY], provider: 'pi', backend: 'fireworks',
      model: 'accounts/fireworks/models/kimi-k3', models: menu,
    });
    expect(plain.split(menu)).toHaveLength(3);
    expect(fw.split(menu)).toHaveLength(3);
  });

  // The typed line in a real shell (the panes' are bash or zsh), in git
  // checkouts marked as git-worktree-pr.js and git-worktree-own.js mark them,
  // with a stand-in claude that prints its arguments.
  for (const shell of ['sh', 'bash', 'zsh']) {
    const has = spawnSync(shell, ['-c', 'true']).status === 0;
    it.skipIf(!has)(`in ${shell}: a pr or a fork branch starts its own way; own, unmarked, detached and no repository start as before`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-confine-'));
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin);
      // It prints the notice it was given, as termag-credentials telemetry-launch reads it for the SessionStart hook.
      fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n[ -z "$TERMAG_PANE_NOTICE" ] || echo "notice: $TERMAG_PANE_NOTICE"\necho "claude $*"\ncase " $* " in *" --continue "*) exit "${RESUME_RC:-0}";; esac\n', { mode: 0o755 });
      // jq where the box has it, when this machine has it: it reads the person's own servers.
      const jq = spawnSync('sh', ['-c', 'command -v jq'], { encoding: 'utf8' }).stdout.trim();
      const env = { PATH: `${bin}:${jq ? `${path.dirname(jq)}:` : ''}/usr/bin:/bin`, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
      const git = (cwd: string, ...args: string[]) => {
        const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, env, encoding: 'utf8' });
        expect(r.status, r.stderr).toBe(0);
      };
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(repo);
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
      const typed = launchCommandFor('claude', { capabilities: ['credentials-v1'], provider: 'claude', confineCheckout: true });
      const run = (cwd: string, line = typed, extra: Record<string, string> = {}) => {
        const r = spawnSync(shell, ['-c', line], { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
        return `${r.stderr}${r.stdout}`;
      };
      // This box has no telemetry-replay-v1, so no box script reads TERMAG_PANE_NOTICE: the echo (first line) is
      // what says it, once Claude quits. The stub's `notice:` line is the variable reaching the call.
      const prLaunch = (servers = '{"mcpServers":{}}') =>
        `${confinedNotice('claude', 'pr')}\nnotice: ${confinedNotice('claude', 'pr')}\nclaude --strict-mcp-config --mcp-config ${servers} --setting-sources user\n`;
      const fork = `${confinedNotice('claude', 'fork')}\nnotice: ${confinedNotice('claude', 'fork')}\nclaude --strict-mcp-config --mcp-config {"mcpServers":{}} --setting-sources user --permission-mode plan\n`;

      expect(run(repo)).toBe('claude \n');
      // An unmarked checkout calls termag_launch with no notice; a shell with nounset (an owner's dotfiles) still starts it.
      expect(run(repo, `set -u; ${typed}`)).toBe('claude \n');
      git(repo, 'config', '--local', 'branch.main.termagCheckout', 'own');
      expect(run(repo)).toBe('claude \n');
      git(repo, 'config', '--local', 'branch.main.termagCheckout', 'pr');
      expect(run(repo)).toBe(prLaunch());
      git(repo, 'config', '--local', 'branch.main.termagCheckout', 'fork');
      expect(run(repo)).toBe(fork);
      // The notice is the launch's alone: a claude typed after it in the same shell gets none. In bash and zsh,
      // the panes' shells; a POSIX shell (macOS's sh) keeps an assignment in front of a function after it returns.
      if (shell !== 'sh') expect(run(repo, `${typed}; claude`)).toBe(`${fork}claude \n`);
      // A same-repo PR keeps the person's own servers (~/.claude.json's user scope), never a project's.
      if (jq) {
        // An empty ~/.claude.json: jq prints nothing and exits 0 without -e, which would type an empty --mcp-config (Bugbot).
        fs.writeFileSync(path.join(dir, '.claude.json'), '');
        git(repo, 'config', '--local', 'branch.main.termagCheckout', 'pr');
        expect(run(repo)).toBe(prLaunch());
        fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ mcpServers: { metaterm: { command: 'm' } }, projects: { [repo]: { mcpServers: { theirs: { command: 't' } } } } }));
        expect(run(repo)).toBe(prLaunch('{"mcpServers":{"metaterm":{"command":"m"}}}'));
        fs.rmSync(path.join(dir, '.claude.json'));
      }
      // A workstream: a linked worktree whose branch git-worktree-add-pr marked.
      const ws = path.join(repo, '.worktrees', 'pr-7');
      git(repo, 'worktree', 'add', '-q', '-b', 'feat/x', ws);
      expect(run(ws)).toBe('claude \n');
      git(ws, 'config', '--local', 'branch.feat/x.termagCheckout', 'pr');
      expect(run(ws)).toBe(prLaunch());
      // A tag of the same name makes `symbolic-ref --short` say heads/feat/x; the mark is still found (Devin on #1400).
      git(ws, 'tag', 'feat/x');
      expect(run(ws)).toBe(prLaunch());
      // Its resume falls back to a fresh launch, the same way, and only on status 1.
      const resume = resumeOrFresh(launchCommandFor('claude --continue', { capabilities: ['credentials-v1'], provider: 'claude', confineCheckout: true }), typed);
      const prResume = prLaunch().replace(/\n$/, ' --continue\n');
      expect(run(ws, resume, { RESUME_RC: '1' })).toBe(`${prResume}${RESUME_FALLBACK_NOTICE}\n${prLaunch()}`);
      expect(run(ws, resume, { RESUME_RC: '0' })).toBe(prResume);
      // The typed line is one command: a stop (143) runs nothing more, and a failed `pre &&` (a clone) runs nothing
      // at all and keeps its status (Bugbot, Devin on #1400).
      expect(run(ws, resume, { RESUME_RC: '143' })).toBe(prResume);
      const failed = spawnSync(shell, ['-c', `(exit 128) && ${typed}`], { cwd: ws, env, encoding: 'utf8' });
      expect(`${failed.stderr}${failed.stdout}`).toBe('');
      expect(failed.status).toBe(128);
      // Detached, and outside any repository: as before, with nothing on stderr.
      git(repo, 'checkout', '-q', '--detach');
      expect(run(repo)).toBe('claude \n');
      const plainDir = path.join(dir, 'plain');
      fs.mkdirSync(plainDir);
      expect(run(plainDir)).toBe('claude \n');
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }
});
describe('inferenceEnvPrefix: the inference backend on the resource', () => {
  it('asks the box script to name the default backend, with the launch model when it is an id', () => {
    expect(inferenceEnvPrefix()).toBe('TERMAG_INFERENCE_BACKEND=default ');
    expect(inferenceEnvPrefix('us.anthropic.claude-opus-5-5')).toBe('TERMAG_INFERENCE_BACKEND=default TERMAG_INFERENCE_MODEL=us.anthropic.claude-opus-5-5 ');
    expect(inferenceEnvPrefix('opus; rm -rf ~')).toBe('TERMAG_INFERENCE_BACKEND=default ');
  });

  it('is on a Claude launch through telemetry-launch only: a model backend names its own, the other agents none', () => {
    const fw = [...can, AGENT_TELEMETRY_CAPABILITY, 'fireworks-v1'];
    expect(launchCommandFor('claude', { capabilities: fw, provider: 'claude', backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' })).not.toContain('TERMAG_INFERENCE_');
    expect(launchCommandFor('devin', { capabilities: fw, provider: 'devin' })).not.toContain('TERMAG_INFERENCE_');
    expect(launchCommandFor('claude', { capabilities: ['credentials-v1'], provider: 'claude' })).not.toContain('TERMAG_INFERENCE_');
  });
});

describe('a pane\'s Project files and My files', () => {
  const files = { project: 'ana-termag', mine: 'ana-my-files' };
  it('go in the agent\'s own environment, right after its kind, on every launch shape', () => {
    expect(filesEnvPrefix(files)).toBe('TERMAG_SPACE=ana-termag TERMAG_MY_FILES=ana-my-files ');
    const claude = launchCommandFor('claude', { capabilities: can, provider: 'claude', files });
    expect(claude.startsWith(`${PANE_KIND_ENV}TERMAG_SPACE=ana-termag TERMAG_MY_FILES=ana-my-files claude --settings`)).toBe(true);
    const wrapped = launchCommandFor('cursor-agent', { capabilities: [...can, AGENT_TELEMETRY_CAPABILITY], provider: 'cursor', files });
    expect(wrapped.startsWith(`${PANE_KIND_ENV}TERMAG_SPACE=ana-termag TERMAG_MY_FILES=ana-my-files `)).toBe(true);
    const bare = launchCommandFor('codex', { capabilities: [], provider: 'codex', files });
    expect(bare).toBe(`${PANE_KIND_ENV}TERMAG_SPACE=ana-termag TERMAG_MY_FILES=ana-my-files codex`);
  });

  it('go on the agent, not the settings assignment, on Fireworks, and never inside the box script', () => {
    const line = launchCommandFor('claude', { capabilities: [...can, 'fireworks-v1'], provider: 'claude', backend: 'fireworks', files });
    expect(line).toBe(stored('TERMAG_PANE_CLAUDE', `termag-credentials launch-settings --backend fireworks`, `{ claude() { termag_settings=$(${PANE_KIND_ENV}termag-credentials launch-settings --backend fireworks -) && ${PANE_KIND_ENV}TERMAG_SPACE=ana-termag TERMAG_MY_FILES=ana-my-files command claude --settings "$termag_settings" "$@"; }; termag_settings=$(${PANE_KIND_ENV}termag-credentials launch-settings --backend fireworks -) && ${PANE_KIND_ENV}TERMAG_SPACE=ana-termag TERMAG_MY_FILES=ana-my-files command claude --settings "$termag_settings"; }`));
    // Claude's own launch: once, on the agent; the settings subshell keeps its env as it was.
    expect(launchCommandFor('claude', { capabilities: can, provider: 'claude', files }).match(/TERMAG_SPACE=/g)).toHaveLength(1);
    // A refusal types no agent, so it gets nothing.
    expect(launchCommandFor('claude', { capabilities: can, provider: 'claude', backend: 'fireworks', files })).not.toContain('TERMAG_SPACE');
  });

  it('leaves the launch as it was without them, and drops a name that isn\'t a space name', () => {
    expect(launchCommandFor('codex', { capabilities: [], provider: 'codex' })).toBe(`${PANE_KIND_ENV}codex`);
    expect(launchCommandFor('codex', { capabilities: [], provider: 'codex', files: null })).toBe(`${PANE_KIND_ENV}codex`);
    expect(filesEnvPrefix({ project: 'ana-termag', mine: null })).toBe('TERMAG_SPACE=ana-termag ');
    expect(filesEnvPrefix({ project: 'x; rm -rf ~', mine: '$(id)' })).toBe('');
    expect(launchCommandFor('', { capabilities: [], provider: 'codex', files })).toBe('');
  });
});
