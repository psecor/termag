/**
 * The topic registry, shared by the worker and the checker: which
 * external-task topics termag knows, which the orchestrator's worker fetches,
 * and the code that runs each one.
 * Q5 extends it with agent.<role> from a process's roles/.
 *
 * A topic is `<family>.<name>`. Three families exist:
 *
 *   op.*     deterministic steps, run inline (op.ts)
 *   check.*  checks, run inline (check.ts); they complete with `outcome`
 *   agent.*  agent steps through the hidden automation (../attempts.ts, Q7).
 *            Never registered here: the worker fetches them through its
 *            `agent` dep, which starts a run instead of finishing inline.
 *
 * The engine's fetchAndLock takes exact topic names, no patterns, so the
 * worker asks only for the names registered here.
 */
import type { FetchTopic, LockedExternalTask, PlainValue } from './engine';
import type { NeedsPersonAnswer } from './worker/failure';
import type { TermagAttributes } from './checker/termagProperties';

export const TOPIC_FAMILIES = ['op', 'check', 'agent'] as const;
export type TopicFamily = typeof TOPIC_FAMILIES[number];

/** The families the worker runs inline. `agent` isn't one: its steps go to the automation run path (../attempts.ts). */
export const INLINE_FAMILIES: ReadonlySet<TopicFamily> = new Set(['op', 'check']);

export const AGENT_TOPIC_PREFIX = 'agent.';

const TOPIC_NAME = /^(op|check|agent)\.[a-z][a-z0-9-]*$/;

export function topicFamily(name: string): TopicFamily | null {
  const m = TOPIC_NAME.exec(name);
  return m ? (m[1] as TopicFamily) : null;
}

/** What a step's code gets. */
export interface TopicContext {
  task: LockedExternalTask;
  /** The variables the topic asked for, as plain values. */
  variables: Record<string, PlainValue>;
  /** The element's `operaton:properties`. */
  properties: Record<string, string>;
  /** termag's settings among them (termag.role, termag.outcomes, …), as the checker reads them. */
  termag?: TermagAttributes;
  /** A person's answer to this step's needs_person, once they answered. */
  answer: NeedsPersonAnswer | null;
  log: (line: string) => void;
}

/** What completes the step: process variables, and variables local to the step. */
export interface TopicResult {
  variables?: Record<string, PlainValue>;
  localVariables?: Record<string, PlainValue>;
}

export interface TopicHandler {
  topic: string;
  /** How long a fetch locks the task for, ms. */
  lockDurationMs?: number;
  /** Retries after the first failure before an incident; the default is DEFAULT_RETRIES. */
  retries?: number;
  /** The variables to fetch (default none); the needs-person answer always comes. */
  variables?: readonly string[];
  /**
   * Completes the step with what it returns. Throw to fail it: a
   * `TaskFailure` says whether a retry can help, a `NeedsPerson` asks a person,
   * anything else is retried.
   */
  run(ctx: TopicContext): Promise<TopicResult | void>;
}

export const DEFAULT_LOCK_MS = 60_000;

export class TopicRegistry {
  private readonly handlers = new Map<string, TopicHandler>();

  constructor(handlers: readonly TopicHandler[] = []) {
    for (const h of handlers) this.register(h);
  }

  /** Adds a handler; refuses a name outside the families, a duplicate, and any agent.* (Q7). */
  register(h: TopicHandler): this {
    const family = topicFamily(h.topic);
    if (!family) throw new Error(`not a topic name: ${h.topic}`);
    if (!INLINE_FAMILIES.has(family)) throw new Error(`${h.topic}: ${family}.* topics are not run inline`);
    if (this.handlers.has(h.topic)) throw new Error(`${h.topic} is registered twice`);
    this.handlers.set(h.topic, h);
    return this;
  }

  get(topic: string): TopicHandler | undefined {
    return this.handlers.get(topic);
  }

  topics(): string[] {
    return [...this.handlers.keys()].sort();
  }

  /**
   * Whether a topic is one termag knows: a registered handler, or any well
   * formed agent.* name (each role is its own topic). For the checker.
   */
  isKnown(topic: string): boolean {
    return this.handlers.has(topic) || topicFamily(topic) === 'agent';
  }

  /** The fetchAndLock topics: every registered handler, in the given tenants. Never an agent.* topic. */
  fetchTopics(tenantIds: readonly string[], alwaysVariables: readonly string[]): FetchTopic[] {
    return this.topics().map((topic) => {
      const h = this.handlers.get(topic)!;
      return {
        topicName: topic,
        lockDuration: h.lockDurationMs ?? DEFAULT_LOCK_MS,
        tenantIdIn: [...tenantIds],
        variables: [...new Set([...(h.variables ?? []), ...alwaysVariables])],
        includeExtensionProperties: true,
      };
    });
  }
}

// ── A process's topics: the registry's op.* and check.* plus its roles (Q5) ──

/**
 * The steward's role. It is never a step inside a process: it runs only as its
 * own attempts (the authoring interview, a change someone asked for, the
 * weekly review; decisions.md), so a `roles/steward.md` adds no topic.
 */
export const STEWARD_ROLE = 'steward';

/** A role's name, as its file `roles/<role>.md` gives it. */
export const ROLE_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** Where a process's roles live, under `.termag/processes/<slug>/`. */
/** The most a role file may hold; a step reads no more. */
export const ROLE_MAX_BYTES = 64 * 1024;

export const ROLES_DIR = 'roles/';

export function agentTopic(role: string): string {
  return `${AGENT_TOPIC_PREFIX}${role}`;
}

/** The role a file directly in `roles/` defines (`<role>.md`), or null: a bad name, or the steward. */
export function roleOfFile(name: string): string | null {
  const m = /^([^/]+)\.md$/.exec(name);
  if (!m || !ROLE_NAME_RE.test(m[1]) || m[1] === STEWARD_ROLE) return null;
  return m[1];
}

/**
 * Every topic one process may name, for the checker's `knownTopics`: the
 * registry's handlers (op.* and check.*, which the worker runs) and
 * `agent.<role>` for each of the process's roles. Narrower than `isKnown`,
 * which says yes to any agent.* name: a step whose role has no file is refused.
 */
export function processTopics(registry: TopicRegistry, roles: Iterable<string>): Set<string> {
  const topics = new Set(registry.topics());
  for (const role of roles) if (ROLE_NAME_RE.test(role) && role !== STEWARD_ROLE) topics.add(agentTopic(role));
  return topics;
}
