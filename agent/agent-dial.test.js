'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { dialArgs, refusedForWantOfQueryToken, redialDelayMs, DRAIN_CLOSE_CODE } = require('./agent-dial');

test('the token goes in the Authorization header, not the URL', () => {
  const { url, options } = dialArgs('wss://termag.example.com/termag/ws/agent', 'tmag_abc');
  assert.equal(url, 'wss://termag.example.com/termag/ws/agent');
  assert.deepEqual(options, { headers: { Authorization: 'Bearer tmag_abc' } });
});

test('a token left in a configured URL is dropped from it', () => {
  const { url } = dialArgs('ws://h:3040/termag/ws/agent?token=tmag_old&x=1', 'tmag_abc');
  assert.equal(url, 'ws://h:3040/termag/ws/agent?x=1');
});

test('the query form, for an orchestrator from before the header', () => {
  const { url, options } = dialArgs('ws://h:3040/termag/ws/agent', 'tmag_a+b/c');
  assert.equal(new URL(dialArgs('ws://h:3040/termag/ws/agent', 'tmag_a+b/c', { tokenInQuery: true }).url).searchParams.get('token'), 'tmag_a+b/c');
  assert.equal(url, 'ws://h:3040/termag/ws/agent');
  assert.ok(options.headers);
  assert.deepEqual(dialArgs('ws://h:3040/termag/ws/agent', 't', { tokenInQuery: true }).options, {});
});

test("only the old orchestrators' exact refusal triggers the query form", () => {
  assert.equal(refusedForWantOfQueryToken(1008, Buffer.from('token param required')), true);
  assert.equal(refusedForWantOfQueryToken(1008, 'authorization required'), false);
  assert.equal(refusedForWantOfQueryToken(1008, 'invalid or revoked token'), false);
  assert.equal(refusedForWantOfQueryToken(1006, 'token param required'), false);
});

test('a drain close redials within about a second, backing off when refused again', () => {
  const noJitter = () => 0;
  assert.equal(redialDelayMs(DRAIN_CLOSE_CODE, 1, 5, noJitter), 250);
  assert.equal(redialDelayMs(DRAIN_CLOSE_CODE, 2, 5, noJitter), 500);
  assert.equal(redialDelayMs(DRAIN_CLOSE_CODE, 9, 5, noJitter), 2000);
  assert.equal(redialDelayMs(DRAIN_CLOSE_CODE, 1, 5, () => 0.999), 749);
  assert.equal(redialDelayMs(DRAIN_CLOSE_CODE, 9, 1, noJitter), 1000, 'never past the normal interval');
});

test('any other close waits the configured interval', () => {
  assert.equal(redialDelayMs(1006, 0, 5), 5000);
  assert.equal(redialDelayMs(1001, 3, 5), 5000);
});

const { refusedForToken, nextTokenRefusals, tokenRefusalDelayMs, closeLine, agentVersionValue, AGENT_VERSION_HEADER, TOKEN_REFUSAL_MAX_MS } = require('./agent-dial');

test('the agent says its version on the upgrade, in both token forms', () => {
  const v = agentVersionValue('1.0.0', 'abcdef0123456789');
  assert.equal(v, '1.0.0+abcdef012345');
  assert.equal(dialArgs('ws://h/termag/ws/agent', 't', { agentVersion: v }).options.headers[AGENT_VERSION_HEADER], v);
  assert.deepEqual(dialArgs('ws://h/termag/ws/agent', 't', { agentVersion: v, tokenInQuery: true }).options, { headers: { [AGENT_VERSION_HEADER]: v } });
  assert.equal(agentVersionValue('1.0.0', null), '1.0.0');
  assert.equal(agentVersionValue('1 0\n0', 'zz'), '100');
});

