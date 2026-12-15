/**
 * `termag launch` (routes/cliLaunch.ts): an agent starts a real new session
 * of the caller's own, as the person's New session would, and gets its address back at once.
 *
 * What the session is: a new checkout of the caller's project (its UserProject's repositories, or
 * the calling checkout's), on the box Runs on: Auto picks (routes/boxPlacement.ts boxPlacementFor),
 * with the caller's chat model where it has one, titled as a person's rename is (sessionTitleSource
 * 'person'), whose first message is the prompt, held on the orchestrator until the chat is up
 * (routes/chat.ts holdUntilReady). The create answers before any wake or clone has finished, so
 * nothing here waits on a box. It always starts read-only, whatever the caller's trust (launchTrust), and on
 * a model a read-only chat runs (launchAgent: never Codex), so its first prompt runs.
 *
 * What it is not: the caller's agent. No AgentSpawn row and no AgentThread is written, so
 * GET /api/spawns/parents never lists it, the sidebar never folds it under the caller
 * (frontend/src/chat/agentsOutOfSidebar.ts), and nothing reports back: a spawn row would also bring
 * the spawn's nudges, report-back, park/retire lifecycle, depth and count limits, none of which a
 * session the person now owns should have.
 *
 * The orchestration takes its reads and writes as LaunchDeps (routes/cliLaunchPrisma.ts), so it is
 * tested without a database (sessionLaunch.test.ts).
 */
import { parseAskSender, type AskSender } from './agentMessages';
import { CHAT_PROVIDER_ID, chatEngineOf, isLaunchableChatProvider } from '../providers/registry';
import { MAX_CHAT_TEXT, sessionTitleOf } from './chatRunner';
import { repoKey } from './projectTemplates';
import { suggestRepoName } from './projectRepos';
import { newMessageId, SEND_BODY_LIMIT, wsAddress } from './sessionMessages';
import type { RouteResult } from '../routes/routeResult';
import type { SendCredential } from '../routes/cliSend';

export interface LaunchRequest {
  /** The session's title, already as a rename stores it (sessionTitleOf). */
  title: string;
  /** The first message. */
  text: string;
  /** The session the CLI runs in, as `termag send` carries it; checked before it is used. */
  sender: AskSender | null;
}

/**
 * POST /launch's body limit, parsed ahead of the global 100 KB one (index.ts): a prompt of MAX_CHAT_TEXT
 * UTF-16 units can take UTF-8 and JSON escaping past 100 KB (up to 6 bytes a unit), as `termag send`'s can.
 */
export const LAUNCH_BODY_LIMIT = SEND_BODY_LIMIT;

/** POST /launch's body, or why it is not one. Pure. */
export function parseLaunchBody(raw: unknown): LaunchRequest | { error: string } {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (typeof b.title !== 'string' || !b.title.trim()) return { error: '--title is required' };
  const title = sessionTitleOf({ type: 'session-title', title: b.title });
  if (!title) return { error: '--title has no characters a title can show' };
  if (typeof b.text !== 'string' || !b.text.trim()) return { error: 'the prompt must be a non-empty string' };
  if (b.text.length > MAX_CHAT_TEXT) return { error: `the prompt is over ${MAX_CHAT_TEXT} characters` };
  return { title, text: b.text, sender: parseAskSender(b.sender) };
}

/** A repository the new checkout clones; `name` is a workspace checkout's directory for it (ProjectRepo.name). */
export interface LaunchRepo { url: string; defaultBranch: string | null; name?: string | null }

/** The calling session, as the launch reads it (routes/cliLaunchPrisma.ts callerFor). */
export interface LaunchCaller {
  projectId: string;
  workstream: string;
  /** The box the caller runs on; null for a project on the orchestrator's own host. */
  instanceId: string | null;
  /** Made from an environment: the launch refuses it. */
  environmentId: string | null;
  layout: string;
  repoUrl: string | null;
  repoDefaultBranch: string | null;
  /** The checkout's repositories, in order (a workspace's). */
  repos: LaunchRepo[];
  /** The project the checkout is one of, if any. */
  userProject: { id: string; name: string; archived: boolean; repos: LaunchRepo[] } | null;
  /** The calling session's agent row, when it has one. */
  agent: { provider: string | null; backend: string | null; model: string | null; effort: string | null } | null;
}

/** The calling checkout's own repositories: a workspace's rows (even one left), else its repoUrl. Pure. */
export function callerRepos(caller: LaunchCaller): LaunchRepo[] {
  if (caller.layout === 'workspace' && caller.repos.length > 0) return caller.repos;
  return caller.repoUrl ? [{ url: caller.repoUrl, defaultBranch: caller.repoDefaultBranch }] : [];
}

