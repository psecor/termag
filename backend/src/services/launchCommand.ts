/**
 * The command typed into an agent pane, and what it can carry: the browser
 * session recording the launch came from (a deployment that adds a recorder
 * returns its id from frontend/src/observability.ts replaySessionId; termag
 * ships none), and, for the agents other than Claude Code, termag's telemetry.
 *
 * A browser-started Claude Code session can be filed under that recording by
 * a `termag.replay.id` resource attribute holding its id; a `--settings` key
 * outranks the user settings file termag's telemetry is merged into
 * (deploy/termag-credentials apply telemetry), so the launch types
 * `claude --settings "$(termag-credentials telemetry-launch <id>)"` and the
 * box prints the settings' resource attributes plus the id (or `{}` when
 * termag's telemetry is off there, so the launch never breaks on it). Only a
 * box whose agent advertises TELEMETRY_REPLAY_CAPABILITY has the subcommand;
 * everything else gets the bare command. A shared trace id is not on offer:
 * an interactive Claude Code session ignores an inbound TRACEPARENT by
 * design, so this is the join.
 *
 * A workstream on a model backend other than its harness's default
 * (Workflow.backend) starts there, resume and prompt
 * included. Claude Code stays `claude`, with the backend's settings as its
 * one `--settings` (the box merges the telemetry ones in: Claude Code reads
 * only the last), and `&&` so a box where the backend is not set up says why
 * rather than starting Claude Code on its default. pi starts through the
 * backend's launcher in place of plain pi.
 */

import { PROVIDERS } from '../providers/registry';
import { FIREWORKS_CAPABILITY, FIREWORKS_MENU_CAPABILITY, FIREWORKS_PI_MENU_CAPABILITY, TOOL_SEARCH_ENV } from './fireworksGateway';

export const TELEMETRY_REPLAY_CAPABILITY = 'telemetry-replay-v1';

/**
 * The box has termag-agent-otel and takes the agent-telemetry delivery
 * (services/credentialDelivery.ts). Cursor, Devin and
 * pi launches go through it there: Devin needs it for its export at
 * all, and the other two get the replay id from it. Codex is started by the
 * box's status bridge, which uses it itself.
 */
export const AGENT_TELEMETRY_CAPABILITY = 'agent-telemetry-v1';
const OTEL_WRAPPED = new Set(['cursor', 'devin', 'pi']);

// A recorder id is up to 28 base62 characters; the box script accepts
// the same range. Letters and digits only: the id is typed into a shell and
// goes into OTEL_RESOURCE_ATTRIBUTES unescaped.
const REPLAY_SESSION_ID = /^[A-Za-z0-9]{20,64}$/;

/** The replay id a request carried, or null for anything that is not one. */
export function replaySessionIdFrom(value: unknown): string | null {
  return typeof value === 'string' && REPLAY_SESSION_ID.test(value) ? value : null;
}

