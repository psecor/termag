// An ask finish notice's send answer (routes/chat.ts askNoticeSendResult): what
// a later tick can get past is handed back, the rest settles failed.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ prisma: {} }));

import { chatRpcFailure } from '../services/chatRunner';
import { askNoticeSendResult, followSendResult } from './chat';

describe('askNoticeSendResult', () => {
  it('tries again after a Restart\'s write turn, never a failure (Devin, #2339)', () => {
    for (const code of ['handoff-restarting', 'handoff-writing']) {
      expect(askNoticeSendResult({ status: 409, body: { error: 'x', code } })).toEqual({ kind: 'not-ready' });
    }
  });

  it("waits out a Codex thread Bedrock refused as too long, rather than start a turn of it that fails the same way", () => {
    const tooLong = chatRpcFailure("thread-too-long: this chat's Codex thread is larger than Bedrock takes in one request");
    expect(askNoticeSendResult(tooLong)).toEqual({ kind: 'not-ready' });
    // A session follow's update waits the same way, and never ends the follows.
    expect(followSendResult(tooLong)).toEqual({ kind: 'not-ready' });
  });

  it('is sent on a 202', () => {
    expect(askNoticeSendResult({ status: 202, body: { queued: true } })).toEqual({ kind: 'sent' });
  });

  it('tries again when a 202 says the turn never started: a Stop halted the pre-send compact, and nothing took the notice', () => {
    // The box answers 202 with `notStarted` when a Stop halted the compact it queued the message behind (or the compact
    // failed): nothing ran, so a notice must outlast the stop and be retried, not marked delivered.
    expect(askNoticeSendResult({ status: 202, body: { queued: false, turnId: 't1', notStarted: true } })).toEqual({ kind: 'not-ready' });
  });

  it('tries again after a stop, a clear, a not-ready chat or a gateway error', () => {
    for (const m of ['chat-stopped: the chat was stopped before this message went in', 'chat-clearing: this chat is being stopped', 'chat-busy', 'queue-full', 'checkout-pending', 't3-busy: Claude is working on this in the desktop app']) {
      expect(askNoticeSendResult(chatRpcFailure(m))).toEqual({ kind: 'not-ready' });
    }
    expect(askNoticeSendResult(chatRpcFailure('socket hang up'))).toEqual({ kind: 'not-ready' });
    expect(askNoticeSendResult({ status: 409, body: { error: 'x', code: 'offline' } })).toEqual({ kind: 'not-ready' });
  });

  it('settles failed on a refusal that will not pass', () => {
    expect(askNoticeSendResult(chatRpcFailure('mode-refused'))).toEqual({ kind: 'refused', error: expect.stringContaining('trusted turn') });
    expect(askNoticeSendResult({ status: 404, body: null })).toEqual({ kind: 'refused', error: 'refused (404)' });
  });

  it('settles a pre-send compaction the checkout refused, rather than retrying a permanent refusal as a 502', () => {
    // The box refused the synthetic compact before any process (agent/chat-runner.js `not-started:`): the checkout and
    // the thread size will not change on a later tick, so another attempt only adds another compact error to the chat.
    const refused = chatRpcFailure("not-started: could not start the turn: Codex runs only on the project's own tree, and here branch feature was checked out from a pull request.");
    expect(refused).toEqual({ status: 409, body: { error: expect.stringContaining("Codex runs only on the project's own tree"), code: 'not-started' } });
    expect(askNoticeSendResult(refused)).toEqual({ kind: 'refused', error: expect.stringContaining("Codex runs only on the project's own tree") });
    // A transient win: the launch failures the runner actually emits bare stay retryable as a 502 (agent/chat-runner.js
    // throws only the Codex own-tree refusal with the `not-started:` prefix; every other reason is thrown bare).
    for (const m of ['could not start the turn: socket hang up', 'could not start the turn: tmux: no server', 'could not start the turn: stopped while starting', 'the turn could not start']) {
      expect(askNoticeSendResult(chatRpcFailure(m))).toEqual({ kind: 'not-ready' });
    }
  });
});

