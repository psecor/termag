// Multiplayer chat, the invitee's side (mock v3.2 screen 2): the invites at
// the top of the sidebar, newest first, each with Join and ✕ (decline); the invite's card, which Join (here or
// in Slack) opens and which says whose box and login the chat runs on before you join; and Shared with me, the
// chats you joined, which never come from the project list (chat/chatMemberships.ts). LaunchPad's Buttons and
// IconButtons; the cards are SessionCard's.
import React, { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { Alert, Button, ButtonGroup, IconButton } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import { chatPeopleApi, type ChatInviteView } from '../../services/api';
import { dropChatInvite, onChatRemoved, reloadChatMemberships, useChatMemberships } from '../../chat/chatMemberships';
import { toastRemoved } from './chatToasts';
import { firstName, peopleErrorText } from '../../chat/chatPeople';
import { chatHref } from '../../chat/simpleChat';
import { PROVIDERS } from '../../providers/registry';
import { PersonAv } from './ChatPeople';
import { SessionCard } from './SessionCard';
import { SidebarToastsFallback } from './useCardActions';
import './multiplayer.css';
import { ChatHistoryButton } from './chatChrome';

/** Past this many, the list folds the rest under "N more". */
export const INVITES_SHOWN = 5;

/** How long ago, as the sidebar says it: now, 5m, 2h, yesterday, Dec 3. */
export function inviteAge(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const ms = now.getTime() - at.getTime();
  if (Number.isNaN(ms)) return '';
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'now';
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h`;
  if (h < 48) return 'yesterday';
  return at.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export const inviteHref = (memberId: string) => `/invite/${encodeURIComponent(memberId)}`;

/** The invite a path opens, or '' (also for a malformed escape, which mustn't take the sidebar down). */
export function inviteIdIn(pathname: string): string {
  const raw = /^\/invite\/([^/?#]+)/.exec(pathname)?.[1] ?? '';
  try { return decodeURIComponent(raw); } catch { return ''; }
}

/** The invites waiting on you, at the top of the sidebar. Nothing without any (or with the flag off). */
export function ChatInvitesList() {
  const { invites } = useChatMemberships();
  // The sidebar is always there, so it says "Jo removed you" wherever the person is (chatToasts.ts).
  const navigate = useNavigate();
  useEffect(() => onChatRemoved(toastRemoved), []);
  // The sidebar isn't inside the card's route, so the open invite is read from the path.
  const openId = inviteIdIn(useLocation().pathname);
  const [all, setAll] = useState(false);
  // Each row's own decline: answering one invite never re-enables or clears another still in flight.
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  // The toasts above need a region in either sidebar view (useCardActions.tsx SidebarToastsFallback).
  // The same first child as below, so the region stays mounted when the first invite arrives.
  if (invites.length === 0) return <><SidebarToastsFallback /></>;
  const shown = all ? invites : invites.slice(0, INVITES_SHOWN);
  const decline = (i: ChatInviteView) => {
    setBusy(b => new Set(b).add(i.memberId));
    chatPeopleApi.decline(i.memberId)
      .then(() => dropChatInvite(i.memberId))
      .catch(() => { void reloadChatMemberships(); })
      .finally(() => setBusy(b => { const next = new Set(b); next.delete(i.memberId); return next; }));
  };
  return (
    <>
    {/* Here too: the tabs view has no other region, and an invite mustn't take the toasts away (Bugbot, #2692). */}
    <SidebarToastsFallback />
    <section className={`${LP_THEME} mpc-invites`} aria-label="Invites to chats">
      <div className="mpc-invites-head">
        <b>{invites.length} {invites.length === 1 ? 'invite' : 'invites'}</b>
        {invites.length > 1 && <span className="mpc-muted">newest first</span>}
      </div>
      <ul>
        {shown.map(i => {
          const open = openId === i.memberId;
          return (
            <li key={i.memberId} data-open={open || undefined}>
              <PersonAv userId={i.owner.id} name={i.owner.name} />
              <span className="mpc-invite-text">
                <span className="mpc-invite-title" title={i.title}>{i.title}</span>
                <span className="mpc-muted">{firstName(i.owner.name)} · {inviteAge(i.invitedAt)}</span>
              </span>
              <Button size="small" variant={open ? 'primary' : 'default'} isDisabled={busy.has(i.memberId)}
                onPress={() => navigate(inviteHref(i.memberId))}>Join</Button>
              <IconButton icon="cancel" variant="minimal" size="small" aria-label={`Decline ${i.title}`} isDisabled={busy.has(i.memberId)}
                onPress={() => decline(i)} />
            </li>
          );
        })}
      </ul>
      {!all && invites.length > INVITES_SHOWN && (
        <Button variant="minimal" size="small" className="mpc-invites-more" onPress={() => setAll(true)}>{invites.length - INVITES_SHOWN} more</Button>
      )}
    </section>
    </>
  );
}

function agentOf(provider: string | undefined): string {
  const name = PROVIDERS[provider || 'claude-chat']?.displayName ?? 'Claude';
  return name.replace(/\s*\(chat\)$/, '');
}

/**
 * An invite's card (/invite/:memberId), from Join in the sidebar or in Slack: the title and who sent it, whose
 * box and login it runs on, and Join the chat or Decline. Nothing of the chat itself until you join.
 */
export function ChatInviteCard() {
  const { memberId = '' } = useParams();
  // One card per invite: moving to another invite's link starts it fresh, with nothing pending or failed from the last.
  // A phone's way to the sessions drawer (and its inbox bell), as on every chat page, while the invite loads too. Outside
  // the centred grid, so the card stays centred; on desktop the button renders nothing.
  return (
    <div className="mpc-invite-page">
      <ChatHistoryButton />
      <InviteCard key={memberId} memberId={memberId} />
    </div>
  );
}

function InviteCard({ memberId }: { memberId: string }) {
  const { loaded, on, invites, chats } = useChatMemberships();
  const navigate = useNavigate();
  const [busy, setBusy] = useState<'accept' | 'decline' | null>(null);
  const [error, setError] = useState('');
  // An answer that comes back after you've left this card (another invite's link) neither moves you nor shows here.
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const invite = invites.find(i => i.memberId === memberId);
  // Answered already (here, in another tab): a joined one opens; anything else has nothing to show.
  const joined = chats.find(c => c.memberId === memberId);
  useEffect(() => {
    if (joined) navigate(chatHref(joined.projectId, joined.workstream), { replace: true });
  }, [joined, navigate]);
  if (joined) return null;
  if (!on) return <ChatUnavailable />;
  if (!loaded) return <div className="mpc-landing" aria-busy="true" />;
  if (!invite) return <ChatUnavailable />;
  const owner = invite.owner.name;
  const ownerFirst = firstName(owner);
  const accept = () => {
    setBusy('accept');
    setError('');
    chatPeopleApi.accept(invite.memberId)
      .then(async to => {
        await reloadChatMemberships();
        if (live.current) navigate(chatHref(to.projectId, to.workstream), { replace: true });
      })
      .catch(err => {
        void reloadChatMemberships();
        if (!live.current) return;
        setError(peopleErrorText(err, "Couldn't join the chat"));
        setBusy(null);
      });
  };
  const decline = () => {
    setBusy('decline');
    setError('');
    chatPeopleApi.decline(invite.memberId)
      .then(() => { dropChatInvite(invite.memberId); if (live.current) navigate('/', { replace: true }); })
      .catch(err => {
        // Withdrawn or answered elsewhere: the next read drops it here and in the sidebar.
        void reloadChatMemberships();
        if (!live.current) return;
        setError(peopleErrorText(err, "Couldn't decline"));
        setBusy(null);
      });
  };
  return (
    <div className="mpc-landing">
      <div className={`${LP_THEME} mpc-landing-card`} role="region" aria-label={`Invite to ${invite.title}`}>
        <div className="mpc-landing-faces"><PersonAv userId={invite.owner.id} name={owner} size="medium" /></div>
        <h2>{owner} invited you to “{invite.title}”</h2>
        <p className="mpc-muted">An agent chat of {ownerFirst}'s, with {agentOf(invite.provider)}.</p>
        <ul className="mpc-facts">
          <li><Icon name="group" size="small" aria-hidden="true" />You'll see the whole chat so far, and everyone in it sees your messages with your name.</li>
          <li><Icon name="terminal" size="small" aria-hidden="true" />It runs on {ownerFirst}'s box, as {ownerFirst}: their {agentOf(invite.provider)} login, their spend, and the access they set{invite.fullAccess ? ' (now Full access)' : ''}.</li>
          <li><Icon name="lock" size="small" aria-hidden="true" />You can prompt and stop. {ownerFirst} answers approvals (or lets you), and changes settings.</li>
        </ul>
        {error && <Alert status="error" className="mpc-landing-error">{error}</Alert>}
        <ButtonGroup>
          <Button variant="primary" isPending={busy === 'accept'} isDisabled={busy != null} onPress={accept}>Join the chat</Button>
          <Button variant="minimal" isPending={busy === 'decline'} isDisabled={busy != null} onPress={decline}>Decline</Button>
        </ButtonGroup>
        <p className="mpc-tiny mpc-muted mpc-landing-foot">Declining tells {ownerFirst}.</p>
      </div>
    </div>
  );
}

/**
 * What anyone sees of a chat they can't open (mock screen 8): exactly what a chat that doesn't exist gives,
 * with no title and no owner, so a link reveals nothing.
 */
export function ChatUnavailable() {
  const navigate = useNavigate();
  return (
    <div className="mpc-landing">
      <div className={`${LP_THEME} mpc-landing-card`} role="region" aria-label="Chat not available">
        <div className="mpc-landing-faces"><Icon name="lock" size="medium" aria-hidden="true" /></div>
        <h2>This chat isn't available</h2>
        <p className="mpc-muted">It may have been archived, or you haven't been invited. If someone meant to share it, ask them to invite you.</p>
        <ButtonGroup><Button variant="minimal" onPress={() => navigate('/')}>Back to your sessions</Button></ButtonGroup>
      </div>
    </div>
  );
}

/** The project of the chat open at a path (/p/:projectId), or '' for any other path or a malformed one. */
export function openProjectId(pathname: string): string {
  const raw = /^\/p\/([^/?#]+)/.exec(pathname)?.[1] ?? '';
  try { return decodeURIComponent(raw); } catch { return ''; }
}

/** Shared with me: the chats you joined, as one group at the end of the sidebar's list (an <li> of it). */
export function SharedChatsGroup() {
  const { chats } = useChatMemberships();
  const at = useLocation();
  if (chats.length === 0) return null;
  const activeId = openProjectId(at.pathname);
  const activeWs = new URLSearchParams(at.search).get('ws') || 'main';
  return (
    <li className="chat-group mpc-shared" data-group="chat-memberships">
      <div className="chat-group-head mpc-shared-head"><span className="mpc-shared-name">Shared with me</span></div>
      <ul className="chat-group-list" aria-label="Chats shared with me">
        {chats.map(c => (
          <li key={c.memberId} className="sc-li">
            <SessionCard href={chatHref(c.projectId, c.workstream)} open={activeId === c.projectId && activeWs === c.workstream}
              tip={`${c.title}\n${c.owner.name}'s chat, on their box`} standard={false}
              title={c.title} glyph={<PersonAv userId={c.owner.id} name={c.owner.name} />}
              state={{ kind: 'done', text: '', message: null, unseen: false }} age={null}
              branch={null} pr={null} box={null} boxTip={null} detail={`${firstName(c.owner.name)}'s`}
              sr={`${c.owner.name}'s chat`} />
          </li>
        ))}
      </ul>
    </li>
  );
}
