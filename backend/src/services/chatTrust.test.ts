import { describe, expect, it } from 'vitest';
import { createRequire } from 'module';
import { chatTrust, chatTurnMode, followUpMode, sessionChatTrust, sessionOrchestrates } from './chatTrust';

// The box's own rule on top (agent/chat-runner.js turnModeFor): what a turn finally runs in, from the mode the server sends.
const { turnModeFor } = createRequire(import.meta.url)('../../../agent/chat-runner.js') as { turnModeFor: (mode: string, facts: unknown) => string };

describe('followUpMode', () => {
  it('caps a trusted turn in an automation run workstream at auto, or read-only without the runner capability', () => {
    expect(followUpMode('bypassPermissions', 'run-20261020-0900', true)).toBe('auto');
    expect(followUpMode('bypassPermissions', 'run-20261020-0900-2', false)).toBe('dontAsk');
    expect(followUpMode('bypassPermissions', 'main', true)).toBe('bypassPermissions');
    expect(followUpMode('bypassPermissions', 'feat-x', false)).toBe('bypassPermissions');
    expect(followUpMode('dontAsk', 'run-20261020-0900', true)).toBe('dontAsk');
  });
});

describe('chatTrust', () => {
  const at = new Date('2026-10-16T00:00:00Z');

  it('stays read-only for every owner, including the org repos, until the owner ticks trust', () => {
    for (const repoUrl of [
      'https://github.com/example-org/webapp.git',
      'https://github.com/example-team/termag',
      'git@github.com:example-org/webapp.git',
      'https://github.com/e2e-org/sample',
      'https://github.com/example-org-evil/x',
      'https://example.com/example-org/x.git',
      null,
    ]) {
      expect(chatTrust({ repoUrl, chatTrustedAt: null }))
        .toEqual({ trusted: false, reason: null, mode: 'dontAsk' });
    }
  });

  it('trusts a ticked project, whatever its repository URL is', () => {
    expect(chatTrust({ repoUrl: 'https://github.com/example-org/webapp.git', chatTrustedAt: at }))
      .toEqual({ trusted: true, reason: 'trusted', mode: 'bypassPermissions' });
    expect(chatTrust({ repoUrl: 'https://github.com/e2e-org/sample', chatTrustedAt: at }))
      .toEqual({ trusted: true, reason: 'trusted', mode: 'bypassPermissions' });
    expect(chatTrust({ repoUrl: null, chatTrustedAt: at }))
      .toEqual({ trusted: true, reason: 'trusted', mode: 'bypassPermissions' });
  });
});

describe('chatTurnMode', () => {
  const at = new Date('2026-10-16T00:00:00Z');
  const org = { repoUrl: 'https://github.com/example-org/webapp.git', chatTrustedAt: null };
  const orgTicked = { repoUrl: 'https://github.com/example-team/termag', chatTrustedAt: at };
  const ticked = { repoUrl: 'https://github.com/e2e-org/sample', chatTrustedAt: at };
  const noRepo = { repoUrl: null, chatTrustedAt: at };
  const noRepoUnticked = { repoUrl: null, chatTrustedAt: null };
  const untrusted = { repoUrl: 'https://github.com/e2e-org/sample', chatTrustedAt: null };
  const pull = { pullHead: true, fork: false };
  const fork = { pullHead: false, fork: true };
  const own = { pullHead: false, fork: false };

  it('keeps a fork or pull-request workstream read-only even after the tick', () => {
    expect(chatTurnMode(orgTicked, pull)).toBe('dontAsk');
    expect(chatTurnMode(orgTicked, fork)).toBe('dontAsk');
    expect(chatTurnMode(ticked, pull)).toBe('dontAsk');
    expect(chatTurnMode(ticked, fork)).toBe('dontAsk');
    expect(chatTurnMode(noRepo, pull)).toBe('dontAsk');
    expect(chatTurnMode(noRepo, fork)).toBe('dontAsk');
  });

  it('gives a ticked project own tree the trusted surface, and never raises an unticked project', () => {
    expect(chatTurnMode(org, own)).toBe('dontAsk');
    expect(chatTurnMode(orgTicked, own)).toBe('bypassPermissions');
    expect(chatTurnMode(ticked, own)).toBe('bypassPermissions');
    expect(chatTurnMode(noRepo, own)).toBe('bypassPermissions');
    expect(chatTurnMode(noRepoUnticked, own)).toBe('dontAsk');
    expect(chatTurnMode(untrusted, own)).toBe('dontAsk');
    expect(chatTurnMode(untrusted, pull)).toBe('dontAsk');
  });
});