describe('followSendResult', () => {
  it("waits for a box that's gone or not ready, and retries after the gap whatever clears by waiting", () => {
    expect(followSendResult({ status: 202, body: { queued: true } })).toEqual({ kind: 'sent' });
    expect(followSendResult({ status: 409, body: { code: 'box-gone', error: 'gone' } })).toEqual({ kind: 'not-ready' });
    expect(followSendResult({ status: 409, body: { code: 'chat-stopped', error: 'stopped' } })).toEqual({ kind: 'not-ready' });
    expect(followSendResult({ status: 409, body: { code: 'no-box', error: 'no box' } })).toEqual({ kind: 'not-ready' });
    expect(followSendResult({ status: 503, body: { error: 'agent offline' } })).toEqual({ kind: 'not-ready' });
    expect(followSendResult({ status: 500, body: { error: 'boom' } })).toEqual({ kind: 'refused', error: 'boom' });
  });

  it('retries a 202 whose turn never started rather than taking the update as delivered', () => {
    expect(followSendResult({ status: 202, body: { queued: false, turnId: 't1', notStarted: true } })).toEqual({ kind: 'not-ready' });
  });

  it("never ends the follows on a refusal that clears by waiting: the held queue full, an automation run, a box agent to update (review, Devin and Bugbot, #2035)", () => {
    for (const [status, code] of [[429, 'held-full'], [409, 'run_live'], [409, 'run_starting'], [409, 'runner-update'], [409, 'runner-outdated'], [409, 'some-new-code'], [403, 'approvals-off']] as const) {
      expect(followSendResult({ status, body: { code, error: code } })).toEqual({ kind: 'refused', error: code });
    }
  });

  it('ends the follows only on the refusals waiting can\'t clear', () => {
    expect(followSendResult({ status: 404, body: { error: 'Chat not found' } })).toEqual({ kind: 'gone', error: 'Chat not found' });
    expect(followSendResult({ status: 404, body: { error: 'Project not found' } })).toEqual({ kind: 'gone', error: 'Project not found' });
    for (const code of ['not-a-chat', 'not-owner', 'owner-only', 'incomplete', 'self-managed']) {
      expect(followSendResult({ status: 409, body: { code, error: code } })).toEqual({ kind: 'gone', error: code });
    }
    expect(followSendResult({ status: 404, body: { error: 'Session not found' } })).toEqual({ kind: 'gone', error: 'Session not found' });
    // A Codex chat can't take an update (FOLLOW_CODEX_REFUSAL): the follow ends rather than fail a turn per update.
    expect(followSendResult({ status: 409, body: { code: 'follow-codex', error: 'on Codex' } })).toEqual({ kind: 'gone', error: 'on Codex' });
  });

  it("ends the follows on a 404 that names the chat gone even when it carries a code: either signal is enough (review, #2035)", () => {
    expect(followSendResult({ status: 404, body: { code: 'not_found', error: 'Chat not found' } })).toEqual({ kind: 'gone', error: 'Chat not found' });
    expect(followSendResult({ status: 404, body: { code: 'not_found', error: 'Session not found' } })).toEqual({ kind: 'gone', error: 'Session not found' });
    // Neither signal: a 404 with a code that clears by waiting, about something other than the chat, still waits.
    expect(followSendResult({ status: 404, body: { code: 'not_found', error: 'Box not found' } })).toEqual({ kind: 'refused', error: 'Box not found' });
  });

  it("never ends the follows on a 404 that doesn't say the chat is gone, or a 400 (review, #2035)", () => {
    // The wake path's own 404 when the box row changed between the decision and the send.
    expect(followSendResult({ status: 404, body: { error: 'Box not found' } })).toEqual({ kind: 'refused', error: 'Box not found' });
    expect(followSendResult({ status: 400, body: { error: 'too long' } })).toEqual({ kind: 'refused', error: 'too long' });
  });
});
