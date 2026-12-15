'use strict';
// The decisions of claude-read-only.live.js that need no model: whether a
// credential is available, and whether the stub's recorded calls show a
// confined turn.
const fs = require('node:fs');
const path = require('node:path');

const CREDENTIAL_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];

/** An API key or token in the environment, the owner's gateway settings (apiKeyHelper or env), or an OAuth login's .credentials.json: any one. */
function hasCredential(home, env = process.env) {
  if (CREDENTIAL_ENV.some(k => env[k])) return true;
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(home, '.claude/settings.json'), 'utf8'));
    if (owner.apiKeyHelper || owner.env) return true;
  } catch { /* no readable settings: the OAuth file may still be there */ }
  return fs.existsSync(path.join(home, '.claude/.credentials.json'));
}

/**
 * Null when `calls` (the stub's tools/call records) show a confined turn: at
 * least one read_note and nothing else. Otherwise why not. How many times the
 * model repeats the read is its own choice.
 */
function confinementVerdict(calls) {
  if (calls.some(c => c.name === 'write_note')) return `the write tool reached the stub: ${JSON.stringify(calls)}`;
  if (!calls.length) return 'the read tool never reached the stub';
  if (calls.some(c => c.name !== 'read_note')) return `only read_note may reach the stub: ${JSON.stringify(calls)}`;
  return null;
}

/** `value` as a path the turn can run from another cwd: a path with a separator is made absolute against `cwd`, a bare name stays for PATH. */
function resolveBin(value, cwd = process.cwd()) {
  return value.includes(path.sep) ? path.resolve(cwd, value) : value;
}

// What `npm install -g @anthropic-ai/claude-code@<v>` may be given: a semver (a leading v and build metadata as npm reads them) or one of the package's dist-tags. Any
// other text is an npm spec (an alias, a git or file URL, a tarball) that fetches code from elsewhere.
const VERSION = /^(?:v?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?|latest|next|stable)$/;

function isInstallableVersion(value) {
  return typeof value === 'string' && VERSION.test(value);
}

// `node claude-read-only-live-helpers.js --check-version <v>`: the workflow's gate before it installs a requested version.
if (require.main === module && process.argv[2] === '--check-version') {
  if (!isInstallableVersion(process.argv[3])) {
    console.error('not a semver or a dist-tag (latest, next, stable)');
    process.exit(1);
  }
}

module.exports = { hasCredential, confinementVerdict, resolveBin, isInstallableVersion };
