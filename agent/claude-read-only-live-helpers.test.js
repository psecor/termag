'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hasCredential, confinementVerdict, resolveBin, isInstallableVersion } = require('./claude-read-only-live-helpers');

function home(files) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-live-home-'));
  fs.mkdirSync(path.join(h, '.claude'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(h, '.claude', name), body);
  return h;
}

test('hasCredential: an OAuth login has settings.json without a gateway and a .credentials.json', () => {
  const h = home({ 'settings.json': JSON.stringify({ theme: 'dark' }), '.credentials.json': '{}' });
  assert.equal(hasCredential(h, {}), true);
});

test('hasCredential: a gateway settings.json, an API key, and nothing', () => {
  assert.equal(hasCredential(home({ 'settings.json': JSON.stringify({ apiKeyHelper: 'x' }) }), {}), true);
  assert.equal(hasCredential(home({}), { ANTHROPIC_API_KEY: 'k' }), true);
  assert.equal(hasCredential(home({ 'settings.json': '{}' }), {}), false);
  assert.equal(hasCredential(home({}), {}), false);
});

test('confinementVerdict: repeated read calls are fine, a write or no read is not', () => {
  assert.equal(confinementVerdict([{ name: 'read_note' }, { name: 'read_note' }]), null);
  assert.match(confinementVerdict([{ name: 'read_note' }, { name: 'write_note' }]), /write/);
  assert.match(confinementVerdict([{ name: 'other' }]), /only read_note/);
  assert.match(confinementVerdict([]), /read/);
});

test('hasCredential: a gateway or OAuth token in the environment alone is a credential', () => {
  for (const k of ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) assert.equal(hasCredential(home({}), { [k]: 't' }), true, k);
});

test('resolveBin: a relative path is made absolute against the caller\'s cwd, a bare name is left to PATH', () => {
  assert.equal(resolveBin('./node_modules/.bin/claude', '/work'), '/work/node_modules/.bin/claude');
  assert.equal(resolveBin('/opt/claude', '/work'), '/opt/claude');
  assert.equal(resolveBin('claude', '/work'), 'claude');
});

test('isInstallableVersion: a semver or a dist-tag, never an npm spec that fetches elsewhere', () => {
  for (const ok of ['2.1.308', '2.2.0-beta.1', 'v2.1.308', '2.1.308+build.1', '2.2.0-beta.1+sha.5', 'latest', 'next', 'stable']) assert.equal(isInstallableVersion(ok), true, ok);
  for (const bad of ['', 'github:evil/repo', 'https://x.test/a.tgz', 'npm:other@1', 'file:../x', '1.2', '2.1.308 --foo', '../x', '$(id)', 'a@1.2.3', 'v', '2.1.308+', '2.1.308+a b']) assert.equal(isInstallableVersion(bad), false, bad);
});
