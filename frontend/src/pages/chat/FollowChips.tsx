// A session's Following chips,
// in the header beside the title: one "Following #n" per PR the session
// follows, whose menu sets what the agent does with an update (Act on it, the
// default, or Just tell me) and unfollows; and "Follow #n" for the session's
// own PR when it doesn't follow it yet. All of it comes from GET /api/follows,
// which answers 404 follow_disabled while session-follow-enabled is off for the
// person: then nothing shows. Owner only: a share's view shows none.
import React from 'react';
import { Button, Header, Menu, MenuItem, MenuSection, MenuTrigger, Popover, Separator, Text } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import { followsApi, type FollowInstruction, type SessionFollow, type SessionFollows } from '../../services/api';
import { PRS_CHANGED_EVENT } from '../../utils/prPipeline';
import { usePolled } from '../dashboard/useDashboardData';
import { useSessionPrRow } from './useSessionPr';

/** While the API answered follow_disabled, the chips don't ask again for this long. */
const DISABLED_RECHECK_MS = 10 * 60_000;
let disabledUntil = 0;
/** Tests: forget a follow_disabled answer. */
export function _resetFollowChips(): void { disabledUntil = 0; }

function isDisabled(err: unknown): boolean {
  const r = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)?.response;
  return r?.status === 404 && r.data?.code === 'follow_disabled';
}