test('only the token refusals count as token refusals', () => {
  assert.equal(refusedForToken(1008, Buffer.from('invalid or revoked token')), true);
  assert.equal(refusedForToken(1008, 'token scope does not permit agent connections'), true);
  assert.equal(refusedForToken(1008, 'agent token must carry a user or an instance'), true);
  assert.equal(refusedForToken(1008, 'auth error'), false, 'a database hiccup is not the token');
  assert.equal(refusedForToken(1008, 'box is quarantined'), false);
  assert.equal(refusedForToken(1008, 'token param required'), false);
  assert.equal(refusedForToken(1006, 'invalid or revoked token'), false);
  assert.equal(refusedForToken(DRAIN_CLOSE_CODE, ''), false);
});

test('token refusals back off from the interval, doubling, to 10 minutes', () => {
  const noJitter = () => 0;
  assert.equal(tokenRefusalDelayMs(1, 5000, noJitter), 5000);
  assert.equal(tokenRefusalDelayMs(2, 5000, noJitter), 10_000);
  assert.equal(tokenRefusalDelayMs(5, 5000, noJitter), 80_000);
  assert.equal(tokenRefusalDelayMs(8, 5000, noJitter), 600_000);
  assert.equal(tokenRefusalDelayMs(10_000, 5000, () => 0.999), TOKEN_REFUSAL_MAX_MS, 'jitter never passes the cap');
  assert.equal(tokenRefusalDelayMs(3, 5000, () => 0.5), 21_000, 'up to 10% jitter');
  assert.equal(redialDelayMs(1008, 0, 5, noJitter, 4), 40_000);
});

test('the legacy query-token handshake does not reset the revoked-token streak', () => {
  // A query-only orchestrator refuses the header-only upgrade, then refuses the
  // revoked token presented in the query. The pair repeats on every redial; the
  // handshake close must carry the streak through so the backoff still grows.
  let streak = 0;
  const delays = [];
  for (let i = 0; i < 4; i++) {
    const retryWithQueryToken = refusedForWantOfQueryToken(1008, 'token param required');
    streak = nextTokenRefusals(streak, 1008, 'token param required', retryWithQueryToken);
    assert.equal(streak, i, 'the handshake close preserves the streak');
    streak = nextTokenRefusals(streak, 1008, 'invalid or revoked token', false);
    assert.equal(streak, i + 1);
    delays.push(redialDelayMs(1008, 0, 5, () => 0, streak));
  }
  assert.deepEqual(delays, [5000, 10_000, 20_000, 40_000]);
});

test('a non-token close still resets the streak', () => {
  assert.equal(nextTokenRefusals(6, 1006, '', false), 0);
  assert.equal(nextTokenRefusals(6, 1008, 'auth error', false), 0);
  assert.equal(nextTokenRefusals(6, 1008, 'invalid or revoked token', false), 7);
});

test('every other close keeps its delay', () => {
  const noJitter = () => 0;
  assert.equal(redialDelayMs(1008, 0, 5, noJitter, 0), 5000);
  assert.equal(redialDelayMs(1006, 0, 5, noJitter), 5000);
  assert.equal(redialDelayMs(DRAIN_CLOSE_CODE, 1, 5, noJitter, 0), 250);
});

test('the close line has the code and the reason, and what to do on a token refusal', () => {
  assert.equal(closeLine(1006, '', 5000), '[AGENT] Disconnected (1006). Reconnecting in 5.0s...');
  assert.equal(closeLine(1008, Buffer.from('auth error'), 5000), '[AGENT] Disconnected (1008: auth error). Reconnecting in 5.0s...');
  const line = closeLine(1008, 'invalid or revoked token', 40_000, 4);
  assert.match(line, /^\[AGENT\] Disconnected \(1008: invalid or revoked token\)\. Reconnecting in 40\.0s\.\.\./);
  assert.match(line, /refused this agent's token \(4 in a row\)/);
  assert.equal(closeLine(1008, 'a\nb', 1000), '[AGENT] Disconnected (1008: a b). Reconnecting in 1.0s...');
});