export interface LaunchOptions {
  /** The replay the launch came from (replaySessionIdFrom), if any. */
  replaySessionId?: string | null;
  /** The box agent's advertised capabilities. */
  capabilities: string[];
  /** The registry id of the provider whose command this is. */
  provider?: string;
  /** The termag project and workstream the pane belongs to, for the session's resource (termag.project, termag.workstream). */
  project?: string | null;
  workstream?: string | null;
  /** The workstream's model backend (Workflow.backend); null or absent = the harness's default. */
  backend?: string | null;
  /** The model to start on (Workflow.model, `--model`), checked by the caller against
   *  services/modelChoices.ts; null or absent = the backend's default. */
  model?: string | null;
  /** On a non-default backend: Claude Code's small/fast model, and the context window to give the box. */
  fastModel?: string;
  context?: number;
  /** On Fireworks: the flag's models for the harness's /model (fireworksMenuArg), typed only to a box that takes them:
   *  fireworks-menu-v1 for Claude Code, fireworks-pi-menu-v1 for pi. */
  models?: string;
  /** Claude Code on Fireworks (fireworks-tool-search-enabled): TOOL_SEARCH_ENV ahead of launch-settings, so MCP
   *  tool schemas are deferred. An environment variable, so a box script that predates it ignores it. */
  toolSearch?: boolean;
  /** A spawned agent's spawn (spawnTelemetryFor), for the resource's termag.spawn.*. */
  spawn?: SpawnTelemetry | null;
  /** Start the agent confined when the pane's checkout came from a pull request or a fork
   *  (checkoutGuarded): every box pane of a provider that has a confined launch. */
  confineCheckout?: boolean;
  /**
   * The pane's Project files and My files (services/projectFiles.ts paneFilesFor), already granted to the box,
   * for the agent's TERMAG_SPACE and TERMAG_MY_FILES (filesEnvPrefix). Only for a box with project-files-v1.
   */
  files?: { project: string | null; mine: string | null } | null;
  /**
   * Pi's parent span for a launch that carries a prompt (agentRuntime's agentTraceparent), as TERMAG_TRACEPARENT
   * on the agent's command. Ahead of the line but inside withPaneLaunch's group, since an assignment can't precede
   * a `{`, and never in the stored launch.
   */
  traceparent?: string;
}

/** What a spawned agent's launch names of its spawn. */
export interface SpawnTelemetry {
  id: string;
  root?: string | null;
  depth?: number | null;
  parentProject?: string | null;
  parentWorkstream?: string | null;
  parentBox?: string | null;
}

// fireworksMenuArg's base64, typed into a shell.
const MODELS_ARG = /^[A-Za-z0-9+/=]{1,12000}$/;

// A model id is typed into a shell: aliases (opus), Fireworks ids
// (accounts/fireworks/models/kimi-k3), Bedrock profiles (us.anthropic.…:0).
const MODEL_ARG = /^[A-Za-z0-9._:/-]{1,160}$/;

/** `--model <id>` right after the command's first word, which is the harness. */
function withModel(command: string, modelArgs: string[]): string {
  if (modelArgs.length === 0) return command;
  const [first, ...rest] = command.split(' ');
  return [first, ...modelArgs, ...rest].join(' ');
}

// What a box must advertise to start a harness on each backend.
const BACKEND_CAPABILITY: Record<string, string> = { fireworks: FIREWORKS_CAPABILITY, vercel: 'vercel-gateway-v1' };

// What a box must advertise to take a harness's /model list (`--models`).
const MENU_CAPABILITY: Record<string, string> = { claude: FIREWORKS_MENU_CAPABILITY, pi: FIREWORKS_PI_MENU_CAPABILITY };

// pi's launcher per backend, in place of the launch command's first word.
const PI_LAUNCHER: Record<string, string> = { fireworks: 'termag-pi-fireworks' };

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A line typed into the pane instead of an agent that cannot start, saying why. */
export function refusalLine(why: string): string {
  return `echo ${shellQuote(why)}`;
}

/**
 * A resume (`resume`, already through launchCommandFor) that falls back to a
 * fresh launch (`fresh`, likewise) when it exits 1: what Claude Code's
 * `--continue` does in a directory with no interactive conversation ("No
 * conversation found to continue", for instance where only headless `claude
 * -p` sessions ran). Only status 1: a resumed agent the user quit (0), or
 * one a tool update stopped (SIGTERM, 143) for the orchestrator to resume on
 * the new binary, leaves the pane at its shell as before. Each side is
 * braced, so a backend's `termag_settings=$(…) && claude …` stays whole; the
 * line before the fresh launch says why the pane did not resume.
 */
export function resumeOrFresh(resume: string, fresh: string): string {
  if (!resume || !fresh || resume === fresh) return resume;
  return `{ ${resume}; } || { [ $? -eq 1 ] && ${refusalLine(RESUME_FALLBACK_NOTICE)} && ${fresh}; }`;
}

