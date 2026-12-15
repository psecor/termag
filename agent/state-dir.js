'use strict';
// The folder an agent keeps its turns, chats and asks in: agent.config.json's
// `state_dir`, else ~/.termag. A second agent on the same box (scripts/stage
// mirror) sets its own, so neither takes up the other's turns (docs/stage.md).

const path = require('path');

// Open in full UI types "$HOME/<segments>/chat-resume/<chat>" into a pane, and
// the backend types only a line matching its RESUME_LINE
// (backend/src/services/chatResume.ts), so a state folder is held to the same
// rule: inside the home, 1 to 8 segments of [A-Za-z0-9_.-], no `.` or `..`.
// backend/src/services/chatResume.test.ts checks the two agree.
const SEGMENT = /^[A-Za-z0-9_.-]+$/;
const MAX_SEGMENTS = 8;

/** The absolute state folder for a config's `state_dir` value; throws on a value the agent can't use. */
function resolveStateDir(value, home) {
  if (value == null || value === '') return path.join(home, '.termag');
  if (typeof value !== 'string') throw new Error('state_dir must be a string');
  const expanded = value === '~' ? home : value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
  if (!path.isAbsolute(expanded)) throw new Error(`state_dir must be absolute or start with ~/: ${value}`);
  const dir = path.resolve(expanded);
  const rel = path.relative(path.resolve(home), dir);
  if (rel === '') throw new Error('state_dir may not be the home folder itself');
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`state_dir must be inside the home folder: ${value}`);
  const segments = rel.split(path.sep);
  if (segments.length > MAX_SEGMENTS) throw new Error(`state_dir may be at most ${MAX_SEGMENTS} folders below the home: ${value}`);
  if (!segments.every(s => SEGMENT.test(s) && s !== '.' && s !== '..')) {
    throw new Error(`state_dir folders may hold only letters, digits, _, . and -: ${value}`);
  }
  return dir;
}

module.exports = { resolveStateDir };
