/**
 * The deterministic `op.*` steps. Each
 * runs inline on the orchestrator and is configured by its element's
 * `operaton:properties`, never by a script: the checker forbids those.
 *
 *   op.noop      completes.
 *   op.log       logs `message` (a property) with the instance and step, and completes.
 *   op.set-vars  completes with the process variables in `vars`, a JSON object
 *                of plain values. A missing or malformed `vars` is a failure
 *                no retry can fix: an incident at once.
 */
import type { PlainValue } from '../engine';
import { TaskFailure } from './failure';
import type { TopicHandler } from '../topics';

/** The longest `op.log` line, so a definition can't flood the log. */
export const OP_LOG_MAX = 1_000;
/** The most variables one `op.set-vars` sets. */
export const SET_VARS_MAX = 50;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export const opNoop: TopicHandler = {
  topic: 'op.noop',
  async run() { return {}; },
};

export const opLog: TopicHandler = {
  topic: 'op.log',
  async run({ task, properties, log }) {
    const message = (properties.message ?? '').replace(/[\r\n]+/g, ' ').slice(0, OP_LOG_MAX);
    log(`${task.processDefinitionKey} ${task.processInstanceId} ${task.activityId}: ${message}`);
    return {};
  },
};

/** The variables an `op.set-vars` element sets; throws a non-retryable failure when they're malformed. */
export function parseSetVars(raw: string | undefined): Record<string, PlainValue> {
  if (raw === undefined) throw new TaskFailure('op.set-vars needs a `vars` property', false);
  let v: unknown;
  try { v = JSON.parse(raw); } catch { throw new TaskFailure('op.set-vars: `vars` is not JSON', false); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new TaskFailure('op.set-vars: `vars` must be a JSON object', false);
  const names = Object.keys(v);
  if (names.length > SET_VARS_MAX) throw new TaskFailure(`op.set-vars: at most ${SET_VARS_MAX} variables`, false);
  const nonFinite = firstNonFiniteNumber(v);
  if (nonFinite) throw new TaskFailure(`op.set-vars: not a finite number at ${nonFinite}`, false);
  const bad = names.find((n) => !VAR_NAME.test(n) || n.startsWith('termag'));
  if (bad !== undefined) throw new TaskFailure(`op.set-vars: not a variable it may set: ${JSON.stringify(bad).slice(0, 80)}`, false);
  return v as Record<string, PlainValue>;
}

/** The path of the first number that isn't finite (JSON.parse reads 1e309 as Infinity), at any depth, or null. */
function firstNonFiniteNumber(v: unknown, path = ''): string | null {
  if (typeof v === 'number') return Number.isFinite(v) ? null : (path || '/');
  if (!v || typeof v !== 'object') return null;
  for (const [k, child] of Object.entries(v)) {
    const found = firstNonFiniteNumber(child, `${path}/${k}`);
    if (found) return found;
  }
  return null;
}

export const opSetVars: TopicHandler = {
  topic: 'op.set-vars',
  async run({ properties }) { return { variables: parseSetVars(properties.vars) }; },
};

export const OP_TOPICS: readonly TopicHandler[] = [opNoop, opLog, opSetVars];