export const RESUME_FALLBACK_NOTICE = 'termag: no conversation to continue here; starting a new one';

/**
 * The launch moved onto the workstream's backend (`final`: typed as it is, or
 * `command`: still to be wrapped for telemetry). A box that cannot run it gets
 * a line that says so rather than the default backend in disguise. Null when
 * the backend is the default, the provider cannot run on it, or the command
 * is not the provider's own.
 */
function onBackend(
  launchCommand: string, opts: LaunchOptions & { id: string | null; env: string },
): ({ final: string } | { command: string }) & { store?: PaneLaunch } | null {
  const { provider, backend, capabilities, id, env, model, fastModel, context, models, toolSearch, project, workstream } = opts;
  if (!backend || !provider || !(PROVIDERS[provider]?.backends ?? []).includes(backend)) return null;
  const capability = BACKEND_CAPABILITY[backend];
  if (capability && !capabilities.includes(capability)) {
    return { final: refusalLine(`termag: this box cannot run ${PROVIDERS[provider].displayName} on ${backend} yet; update it (termag-box-update), or switch this workstream back to the default backend`) };
  }
  const [first, ...rest] = launchCommand.split(' ');
  if (first !== PROVIDERS[provider].launchCommand.split(' ')[0]) return null;
  // The model, Claude Code's fast model, the window and its /model menu go
  // to the box script with the launch: the box keeps no model list.
  //
  const pick = [
    ...(model && MODEL_ARG.test(model) ? ['--model', model] : []),
    ...(provider === 'claude' && fastModel && MODEL_ARG.test(fastModel) ? ['--fast', fastModel] : []),
    ...(context && Number.isInteger(context) ? ['--context', String(context)] : []),
    ...(models && MODELS_ARG.test(models) && (backend === 'vercel' || capabilities.includes(MENU_CAPABILITY[provider] ?? '')) ? ['--models', models] : []),
  ];
  if (provider === 'claude') {
    // With tool search on, the box script leaves Claude Code's experimental betas on.
    const search = toolSearch && backend === 'fireworks' ? TOOL_SEARCH_ENV : '';
    const run = (replay: string) => {
      const settings = [`${PANE_KIND_ENV}${env}${search}termag-credentials launch-settings --backend ${backend}`, ...pick, replay].join(' ');
      return `termag_settings=$(${settings}) && ${PANE_KIND_ENV}command claude --settings "$termag_settings"`;
    };
    // The pane's shell is the person's once the agent exits, and a bare
    // `claude` typed there reads only ~/.claude/settings.json: Bedrock. So the
    // line first defines `claude` in that shell as this backend's launch (no
    // replay: the person starts it, not the browser), and the agent itself
    // runs `command claude`, past the function. The function lives as long as
    // the pane's shell, and Switch agent kills the pane (stopAgentPane), so it
    // never outlives the workstream's backend. Defined ahead of the launch,
    // not after it, so the line's status stays the agent's (resumeOrFresh).
    // The whole line is one `{ …; }` group (current shell, so the function
    // stays), so a caller's `pre && <line>` or resumeOrFresh's `[ $? -eq 1 ]
    // && <line>` guards the agent's launch too, not only the definition.
    return {
      final: `{ claude() { ${run('-')} "$@"; }; ${[run(id ?? '-'), ...rest].join(' ')}; }`,
      store: { name: 'TERMAG_PANE_CLAUDE', value: [`${resourceEnvPrefix(project, workstream)}${search}termag-credentials launch-settings --backend ${backend}`, ...pick].join(' ') },
    };
  }
  const launcher = provider === 'pi' ? PI_LAUNCHER[backend] : undefined;
  return launcher ? { command: [launcher, ...pick, ...rest].join(' '), store: { name: 'TERMAG_PANE_PI', value: [launcher, ...pick].join(' ') } } : null;
}

