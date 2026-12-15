import { describe, expect, it } from 'vitest';
import { NUDGE_HUMAN_QUIET_MS } from './agentSpawn';
import {
  boxSendDecision, sendKeysCaller, SEND_KEYS_CROSS_BOX_FLAG, type BoxSendInput,
} from './sendKeysPolicy';

const NOW = 10_000_000;

// A box token on box-a typing into an idle agent pane of the owner's own
// project on the same box, nobody typing: the one send that always goes.
const base: BoxSendInput = {
  callerInstanceId: 'box-a',
  role: 'agent',
  isOwner: true,
  projectInstanceId: 'box-a',
  ownSpawn: false,
  crossBoxEnabled: false,
  paneStatus: 'idle',
  humanLastTyped: null,
  now: NOW,
};

describe('sendKeysCaller', () => {
  it('is a person for a cookie session, which has no agent instance', () => {
    expect(sendKeysCaller(undefined)).toEqual({ kind: 'person' });
  });

  it('is the host token for a per-user token with no box', () => {
    expect(sendKeysCaller(null)).toEqual({ kind: 'host' });
  });

  it('is a box for a box token', () => {
    expect(sendKeysCaller('box-a')).toEqual({ kind: 'box', instanceId: 'box-a' });
  });
});

describe('boxSendDecision', () => {
  it('lets a box type into an idle agent pane on its own box', () => {
    expect(boxSendDecision(base)).toEqual({ ok: true });
  });

  it("refuses an agent pane on another of the owner's boxes, naming the opt-in flag", () => {
    const d = boxSendDecision({ ...base, projectInstanceId: 'box-b' });
    expect(d).toMatchObject({ ok: false, status: 403, code: 'other_box' });
    expect(d.ok ? '' : d.error).toContain(SEND_KEYS_CROSS_BOX_FLAG);
  });

  it("refuses a box-less project's pane too: it is not on the caller's box", () => {
    expect(boxSendDecision({ ...base, projectInstanceId: null })).toMatchObject({ ok: false, code: 'other_box' });
  });

  it('lets a box type into its own spawn on another box', () => {
    expect(boxSendDecision({ ...base, projectInstanceId: 'box-b', ownSpawn: true })).toEqual({ ok: true });
  });

  it('lets a box type into another box once cross-box steering is on for it', () => {
    expect(boxSendDecision({ ...base, projectInstanceId: 'box-b', crossBoxEnabled: true })).toEqual({ ok: true });
  });

  it('refuses the ctrl pane, on its own box as on any other', () => {
    expect(boxSendDecision({ ...base, role: 'ctrl' })).toMatchObject({ ok: false, status: 403, code: 'not_agent_pane' });
    expect(boxSendDecision({ ...base, role: 'ctrl', projectInstanceId: 'box-b', ownSpawn: true, crossBoxEnabled: true }))
      .toMatchObject({ ok: false, code: 'not_agent_pane' });
  });

  it('refuses every other pane that is not the agent pane', () => {
    for (const role of ['data', 'data-ctrl', 'review']) {
      expect(boxSendDecision({ ...base, role })).toMatchObject({ ok: false, code: 'not_agent_pane' });
    }
  });

  it('refuses a shared project, even on its own box and with cross-box steering on', () => {
    const d = boxSendDecision({ ...base, isOwner: false, crossBoxEnabled: true });
    expect(d).toMatchObject({ ok: false, status: 403, code: 'shared_project' });
  });

  it('waits for the pane to be idle: working, waiting on an approval, or not running', () => {
    for (const paneStatus of ['working', 'waiting', 'not_running'] as const) {
      const d = boxSendDecision({ ...base, paneStatus });
      expect(d).toMatchObject({ ok: false, status: 409, code: 'pane_busy' });
      expect(d.ok ? '' : d.error).toContain(paneStatus.replace('_', ' '));
    }
  });

  it('waits out two minutes after the owner last typed into the project', () => {
    expect(boxSendDecision({ ...base, humanLastTyped: NOW - 1_000 }))
      .toMatchObject({ ok: false, status: 409, code: 'human_typing' });
    expect(boxSendDecision({ ...base, humanLastTyped: NOW - NUDGE_HUMAN_QUIET_MS + 1 }))
      .toMatchObject({ ok: false, code: 'human_typing' });
    expect(boxSendDecision({ ...base, humanLastTyped: NOW - NUDGE_HUMAN_QUIET_MS })).toEqual({ ok: true });
  });

  it('applies the guards to its own spawn on another box as well', () => {
    const spawn = { ...base, projectInstanceId: 'box-b', ownSpawn: true };
    expect(boxSendDecision({ ...spawn, paneStatus: 'working' })).toMatchObject({ ok: false, code: 'pane_busy' });
    expect(boxSendDecision({ ...spawn, humanLastTyped: NOW })).toMatchObject({ ok: false, code: 'human_typing' });
  });

  it('answers the permanent refusals before the guards, so a retry is never suggested for them', () => {
    expect(boxSendDecision({ ...base, projectInstanceId: 'box-b', paneStatus: 'working' }))
      .toMatchObject({ code: 'other_box' });
    expect(boxSendDecision({ ...base, role: 'ctrl', humanLastTyped: NOW })).toMatchObject({ code: 'not_agent_pane' });
  });
});
