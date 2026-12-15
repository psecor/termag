'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveStateDir } = require('./state-dir');

test('an unset state_dir is ~/.termag, so nothing moves on a box', () => {
  assert.equal(resolveStateDir(undefined, '/home/u'), '/home/u/.termag');
  assert.equal(resolveStateDir(null, '/home/u'), '/home/u/.termag');
  assert.equal(resolveStateDir('', '/home/u'), '/home/u/.termag');
});

test('a ~/ state_dir and an absolute one inside the home resolve to the same folder', () => {
  assert.equal(resolveStateDir('~/.termag-stage/state', '/home/u'), '/home/u/.termag-stage/state');
  assert.equal(resolveStateDir('/home/u/.termag-stage/state/', '/home/u'), '/home/u/.termag-stage/state');
  assert.equal(resolveStateDir('~/a/b/c/d/e/f/g/h', '/home/u'), '/home/u/a/b/c/d/e/f/g/h');
});

test('a state_dir the agent cannot use refuses to start', () => {
  assert.throws(() => resolveStateDir('state', '/home/u'), /absolute/);
  assert.throws(() => resolveStateDir(42, '/home/u'), /string/);
  assert.throws(() => resolveStateDir('~', '/home/u'), /home folder itself/);
  assert.throws(() => resolveStateDir('/home/u/', '/home/u'), /home folder itself/);
  for (const outside of ['/srv/stage/state', '/home/u2/state', '~/../u2/state']) {
    assert.throws(() => resolveStateDir(outside, '/home/u'), /inside the home/, outside);
  }
  assert.throws(() => resolveStateDir('~/a/b/c/d/e/f/g/h/i', '/home/u'), /at most 8/);
  for (const bad of ['~/my state', '~/x/"y', '~/x/$HOME', '~/x/`id`', '~/x\\y', '~/x\ny', '~/é']) {
    assert.throws(() => resolveStateDir(bad, '/home/u'), /letters, digits/, bad);
  }
});