/** What the new checkout holds: the create's repository fields, and the URLs placement reads. Pure. */
export function launchSource(caller: LaunchCaller): {
  fields: { repoUrl?: string; defaultBranch?: string | null; repos?: Array<{ url: string; defaultBranch?: string; name?: string }>; userProjectId?: string };
  urls: string[];
  userProjectId: string | null;
} {
  const up = caller.userProject && !caller.userProject.archived ? caller.userProject : null;
  const own = callerRepos(caller);
  const repos = up ? up.repos : own;
  // A workspace checkout's own directory names are kept, also for its project's same repositories (a project row has
  // none): two repositories with one basename need them, or the create derives the same directory twice. A repository
  // the project gained since gets its default directory, suffixed where a kept one already has it (case-insensitive),
  // which the create would refuse (projectRepos.ts planWorkspaceRepos).
  const dirOf = (url: string): string | null => {
    const key = repoKey(url);
    return own.find(r => r.name && (r.url === url || (key !== null && repoKey(r.url) === key)))?.name ?? null;
  };
  const kept = repos.map(r => dirOf(r.url));
  const used = new Set(kept.filter((n): n is string => !!n).map(n => n.toLowerCase()));
  const dirs = kept.map((name, i) => {
    if (name) return name;
    const base = suggestRepoName(repos[i].url);
    let dir = base;
    // At most 100 characters, as a directory name is (projectRepos.ts repoNameError).
    for (let n = 2; used.has(dir.toLowerCase()); n++) dir = `${base.slice(0, 99 - String(n).length)}-${n}`;
    used.add(dir.toLowerCase());
    // The create's own default, unless a kept directory took it.
    return dir === base ? null : dir;
  });
  const repoFields = repos.length === 0 ? {}
    : repos.length === 1 ? { repoUrl: repos[0].url, defaultBranch: repos[0].defaultBranch }
    : {
      repos: repos.map((r, i) => {
        const name = dirs[i];
        return { url: r.url, ...(r.defaultBranch ? { defaultBranch: r.defaultBranch } : {}), ...(name ? { name } : {}) };
      }),
    };
  return {
    fields: { ...repoFields, ...(up ? { userProjectId: up.id } : {}) },
    urls: repos.map(r => r.url),
    userProjectId: up?.id ?? null,
  };
}

/**
 * The new session's agent: the caller's chat model where it is one a session can start on, else the default. Claude
 * only, because every other engine needs something a launch can't give it. Codex: a launched session starts read-only
 * (launchTrust), and termag runs a Codex turn only with Full access (agent/chat-runner.js codexReadRefusal), so on
 * Codex its first prompt and every one after would be refused. Self-hosted: the launch's first send comes from the
 * CLI, not the signed-in chat, so its very first turn is refused selfhost-browser-required (routes/chat.ts
 * holdUntilReady). The create doesn't catch either (it refuses read-only Codex only on the Gateway, codex-refused),
 * so it is caught here, and Claude, whose read-only turn runs, is the model instead. Pure.
 */
export function launchAgent(caller: LaunchCaller): {
  initialAgent: { enabled: true; provider: string; backend?: string | null; model?: string | null; effort?: string | null };
  fromCaller: boolean;
} {
  const a = caller.agent;
  if (a?.provider && isLaunchableChatProvider(a.provider) && chatEngineOf(a.provider) === 'claude') {
    return {
      initialAgent: {
        enabled: true, provider: a.provider,
        ...(a.backend ? { backend: a.backend } : {}),
        ...(a.model ? { model: a.model } : {}),
        ...(a.effort ? { effort: a.effort } : {}),
      },
      fromCaller: true,
    };
  }
  return { initialAgent: { enabled: true, provider: CHAT_PROVIDER_ID }, fromCaller: false };
}

/**
 * The new checkout's trust: none, ever. A launched session starts read-only (chatTrusted false), whatever the calling
 * session's trust. The route can't tell which turn called it: the box token names a box, not a session, and the
 * sender (cliSendPrisma.ts checkedSender) is what the caller's environment says, which a turn capped below Full access
 * (an automation run, an unattended session-follow turn, an ask) can set to a trusted session of the owner's on the
 * same box. Handing that session's tick on would let such a turn start a fresh clone, whose hooks, .mcp.json and
 * settings load, at bypassPermissions. The person gives the session Full access from its chat, with the same Trust
 * control any unticked checkout has (routes/chat.ts chatTrustFor). Pure.
 */