describe("a session's own read-only ceiling (sessionChatTrust)", () => {
  const at = new Date('2026-11-01T00:00:00Z');
  const repoUrl = 'https://github.com/example-org/termag.git';
  const RANK: Record<string, number> = { dontAsk: 0, auto: 1, bypassPermissions: 2 };
  const own = { repo: true, branch: 'fix', originUrl: repoUrl, upstreamUrl: repoUrl, upstreamMerge: 'refs/heads/fix', checkout: 'own' };
  // The checkouts the box tells apart: its own tree, an automation's (unattended), a pull request, a fork, and a tree
  // of freshly fetched code the box never recorded as its own (New session's Read only from a fetch).
  const checkouts: Record<string, unknown> = {
    own, unattended: { ...own, unattended: true }, pr: { ...own, checkout: 'pr' }, fork: { ...own, checkout: 'fork' },
    fetchedReadOnly: { ...own, checkout: undefined },
  };
  const ceilings = [null, undefined, 'picked', 'fetched', '', 'something-new'];
  const workstreams = ['fix', 'run-20261114-0900'];

  // What a turn runs in: the server's mode for this session (chatTarget), then the box's rule for its checkout.
  const finalMode = (trusted: boolean, ceiling: string | null | undefined, ws: string, hasAuto: boolean, facts: unknown) =>
    turnModeFor(followUpMode(sessionChatTrust({ repoUrl, chatTrustedAt: trusted ? at : null }, { chatReadOnly: ceiling }).mode, ws, hasAuto), facts);

  it("never runs a turn above its project's own, for any ceiling, checkout, run name or runner", () => {
    for (const trusted of [true, false]) for (const ceiling of ceilings) for (const ws of workstreams) for (const hasAuto of [true, false]) {
      for (const [name, facts] of Object.entries(checkouts)) {
        const session = finalMode(trusted, ceiling, ws, hasAuto, facts);
        const project = finalMode(trusted, null, ws, hasAuto, facts);
        expect(RANK[session], `${trusted ? 'trusted' : 'untrusted'} ${String(ceiling)} ${ws} ${name}`).toBeLessThanOrEqual(RANK[project]);
        // Any ceiling at all is read-only; none is exactly the project's.
        if (ceiling != null) expect(session).toBe('dontAsk');
        else expect(session).toBe(project);
      }
    }
  });

  it('leaves the PR, fork, fresh-fetch and run rules winning over a session with no ceiling', () => {
    for (const name of ['pr', 'fork', 'fetchedReadOnly']) expect(finalMode(true, null, 'fix', true, checkouts[name])).toBe('dontAsk');
    expect(finalMode(true, null, 'run-20261114-0900', true, checkouts.own)).toBe('auto');
    expect(finalMode(true, null, 'run-20261114-0900', false, checkouts.own)).toBe('dontAsk');
    expect(finalMode(true, null, 'fix', true, checkouts.unattended)).toBe('auto');
    expect(finalMode(true, null, 'fix', true, checkouts.own)).toBe('bypassPermissions');
  });

  it('is chatTrust exactly with no ceiling, and says why when one holds', () => {
    for (const chatTrustedAt of [at, null]) {
      expect(sessionChatTrust({ repoUrl, chatTrustedAt }, { chatReadOnly: null })).toEqual(chatTrust({ repoUrl, chatTrustedAt }));
      expect(sessionChatTrust({ repoUrl, chatTrustedAt }, null)).toEqual(chatTrust({ repoUrl, chatTrustedAt }));
    }
    expect(sessionChatTrust({ repoUrl, chatTrustedAt: at }, { chatReadOnly: 'picked' })).toEqual({ trusted: false, reason: null, mode: 'dontAsk', sessionReadOnly: 'picked', projectTrusted: true });
    expect(sessionChatTrust({ repoUrl, chatTrustedAt: null }, { chatReadOnly: 'odd' })).toEqual({ trusted: false, reason: null, mode: 'dontAsk', sessionReadOnly: 'fetched', projectTrusted: false });
  });

  it('says when lifting a picked ceiling also turns the orchestrator on: a kept press, else the project\'s setting', () => {
    const onLift = (project: { chatOrchestrator?: boolean | null; trusted?: boolean }, session: { chatReadOnly: string; chatOrchestrator?: boolean | null }) =>
      sessionChatTrust({ repoUrl, chatTrustedAt: project.trusted === false ? null : at, chatOrchestrator: project.chatOrchestrator }, session).orchestratorOnLift;
    expect(onLift({}, { chatReadOnly: 'picked', chatOrchestrator: true })).toBe(true);
    expect(onLift({ chatOrchestrator: true }, { chatReadOnly: 'picked', chatOrchestrator: null })).toBe(true);
    expect(onLift({ chatOrchestrator: true }, { chatReadOnly: 'picked', chatOrchestrator: false })).toBeUndefined();
    expect(onLift({}, { chatReadOnly: 'picked' })).toBeUndefined();
    // Not where the lift isn't offered: freshly fetched code, or a project without its tick (its own step comes first).
    expect(onLift({}, { chatReadOnly: 'fetched', chatOrchestrator: true })).toBeUndefined();
    expect(onLift({ trusted: false }, { chatReadOnly: 'picked', chatOrchestrator: true })).toBeUndefined();
  });
});

describe("a session's own orchestrator (sessionOrchestrates)", () => {
  it("is the session's choice, else its project's, and never a read-only session's", () => {
    expect(sessionOrchestrates({ chatOrchestrator: true }, null)).toBe(true);
    expect(sessionOrchestrates({ chatOrchestrator: true }, { chatOrchestrator: null })).toBe(true);
    expect(sessionOrchestrates({ chatOrchestrator: true }, { chatOrchestrator: false })).toBe(false);
    expect(sessionOrchestrates({ chatOrchestrator: false }, { chatOrchestrator: true })).toBe(true);
    for (const chatReadOnly of ['picked', 'fetched', '']) {
      expect(sessionOrchestrates({ chatOrchestrator: true }, { chatOrchestrator: true, chatReadOnly })).toBe(false);
    }
  });
});
