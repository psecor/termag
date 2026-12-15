'use strict';

const fs = require('node:fs');
const { linesBackwardAsync, RAW_MAX_BYTES } = require('./transcript-lines');

const STATUSES = new Set(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']);
const MAX_OBJECTIVE = 4000;
// What Codex's own TUI offers `/goal resume` for: a goal it paused (a Stop), stalled or held at a usage limit. Its app
// server would also mark a complete or budget-limited goal active again, so termag refuses those itself.
const RESUMABLE = new Set(['paused', 'blocked', 'usageLimited']);

function goalCommand(text) {
  if (typeof text !== 'string') return null;
  const match = /^\/goal(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const objective = match[1]?.trim();
  if (!objective) return { action: 'get' };
  if (['clear', 'stop', 'off'].includes(objective.toLowerCase())) return { action: 'clear' };
  // Only the bare words: "resume the flaky test fixes" or "pause and think" are objectives.
  if (objective.toLowerCase() === 'resume') return { action: 'resume' };
  if (objective.toLowerCase() === 'pause') return { action: 'pause' };
  return { action: 'set', objective };
}

function goalOf(value) {
  if (!value || typeof value.objective !== 'string' || !value.objective.trim()
      || value.objective.length > MAX_OBJECTIVE || !STATUSES.has(value.status)) return null;
  return {
    objective: value.objective,
    status: value.status,
    ...(typeof value.reason === 'string' && { reason: value.reason.slice(0, MAX_OBJECTIVE) }),
  };
}

/** Why a goal (goalOf's shape, or null) can't be resumed, in the words the chat shows; null when it can. */
function resumeRefusal(goal) {
  if (!goal) return 'No goal is currently set.';
  if (RESUMABLE.has(goal.status)) return null;
  if (goal.status === 'active') return 'The goal is already active.';
  if (goal.status === 'complete') return 'The goal is complete. Set a new one with /goal <objective>.';
  return 'The goal reached its token budget, so it can’t be resumed.';
}

/** Why a goal (goalOf's shape, or null) can't be paused, in the words the chat shows; null when it can. Only a goal
 *  being pursued has anything to pause: a paused one is already paused, and a blocked or usage-limited one is not
 *  being pursued either. */
function pauseRefusal(goal) {
  if (!goal) return 'No goal is currently set.';
  if (goal.status === 'active') return null;
  if (goal.status === 'paused') return 'The goal is already paused.';
  if (goal.status === 'complete') return 'The goal is complete. Set a new one with /goal <objective>.';
  if (goal.status === 'budgetLimited') return 'The goal reached its token budget, so it can’t be paused.';
  return 'The goal is not being pursued, so there is nothing to pause.';
}

// Claude's transcript distinguishes an evaluator verdict from a terminating sentinel written by /goal clear.
function goalFromEntry(entry, engine) {
  if (engine === 'codex') return entry?.type === 'chat-goal' ? goalOf(entry.goal) : undefined;
  if (entry?.isSidechain) return undefined;
  if (entry?.type === 'system' && entry.subtype === 'local_command' && entry.commandRun?.command === 'goal'
      && typeof entry.commandRun.args === 'string' && goalCommand(`/goal ${entry.commandRun.args}`)?.action === 'clear'
      && typeof entry.content === 'string'
      && (entry.content === '<local-command-stdout>No goal set</local-command-stdout>'
        || entry.content.startsWith('<local-command-stdout>Goal cleared: '))) return null;
  if (entry?.type !== 'attachment' || entry.attachment?.type !== 'goal_status') return undefined;
  const { condition, met, failed, sentinel, reason } = entry.attachment;
  if (typeof met !== 'boolean') return undefined;
  if (met && sentinel) return null;
  return goalOf({ objective: condition, status: failed ? 'blocked' : met ? 'complete' : 'active', reason });
}

function createGoalReader() {
  const cache = new Map();
  return async (file, engine) => {
    if (!file || (engine !== 'claude' && engine !== 'codex')) return null;
    let stat;
    try { stat = await fs.promises.stat(file); } catch { return null; }
    const { dev, ino, mtimeMs, size } = stat;
    const before = cache.get(file);
    if (before?.dev === dev && before.ino === ino && before.mtimeMs === mtimeMs && before.size === size) return before.answer;
    const appended = before?.dev === dev && before.ino === ino && before.size < size;
    const answer = (async () => {
      // Leave room to re-read a goal entry that was partly written at the last check.
      const start = Math.max(0, size - RAW_MAX_BYTES, appended ? before.size - 64 * 1024 : 0);
      for await (const line of linesBackwardAsync(file, { start, end: size })) {
        if (engine === 'codex' ? !line.includes('"chat-goal"') : !line.includes('"goal_status"') && !line.includes('"goal"')) continue;
        let goal;
        try { goal = goalFromEntry(JSON.parse(line.toString('utf8')), engine); } catch { continue; }
        if (goal !== undefined) return goal;
      }
      return appended ? before.answer : null;
    })();
    cache.delete(file);
    cache.set(file, { dev, ino, mtimeMs, size, answer });
    if (cache.size > 64) cache.delete(cache.keys().next().value);
    return answer;
  };
}

module.exports = { createGoalReader, goalCommand, goalOf, resumeRefusal, pauseRefusal, MAX_OBJECTIVE };
