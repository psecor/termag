import { describe, expect, it } from 'vitest';
import { authorsOfVersions, memoryProvenanceStore, mixedReasonsFor, settleSessionMix } from './provenance';
import { CHAT_GUEST_CAPABILITY, elevationSummary, isDedicatedBox, selectTurnMode, type TurnModeInput } from './turnMode';

const RUNNER = 'u-runner';
const CAPS = ['chat-runner-v1', 'chat-auto-v1', CHAT_GUEST_CAPABILITY];
const base: TurnModeInput = {
  requesterUserId: RUNNER, requesterRole: 'owner', runnerUserId: RUNNER, mixed: false, elevated: false, capabilities: CAPS, dedicatedBox: true,
};

describe('selectTurnMode', () => {
  it('the runner\'s own turn over nothing anyone else wrote is auto with the owner profile', () => {
    expect(selectTurnMode(base)).toMatchObject({ ok: true, permissionMode: 'auto', profile: 'owner', promptAuthorUserId: RUNNER, ownerUserId: RUNNER, mixed: false, elevated: false, offerElevation: false });
  });

  it('the runner\'s own turn works on a non-dedicated box', () => {
    expect(selectTurnMode({ ...base, dedicatedBox: false })).toMatchObject({ ok: true, permissionMode: 'auto' });
  });

  it('a runner turn in a mixed session is guest, and offers Allow tools for this turn', () => {
    expect(selectTurnMode({ ...base, mixed: true })).toMatchObject({ ok: true, permissionMode: 'dontAsk', profile: 'guest', mixed: true, offerElevation: true });
  });

  it('elevation opens one turn, and the next is guest again', () => {
    expect(selectTurnMode({ ...base, mixed: true, elevated: true })).toMatchObject({ ok: true, permissionMode: 'auto', profile: 'owner', mixed: true, elevated: true });
    // Elevation is per request: the next turn comes in without it.
    expect(selectTurnMode({ ...base, mixed: true })).toMatchObject({ permissionMode: 'dontAsk', profile: 'guest' });
  });

  it('a runner turn whose session loaded memory another member wrote is guest until elevated (end to end with provenance)', async () => {
    const store = memoryProvenanceStore();
    const memory = authorsOfVersions([{ path: '.termag/memory/m.md', versionId: 'm1' }], [{ actorUserId: 'u-editor', action: 'file.put', path: '.termag/memory/m.md', versionId: 'm1' }]);
    const first = await settleSessionMix(store, 'k', mixedReasonsFor({ runnerUserId: RUNNER, memory, files: null, messageAuthors: [RUNNER], routerNote: false }));
    expect(selectTurnMode({ ...base, mixed: first.mixed })).toMatchObject({ profile: 'guest', permissionMode: 'dontAsk' });
    // The editor is removed from the space: provenance has no membership input, so the next turn is still guest.
    const second = await settleSessionMix(store, 'k', []);
    expect(selectTurnMode({ ...base, mixed: second.mixed })).toMatchObject({ profile: 'guest' });
  });

  it('a mixed runner turn is refused on a box without chat-guest-v1, never run open', () => {
    expect(selectTurnMode({ ...base, mixed: true, capabilities: ['chat-runner-v1', 'chat-auto-v1'] })).toMatchObject({ ok: false, code: 'box_outdated' });
  });

  it('the runner\'s turn on a box without chat-auto-v1 is the ordinary read-only turn', () => {
    expect(selectTurnMode({ ...base, capabilities: ['chat-runner-v1', CHAT_GUEST_CAPABILITY] })).toMatchObject({ ok: true, permissionMode: 'dontAsk', profile: 'owner' });
  });

  it('the runner\'s turn on a box without chat-guest-v1 is the read tier, never open', () => {
    expect(selectTurnMode({ ...base, capabilities: ['chat-runner-v1', 'chat-auto-v1'] })).toMatchObject({ ok: true, permissionMode: 'dontAsk', profile: 'owner' });
  });

  for (const role of ['editor', 'owner', 'viewer'] as const) {
    it(`a ${role} who isn't the runner gets dontAsk and guest, mixed or not, and can't elevate`, () => {
      for (const mixed of [false, true]) {
        expect(selectTurnMode({ ...base, requesterUserId: 'u-other', requesterRole: role, mixed, elevated: true })).toMatchObject({
          ok: true, permissionMode: 'dontAsk', profile: 'guest', promptAuthorUserId: 'u-other', ownerUserId: RUNNER, elevated: false, offerElevation: false,
        });
      }
    });
  }

  it('no non-runner turn goes to a box without chat-guest-v1', () => {
    expect(selectTurnMode({ ...base, requesterUserId: 'u-other', requesterRole: 'editor', capabilities: ['chat-runner-v1', 'chat-auto-v1'] })).toMatchObject({ ok: false, code: 'box_outdated' });
  });

  it('no non-runner turn goes to a non-dedicated box', () => {
    expect(selectTurnMode({ ...base, requesterUserId: 'u-other', requesterRole: 'editor', dedicatedBox: false })).toMatchObject({ ok: false, code: 'box_not_dedicated' });
  });

  it('a requester with no role (not a member) gets nothing', () => {
    expect(selectTurnMode({ ...base, requesterUserId: 'u-other', requesterRole: null })).toMatchObject({ ok: false, code: 'not_member' });
    expect(selectTurnMode({ ...base, requesterUserId: null })).toMatchObject({ ok: false, code: 'not_member' });
  });

  it('never asks for bypassPermissions', () => {
    const modes = new Set<string>();
    for (const requesterUserId of [RUNNER, 'u-other']) for (const mixed of [false, true]) for (const elevated of [false, true]) {
      const m = selectTurnMode({ ...base, requesterUserId, requesterRole: 'owner', mixed, elevated });
      if (m.ok) modes.add(m.permissionMode);
    }
    expect([...modes].sort()).toEqual(['auto', 'dontAsk']);
  });
});

describe('isDedicatedBox', () => {
  it('only the orchestrator\'s own project on the box', () => {
    expect(isDedicatedBox('p1', ['p1'])).toBe(true);
    expect(isDedicatedBox('p1', [])).toBe(true);
    expect(isDedicatedBox('p1', ['p1', 'p2'])).toBe(false);
  });
});

describe('elevationSummary', () => {
  it('says what the context holds and what tools allow', () => {
    const text = elevationSummary([
      { kind: 'memory', authors: ['u-a'], unattributed: 1 },
      { kind: 'messages', authors: ['u-b', null] },
    ], id => ({ 'u-a': 'Ada', 'u-b': 'Bo' }[id] ?? id));
    expect(text).toBe("This turn would load: the space's memory (written by Ada, 1 version with no recorded author); messages from Bo, someone outside termag. With tools allowed, it can run commands and start asks as you, for this one turn.");
  });
});