/**
 * The workstream's backend launch, without the browser's replay id, the
 * spawn's ids or the launch's own arguments, for the agent session's tmux
 * environment: the box's
 * deploy/termag-pane-shell reads it at each `claude` or `pi` typed by hand in
 * the workstream's panes. TERMAG_PANE_CLAUDE is the words ahead of the replay
 * id in `termag-credentials launch-settings … <replay|->`, TERMAG_PANE_PI pi's
 * whole launch. Stored by the launch line itself, so it lives exactly as long
 * as the agent session: Switch agent kills it, and the next launch stores its
 * own backend's or none.
 */
interface PaneLaunch {
  name: 'TERMAG_PANE_CLAUDE' | 'TERMAG_PANE_PI';
  value: string;
}

/**
 * `{ [ -z "${TMUX-}" ] || tmux set-environment <name> '<value>' 2>/dev/null;
 * <line>; }`: the group keeps the line one command to its callers (a `pre &&
 * <line>`, resumeOrFresh), and the store's own failure never stops the
 * launch. Only inside tmux: outside it, `tmux set-environment` would set the
 * variable on whichever session of the default server was used last. Nothing
 * for a line with no agent on it.
 */
function withPaneLaunch(line: string, store?: PaneLaunch): string {
  if (!line || !store) return line;
  return `{ [ -z "\${TMUX-}" ] || tmux set-environment ${store.name} ${shellQuote(store.value)} 2>/dev/null; ${line}; }`;
}

/**
 * `TERMAG_SESSION_KIND=interactive `, ahead of the agent's own command, so
 * the agent and every tool it runs see what kind of termag session they are
 * in: the
 * value its resource's termag.session.kind has. Only on the command, never
 * exported into the pane's shell, which is a person's once the agent exits.
 * Claude Code's box script (telemetry-launch, launch-settings) gets it too,
 * so a kind the pane's shell inherited never names a pane's resource.
 */
export const PANE_KIND_ENV = 'TERMAG_SESSION_KIND=interactive ';

// Project and workstream names are already limited to these by their routes
// (routes/projects.ts, routes/workstreams.ts); checked again here because the
// value is typed into a shell and goes into OTEL_RESOURCE_ATTRIBUTES unescaped.
const RESOURCE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * `TERMAG_PROJECT=<p> TERMAG_WORKSTREAM=<w> ` ahead of the box script, which
 * reads the two into the resource (termag-credentials telemetry-launch,
 * termag-agent-otel). Environment, not flags, so a box whose scripts predate
 * them ignores the pair rather than fail the launch. Both or neither.
 */
export function resourceEnvPrefix(project?: string | null, workstream?: string | null): string {
  if (!project || !workstream || !RESOURCE_NAME.test(project) || !RESOURCE_NAME.test(workstream)) return '';
  return `TERMAG_PROJECT=${project} TERMAG_WORKSTREAM=${workstream} `;
}

/**
 * `TERMAG_INFERENCE_BACKEND=default [TERMAG_INFERENCE_MODEL=<id>] ` ahead of
 * Claude Code's box script on the harness's own backend: the box script reads
 * which one that is (termag's Claude gateway to Bedrock, the owner's own
 * login, ...) and names it, with the launch's model, as
 * termag.inference.backend and termag.inference.model (termag-credentials
 * inference_resource). A
 * model backend's launch names its own (launch-settings --backend).
 * Environment, so an older box script ignores it.
 */
export function inferenceEnvPrefix(model?: string | null): string {
  return `TERMAG_INFERENCE_BACKEND=default ${model && MODEL_ARG.test(model) ? `TERMAG_INFERENCE_MODEL=${model} ` : ''}`;
}

// Spawn, root and box ids are cuids; checked again for the shell and the resource.
const SPAWN_ID = /^[a-z0-9]{8,40}$/;