export function launchTrust(source: { fields: { repoUrl?: string } }): { trusted: false; why: string } {
  // The composer's control reads "Trust this repository" on a one-repository checkout, else "Trust this project"
  // (frontend/src/pages/chat/useSdkChat.ts trustNoun).
  const noun = source.fields.repoUrl ? 'repository' : 'project';
  return {
    trusted: false,
    why: `a launched session never gets this session's trust; to give it Full access, open it in termag and choose Trust this ${noun} above its composer`,
  };
}

/** Checkout names a person can't take (frontend/src/chat/projectPick.ts RESERVED_CHECKOUT_NAMES). */
const RESERVED_NAMES = ['metaterm'];
const NO_REPO_NAME = 'scratch';
const MAX_BASE = 40;

function slug(s: string): string {
  return s.replace(/\.git$/i, '').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, MAX_BASE).replace(/[-_]+$/, '');
}

/** What the new checkout is called before a suffix: its first repository's name, as New session names one. Pure. */
export function checkoutBase(caller: LaunchCaller, urls: string[]): string {
  const first = urls[0];
  if (first) {
    const tail = first.replace(/[/:]+$/, '').split(/[/:]/).pop() ?? '';
    const name = slug(tail);
    if (name) return name;
  }
  const up = caller.userProject && !caller.userProject.archived ? slug(caller.userProject.name.toLowerCase()) : '';
  return up || NO_REPO_NAME;
}