/** The session's follows, polled each minute and on a PR change; null while unknown or off. */
export function useSessionFollows(projectId: string, workstream: string): { data: SessionFollows | null; set: (next: SessionFollow[]) => void; refresh: () => void } {
  const key = `${projectId}\0${workstream}`;
  const polled = usePolled<(SessionFollows & { startedAt: number; key: string }) | null>(async () => {
    if (Date.now() < disabledUntil) return null;
    // When the read started: one that started before a change made here can't undo it (below).
    const startedAt = Date.now();
    try {
      // Which session it's of: one read for the session before a switch is never shown for the next (Bugbot, #2041).
      return { ...await followsApi.list(projectId, workstream), startedAt, key };
    } catch (err) {
      if (isDisabled(err)) { disabledUntil = Date.now() + DISABLED_RECHECK_MS; return null; }
      throw err;
    }
  }, 60_000, { deps: [projectId, workstream] });
  const { refresh } = polled;
  // One overlay per session: an answer for a session left mid-request lands on that session's, never on the one shown
  // now (Bugbot, #2041).
  const [local, setLocal] = React.useState<ReadonlyMap<string, { follows: SessionFollow[]; at: number }>>(() => new Map());
  React.useEffect(() => {
    // A session opened a PR: its follow (auto-follow) shows without waiting for the minute.
    const onChanged = () => refresh();
    window.addEventListener(PRS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(PRS_CHANGED_EVENT, onChanged);
  }, [refresh]);
  // This session's read only: nothing of another session's shows, or is acted on, while this one's is on its way.
  const read = polled.data?.key === key ? polled.data : null;
  // A change made here shows at once, and holds until a read that started after it answers.
  const mine = local.get(key);
  const data = read && mine && read.startedAt <= mine.at ? { ...read, follows: mine.follows } : read;
  return { data, set: follows => { const at = Date.now(); setLocal(m => new Map(m).set(key, { follows, at })); refresh(); }, refresh };
}

const INSTRUCTIONS: { id: FollowInstruction; label: string; description: string }[] = [
  { id: 'act', label: 'Act on it', description: 'Fixes checks, answers comments and Bugbot, rebases' },
  { id: 'tell', label: 'Just tell me', description: 'Says what changed, and changes nothing' },
];

function FollowChip({ follow, busy, onInstruction, onUnfollow }: { follow: SessionFollow; busy: boolean; onInstruction: (i: FollowInstruction) => void; onUnfollow: () => void }) {
  const label = INSTRUCTIONS.find(i => i.id === follow.instruction)?.label ?? 'Act on it';
  return (
    <MenuTrigger>
      <Button variant="minimal" className="chat-title-project chat-follow-chip" data-instruction={follow.instruction} isDisabled={busy}
        aria-label={`Following ${follow.repo}#${follow.number}: ${label}`}
        data-tip={`termag tells this session when ${follow.repo}#${follow.number} changes: ${label}`}>
        <Icon name="visibility" size="medium" aria-hidden="true" />
        <span>Following #{follow.number}</span>
      </Button>
      <Popover placement="bottom start" className={`${LP_THEME} chat-menu-popover`}>
        <Menu aria-label={`Following #${follow.number}`} onAction={key => { if (key === 'unfollow') onUnfollow(); }}>
          <MenuSection selectionMode="single" selectedKeys={new Set([follow.instruction])} disallowEmptySelection
            onSelectionChange={keys => { const k = [...(keys as Set<string>)][0]; if (k === 'act' || k === 'tell') onInstruction(k); }}>
            <Header>When #{follow.number} changes</Header>
            {INSTRUCTIONS.map(i => (
              <MenuItem key={i.id} id={i.id} textValue={i.label}>
                <Text slot="label">{i.label}</Text>
                <Text slot="description">{i.description}</Text>
              </MenuItem>
            ))}
          </MenuSection>
          <Separator />
          <MenuItem id="unfollow" textValue="Unfollow">
            <Icon name="visibility-off" size="medium" aria-hidden="true" />
            <Text slot="label">Unfollow</Text>
            <Text slot="description">Stops the updates; merging or closing the PR stops them too</Text>
          </MenuItem>
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}

export interface FollowChipsProps {
  projectId: string;
  workstream: string;
  /**
   * The session's own PR (its row in the pipeline), offered as Follow #n while it isn't followed. Undefined: the
   * chips read the row themselves, and only while Follow is on.
   */
  pr?: { repo: string | null; number: number | null; mergedAt?: string | null } | null;
}

export function FollowChips({ projectId, workstream, pr: given }: FollowChipsProps) {
  const { data, set, refresh } = useSessionFollows(projectId, workstream);
  // Busy for the session the change was made in only: a switch mid-request never leaves the next session's chips
  // disabled (Bugbot, #2041).
  const key = `${projectId}\0${workstream}`;
  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const busy = busyKey === key;
  const read = useSessionPrRow(projectId, workstream, !!data?.canFollow && given === undefined);
  const pr = given === undefined ? read : given;
  if (!data?.canFollow) return null;
  const act = (call: () => Promise<{ follows: SessionFollow[] }>) => {
    setBusyKey(key);
    call().then(r => set(r.follows)).catch(() => refresh()).finally(() => setBusyKey(k => (k === key ? null : k)));
  };
  const followed = (repo: string, number: number) => data.follows.some(f => f.number === number && f.repo === repo.toLowerCase());
  // A merged PR has nothing left to follow: the watcher would end it at its first read.
  const offer = pr?.repo && pr.number != null && !pr.mergedAt && !followed(pr.repo, pr.number) ? { repo: pr.repo, number: pr.number } : null;
  return (
    <>
      {data.follows.map(f => (
        <FollowChip key={`${f.repo}#${f.number}`} follow={f} busy={busy}
          onInstruction={i => act(() => followsApi.setInstruction(projectId, workstream, f.repo, f.number, i))}
          onUnfollow={() => act(() => followsApi.unfollow(projectId, workstream, f.repo, f.number))} />
      ))}
      {offer && (
        <Button variant="minimal" className="chat-title-project chat-follow-chip" data-follow="offer" isDisabled={busy}
          aria-label={`Follow ${offer.repo}#${offer.number}`}
          data-tip="termag watches the PR and tells this session when its checks, comments or reviews change"
          onPress={() => act(() => followsApi.follow(projectId, workstream, offer.repo, offer.number))}>
          <Icon name="notifications-add" size="medium" aria-hidden="true" />
          <span>Follow #{offer.number}</span>
        </Button>
      )}
    </>
  );
}