/**
 * `TERMAG_SPAWN_ID=<id> …` ahead of the box script, which reads it into the
 * resource as termag.spawn.id, .root, .depth and termag.spawn.parent.*
 * (termag-credentials work-resource), so a spawned agent's spans name the
 * tree it is in and who started it. Each bad value is left out on its own
 * (the parent's project and workstream together), and everything without a
 * good id. Environment, like resourceEnvPrefix, so an older box ignores it.
 */
export function spawnEnvPrefix(spawn?: SpawnTelemetry | null): string {
  if (!spawn || !SPAWN_ID.test(spawn.id)) return '';
  const parts = [`TERMAG_SPAWN_ID=${spawn.id}`];
  if (spawn.root && SPAWN_ID.test(spawn.root)) parts.push(`TERMAG_SPAWN_ROOT=${spawn.root}`);
  if (Number.isInteger(spawn.depth) && (spawn.depth as number) >= 1 && (spawn.depth as number) <= 999) parts.push(`TERMAG_SPAWN_DEPTH=${spawn.depth}`);
  if (spawn.parentProject && spawn.parentWorkstream && RESOURCE_NAME.test(spawn.parentProject) && RESOURCE_NAME.test(spawn.parentWorkstream)) {
    parts.push(`TERMAG_SPAWN_PARENT_PROJECT=${spawn.parentProject}`, `TERMAG_SPAWN_PARENT_WORKSTREAM=${spawn.parentWorkstream}`);
  }
  if (spawn.parentBox && SPAWN_ID.test(spawn.parentBox)) parts.push(`TERMAG_SPAWN_PARENT_BOX=${spawn.parentBox}`);
  return `${parts.join(' ')} `;
}

const SPACE_NAME = /^[a-z0-9-]{2,40}$/;

/**
 * `TERMAG_SPACE=<project files> TERMAG_MY_FILES=<my files> ` ahead of the
 * agent: the box's `termag
 * space` then saves a path with no space to Project files and `--mine` to My
 * files, as a chat turn's do (agent/chat-runner.js). Each name is checked
 * again, since it is typed into a shell; a bad one, or none, is left out.
 */
export function filesEnvPrefix(files?: { project: string | null; mine: string | null } | null): string {
  if (!files) return '';
  const parts = [];
  if (files.project && SPACE_NAME.test(files.project)) parts.push(`TERMAG_SPACE=${files.project}`);
  if (files.mine && SPACE_NAME.test(files.mine)) parts.push(`TERMAG_MY_FILES=${files.mine}`);
  return parts.length ? `${parts.join(' ')} ` : '';
}

/**
 * The agent command with filesEnvPrefix right after each PANE_KIND_ENV that
 * starts a command, which is where the agent's own environment is set: the
 * line's start, or after `&&` / `||` (Fireworks' Claude assigns its settings
 * first, then runs `TERMAG_SESSION_KIND=interactive claude …`). Never inside
 * a `$(…)`, where the box script runs. A line with no agent command on it (a
 * refusal) is left as it is.
 */
function withFilesEnv(command: string, files: LaunchOptions['files']): string {
  const prefix = filesEnvPrefix(files);
  if (!command || !prefix) return command;
  return command.replace(AGENT_COMMAND_START, (_m, lead: string) => `${lead}${PANE_KIND_ENV}${prefix}`);
}