/** `base`, or `base-N` with the first N no name in `taken` holds (case-insensitive). Pure. */
export function nextName(base: string, taken: Iterable<string>): string {
  const used = new Set([...taken, ...RESERVED_NAMES].map(n => n.toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  let n = 2;
  while (used.has(`${base}-${n}`.toLowerCase())) n++;
  return `${base}-${n}`;
}

/** Where Runs on: Auto put it, or why the caller's own box was used. */
export interface LaunchPlacement {
  instanceId: string | null;
  how: 'auto' | 'caller';
  reason: string[];
  /** Auto wanted a new box, which a launch doesn't make: the caller's box was used. */
  autoWanted?: 'new-box';
}

/** The box from a placement answer (boxPlacementFor), the caller's own where Auto picks none it can use. Pure. */
export function launchBox(answer: RouteResult | null, callerBox: string | null): LaunchPlacement {
  const body = (answer?.body ?? null) as { code?: unknown; recommended?: { kind?: unknown; instanceId?: unknown; reason?: unknown } } | null;
  const rec = answer?.status === 200 ? body?.recommended : undefined;
  const reason = Array.isArray(rec?.reason) ? rec!.reason.filter((r): r is string => typeof r === 'string') : [];
  if (rec?.kind === 'box' && typeof rec.instanceId === 'string') return { instanceId: rec.instanceId, how: 'auto', reason };
  if (rec?.kind === 'new') {
    return { instanceId: callerBox, how: 'caller', reason: [...reason, 'termag launch never makes a box, so it runs on your own box'], autoWanted: 'new-box' };
  }
  const off = answer?.status === 404 && body?.code === 'box_placement_disabled';
  return { instanceId: callerBox, how: 'caller', reason: [off ? 'Runs on: Auto is off for you' : 'Runs on: Auto had no answer'] };
}

export interface LaunchDeps {
  /** The calling session when it is the caller's own live one (cliSendPrisma.ts checkedSender), else null. */
  caller(user: Express.User, credential: SendCredential, sender: AskSender | null): Promise<LaunchCaller | null>;
  /** Runs on: Auto's answer for these repositories (routes/boxPlacement.ts boxPlacementFor). */
  placement(user: Express.User, urls: string[], userProjectId: string | null): Promise<RouteResult>;
  /** Every project name of the person's on the box, archived ones too (the create's unique name). */
  takenNames(userId: string, instanceId: string | null): Promise<string[]>;
  boxName(instanceId: string): Promise<string | null>;
  /** routes/projects.ts createProjectFor. */
  createProject(user: Express.User, input: Record<string, unknown>): Promise<RouteResult>;
  /** A person's rename (services/chatRunner.ts renameSessionFor), with its title event and workspace push. */
  rename(user: Express.User, projectId: string, workstreamId: string, workstream: string, title: string): Promise<string | null>;
  /** The owner's own chat send (routes/chat.ts chatSendFor). */
  send(user: Express.User, projectId: string, body: Record<string, unknown>): Promise<RouteResult>;
}

const fail = (status: number, error: string, code: string): RouteResult => ({ status, body: { error, code } });
const codeOf = (r: RouteResult): string | null => {
  const c = (r.body as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : null;
};
const NAME_TAKEN = new Set(['checkout_name_taken', 'archived-name-taken']);
/**
 * The create's refusals of the caller's model itself, which the default model may pass: a 400 (a model, backend or
 * effort not offered), Codex off for them (403 codex-off, also an older Gateway pick turned Codex), Vercel's Gateway off
 * for them (403 backend-off), and Codex on the Gateway without Full access (409 codex-refused). No other 403 or 409.
 */
const MODEL_REFUSALS = new Set(['codex-off', 'backend-off', 'codex-refused']);
const refusesModel = (r: RouteResult): boolean => r.status === 400 || ((r.status === 403 || r.status === 409) && MODEL_REFUSALS.has(codeOf(r) ?? ''));

/** The first message's outcome: held until the chat is up, sent, or the chat's refusal (the session stays). Pure. */
export function firstMessageOutcome(r: RouteResult): { outcome: 'held' | 'sent' } | { outcome: 'refused'; error: string; code: string | null } {
  const body = (r.body ?? {}) as { held?: unknown; error?: unknown };
  if (r.status < 300) return { outcome: body.held === true ? 'held' : 'sent' };
  return { outcome: 'refused', error: typeof body.error === 'string' ? body.error : `the chat answered ${r.status}`, code: codeOf(r) };
}

export async function launchSession(deps: LaunchDeps, user: Express.User, credential: SendCredential, req: LaunchRequest): Promise<RouteResult> {
  const caller = await deps.caller(user, credential, req.sender);
  if (!caller) {
    return fail(409, "termag launch starts a session from yours, but this isn't a session termag can check: run it from a chat turn or an agent pane on your box", 'no_session');
  }
  if (caller.environmentId) {
    return fail(409, 'This session was made from an environment; termag launch starts sessions of a repository or a project only', 'environment_session');
  }

  const source = launchSource(caller);
  const placement = launchBox(await deps.placement(user, source.urls, source.userProjectId).catch(() => null), caller.instanceId);
  const trust = launchTrust(source);
  const agent = launchAgent(caller);
  const base = checkoutBase(caller, source.urls);
  const taken = await deps.takenNames(user.id, placement.instanceId);
  let name = nextName(base, taken);

  const inputFor = (n: string, initialAgent: Record<string, unknown>) => ({
    name: n,
    instanceId: placement.instanceId,
    initialAgent,
    ...source.fields,
    // Never the caller's trust (launchTrust), nor the orchestrator: both are the person's own pick.
    chatTrusted: false,
  });
  let model = agent;
  let created = await deps.createProject(user, inputFor(name, model.initialAgent));
  if (created.status === 409 && NAME_TAKEN.has(codeOf(created) ?? '')) {
    // Made meanwhile, or held by an archived one a create never brings back: the next suffix, once.
    name = nextName(base, [...taken, name]);
    created = await deps.createProject(user, inputFor(name, model.initialAgent));
  }
  if (model.fromCaller && refusesModel(created)) {
    // The caller's model is one this create won't start on (a flag, a backend gone): the default instead.
    model = { initialAgent: { enabled: true, provider: CHAT_PROVIDER_ID }, fromCaller: false };
    created = await deps.createProject(user, inputFor(name, model.initialAgent));
  }
  if (created.status >= 300) return created;

  const project = created.body as { id: string; name: string; instanceId?: string | null; workstreams?: Array<{ id: string; name: string }> };
  const main = project.workstreams?.find(w => w.name === 'main');
  if (!main) return fail(500, `${project.name} was made, but without its session`, 'no_main');

  const title = (await deps.rename(user, project.id, main.id, main.name, req.title)) ?? req.title;
  const sent = await deps.send(user, project.id, { workstream: main.name, text: req.text, holdUntilReady: true, sendId: newMessageId() });
  const boxId = project.instanceId ?? placement.instanceId;

  return {
    status: 201,
    body: {
      address: wsAddress(main.id),
      workstreamId: main.id,
      projectId: project.id,
      projectName: project.name,
      workstream: main.name,
      title,
      box: boxId ? { id: boxId, name: await deps.boxName(boxId) } : null,
      placement: { how: placement.how, reason: placement.reason, ...(placement.autoWanted ? { autoWanted: placement.autoWanted } : {}) },
      model: { provider: model.initialAgent.provider, model: model.initialAgent.model ?? null, fromCaller: model.fromCaller },
      // Always false, with why and how the person gives it Full access (launchTrust).
      trusted: trust.trusted,
      readOnlyBecause: trust.why,
      firstMessage: firstMessageOutcome(sent),
    },
  };
}