const AGENT_COMMAND_START = new RegExp(`(^|&& |\\|\\| )${PANE_KIND_ENV.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'g');

/**
 * What a pane's agent starts with in a checkout made from a pull request
 * (gotcha pane-pr-checkout-confined). The checkout's agent config is the
 * pull request author's, and it runs as the box user once loaded: Claude's
 * .claude/settings*.json (hooks, apiKeyHelper, env, allow rules) and
 * .mcp.json servers, pi's .pi files. So it never loads, as GitHub never
 * hands a pull request's workflow the repository's secrets; the person's own
 * setup still does.
 * - `pr` (a pull request from the same repository, whose author can already
 *   push to it): Claude loads only the box user's settings, where the status
 *   hooks are (deploy/claude-settings.json), and only the user-scope MCP
 *   servers in ~/.claude.json (metaterm and the owner's connectors, which
 *   termag-reconcile and termag-credentials write there), read in the pane
 *   when the line runs; pi passes `--no-approve`, which keeps the checkout's
 *   .pi files from loading (agent/chat-runner.js piTurnArgs). Their tools are
 *   as always.
 * - `fork`: as well, Claude waits on plan mode (nothing is edited or run until
 *   the person approves a plan or leaves it with Shift+Tab) and has no MCP
 *   server at all, and pi gets the runner's read-only tools and no extension
 *   or skill; pi's status extension is an explicit `-e`,
 *   which still loads.
 * --mcp-config comes first because it takes values up to the next option,
 * and a brief is the command's last word. Cursor, Devin and Codex are not
 * covered (yet).
 */
const CONFINED_ARGS: Record<string, Record<CheckoutKind, string[]>> = {
  claude: {
    // -e: an empty ~/.claude.json prints nothing yet exits 0 without it, which would type an empty --mcp-config.
    pr: ['--strict-mcp-config', '--mcp-config', `"$(jq -ce '{mcpServers: (.mcpServers // {})}' ~/.claude.json 2>/dev/null || echo '{"mcpServers":{}}')"`, '--setting-sources', 'user'],
    fork: ['--strict-mcp-config', '--mcp-config', `'{"mcpServers":{}}'`, '--setting-sources', 'user', '--permission-mode', 'plan'],
  },
  pi: {
    pr: ['--no-approve'],
    fork: ['--no-approve', '--no-extensions', '--no-skills', '--tools', 'read,grep,find,ls'],
  },
};

/** The two marks git-worktree-add-pr writes (agent/git-worktree-pr.js): a same-repository pull request's, a fork's. */
type CheckoutKind = 'pr' | 'fork';

/**
 * What a launch in a pull request's checkout tells the person at the pane:
 * what it left out, and how to start it with everything. pi's names its
 * launcher on a backend (the one it stores), since a bare `pi` runs the
 * stored launch only in a zsh pane with the pane-shell hook
 * (deploy/termag-pane-shell).
 */
export function confinedNotice(provider: string, kind: CheckoutKind, piLauncher = 'pi'): string {
  if (provider === 'claude') {
    return kind === 'pr'
      ? "termag: this checkout came from a pull request, so Claude starts without the .claude settings and .mcp.json servers in it, which are its author's. Quit and run claude to load them."
      : 'termag: this checkout came from a fork, so Claude starts in plan mode, with no MCP servers and without the .claude settings in it. Shift+Tab leaves plan mode; quit and run claude to start it with everything.';
  }
  return kind === 'pr'
    ? `termag: this checkout came from a pull request, so pi starts without the .pi files in it, which are its author's. Quit and run ${piLauncher} to load them.`
    : `termag: this checkout came from a fork, so pi starts read-only, without the .pi files in it, extensions or skills. Quit and run ${piLauncher} to start it with everything.`;
}

/** Whether a pane of this provider has a confined launch (CONFINED_ARGS). */
export function confinesCheckout(provider: string | undefined): boolean {
  return !!provider && provider in CONFINED_ARGS;
}

/**
 * The checkout's own word on where it came from, read in the pane when the
 * line runs: `branch.<current branch>.termagCheckout`, which
 * git-worktree-add-pr sets to `pr` or `fork` (agent/git-worktree-pr.js) and
 * the chat runner reads too. `git branch --show-current` names the branch
 * as its config does, where `symbolic-ref --short` says `heads/<name>` once a
 * tag or another ref shares the name. Empty when it is unset, `own`, HEAD is
 * detached, or the directory is not a repository, all quietly.
 */
const CHECKOUT_PROBE = '"$(git config --local --get "branch.$(git branch --show-current 2>/dev/null).termagCheckout" 2>/dev/null)"';

/**
 * A kind's call to termag_launch with its arguments and its notice, in
 * TERMAG_PANE_NOTICE assigned in front of the call (bash and zsh, the panes'
 * shells, keep it for the call only). termag_launch prints it first, for
 * every kind; Claude Code's screen hides that line until it quits, so for
 * Claude `termag-credentials telemetry-launch` or `launch-settings` (inside
 * the launch's `--settings`) also turns it into a SessionStart hook whose
 * message Claude Code shows under its banner. The printed line stays for a
 * launch no box script reads it from (an agent without telemetry-replay-v1,
 * a box whose script predates the hook): there it shows once Claude quits,
 * beside the `claude` it says to run. The text is in the line once, not
 * twice, because a box's restore sends a resume and its fresh fallback in one
 * tmux command and a Fireworks model menu already takes most of tmux's
 * command size (Devin on #2768). No subshell: the call runs in the pane's
 * shell so a Fireworks launch's `claude()` stays there for that `claude`.
 */
function noticedCall(notice: string, args: string[]): string {
  return `TERMAG_PANE_NOTICE=${shellQuote(notice)} termag_launch ${args.join(' ')}`;
}

/**
 * termag_launch's first command: the notice its call carries, if any, on a line of its own. `${…-}` because the
 * bare call (an unmarked checkout) has none, and an owner's shell with `set -u` would abort on reading it (Devin on #2768).
 */
const PRINT_NOTICE = `[ -z "\${TERMAG_PANE_NOTICE-}" ] || printf '%s\\n' "$TERMAG_PANE_NOTICE"`;

/**
 * The launch once, as `termag_launch` with `"$@"` where a kind's arguments go
 * (right after the harness's word), then a `case` that calls it: with each
 * kind's arguments and its notice (noticedCall), and bare otherwise. Once,
 * because a launch can carry the Fireworks model menu
 * (`--models`, up to ~12 KB) and a line past tmux's command size fails before
 * the agent starts. The decision is the box's, at launch, so a pane started
 * before the branch was marked or in a tree the orchestrator never saw being
 * made still gets it. Definition and `case` are one `{ …; }` group, so the
 * line is one command to resumeOrFresh and a preLaunch's `&&` (a failed clone
 * or a stop runs none of it) and exits with the agent's status; the function
 * stays in the pane's shell, as Fireworks' `claude()` does.
 */
function checkoutGuarded(launch: string, arms: Record<CheckoutKind, string>): string {
  return `{ termag_launch() { ${PRINT_NOTICE}; ${launch}; }; case ${CHECKOUT_PROBE} in `
    + `pr) ${arms.pr};; fork) ${arms.fork};; *) termag_launch;; esac; }`;
}

/**
 * The provider's launch (or resume) command: Claude Code's with the telemetry
 * settings (the replay it came from, the project and the workstream) on a box
 * that can print them; Cursor's, Devin's and pi's through
 * termag-agent-otel on a box that has it, with the replay id when there is
 * one, and a spawned agent's spawn (spawnEnvPrefix). Anything else, bare.
 * A non-default backend first swaps in its launcher (onBackend), and a
 * chosen model goes in as `--model` right after the harness's word. Every
 * agent command starts with PANE_KIND_ENV, then the pane's Project files and
 * My files when it has them (filesEnvPrefix); an empty one stays empty. With
 * confineCheckout, a provider that has a confined launch gets one for each
 * kind of pull request checkout behind checkoutGuarded, its args right after
 * the harness's word too.
 */
export function launchCommandFor(launchCommand: string, opts: LaunchOptions): string {
  const normal = paneLaunch(launchCommand, opts);
  const { provider, confineCheckout } = opts;
  if (!confineCheckout || !provider || !confinesCheckout(provider)) return normal.text;
  const [first, ...rest] = launchCommand.split(' ');
  if (first !== PROVIDERS[provider].launchCommand.split(' ')[0]) return normal.text;
  const launch = paneLaunch([first, '"$@"', ...rest].join(' '), opts).text;
  // A refusal types no agent: nothing to pass arguments to.
  if (launch === normal.text) return normal.text;
  // On a backend, pi's stored launch (`[<resource> termag-agent-otel pi -- ]termag-pi-<backend> --model …`) is the
  // command to name, --model and all (termag-pi-fireworks refuses to start without one), but not the base64 model menu.
  const piLauncher = normal.store?.name === 'TERMAG_PANE_PI' ? normal.store.value.split(' -- ').pop()!.replace(/ --models \S+/, '') : undefined;
  return checkoutGuarded(launch, {
    pr: noticedCall(confinedNotice(provider, 'pr', piLauncher), CONFINED_ARGS[provider].pr),
    fork: noticedCall(confinedNotice(provider, 'fork', piLauncher), CONFINED_ARGS[provider].fork),
  });
}

/** One launch: the agent's command with its files and trace parent, inside the store of its pane launch. */
function paneLaunch(launchCommand: string, opts: LaunchOptions): { text: string; store?: PaneLaunch } {
  const { line, store } = agentLaunchCommand(launchCommand, opts);
  const files = withFilesEnv(line, opts.files);
  return { text: withPaneLaunch(files && opts.traceparent ? `TERMAG_TRACEPARENT=${opts.traceparent} ${files}` : files, store), store };
}

function agentLaunchCommand(launchCommand: string, { replaySessionId, capabilities, provider, project, workstream, backend, model, fastModel, context, models, toolSearch, spawn }: LaunchOptions): { line: string; store?: PaneLaunch } {
  const id = replaySessionIdFrom(replaySessionId);
  const env = `${resourceEnvPrefix(project, workstream)}${spawnEnvPrefix(spawn)}`;
  const modelArgs = model && MODEL_ARG.test(model) ? ['--model', model] : [];
  const moved = onBackend(launchCommand, { replaySessionId, capabilities, provider, project, workstream, backend, model, fastModel, context, models, toolSearch, id, env });
  if (moved && 'final' in moved) return { line: moved.final, store: moved.store };
  launchCommand = moved ? moved.command : withModel(launchCommand, modelArgs);
  if (!launchCommand) return { line: launchCommand };
  // termag-agent-otel execs the agent, which keeps the kind.
  if (provider && OTEL_WRAPPED.has(provider) && capabilities.includes(AGENT_TELEMETRY_CAPABILITY)) {
    const store = moved?.store && { ...moved.store, value: `${resourceEnvPrefix(project, workstream)}termag-agent-otel ${provider} -- ${moved.store.value}` };
    return { line: `${PANE_KIND_ENV}${env}termag-agent-otel ${provider}${id ? ` --replay ${id}` : ''} -- ${launchCommand}`, store };
  }
  // Every Claude command, not only a bare `claude`: a resume (`claude
  // --continue`), a spawn's or a handoff's brief (`claude "$(cat …)"`) and a
  // first prompt get the settings right after the harness's word, as --model
  // does. Through the box script even with no replay and no project, since it
  // names the pane's kind over the settings' `external` (the owner's resource,
  // for sessions termag did not launch) and adds the checkout's repository and
  // a spawn's ids.
  const [first, ...rest] = launchCommand.split(' ');
  if (first !== 'claude' || !capabilities.includes(TELEMETRY_REPLAY_CAPABILITY)) return { line: `${PANE_KIND_ENV}${launchCommand}`, store: moved?.store };
  // `-` stands for "no replay": an older box script reads it as a bad id and
  // prints {}, the current one adds the project and workstream alone.
  return { line: [`${PANE_KIND_ENV}claude --settings "$(${PANE_KIND_ENV}${env}${inferenceEnvPrefix(model)}termag-credentials telemetry-launch ${id ?? '-'})"`, ...rest].join(' ') };
}
