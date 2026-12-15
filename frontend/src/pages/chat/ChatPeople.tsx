// Multiplayer chat in a session's header (mock v3.2 screens 1 and 4): the
// facepile of who's in the chat, with a dot for whoever has it open, which opens People; and, for the owner,
// Invite. People lists the owner, each member and invitee, and project shares; the owner gets each person's
// Can approve switch, Remove from chat (⋯) and Withdraw. A member's message always wakes the box (no Can wake, #2706).
// A member can leave. The answer is useChatPeople's (chat/useChatPeople.ts), read once for the header, transcript and composer. LaunchPad's
// DialogTrigger, Popover, Switch, Menu, Modal, ComboBox, Checkbox and Alert; the avatar (PersonAv) is PersonAvatar's
// `plain` look in a hand-rolled ring: their Slack photo, else their initials on their hue.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, AlertText, Button, ButtonGroup, Checkbox, ComboBox, Dialog, DialogTrigger, Group, Heading, IconButton, Input, Label,
  ListBox, ListBoxItem, Menu, MenuItem, MenuTrigger, Modal, ModalOverlay, Popover, Switch, Text, Tooltip, TooltipTrigger,
} from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import { PersonAvatar } from '../../components/PersonAvatar';
import { chatPeopleApi, type ChatMemberView, type ChatPeopleAnswer, type PersonMatch } from '../../services/api';
import { useAuth } from '../../contexts/AuthContext';
import { usePeopleSuggestions } from '../../hooks/usePeopleSuggestions';
import { browserStorage, rememberPerson } from '../../utils/recentPeople';
import {
  chatPeopleIn, facepileLabel, firstName, inviteButtonLabel, inviteRefusalText, memberSub, peopleErrorCode, peopleErrorText,
  peopleHead, personHue, personInitials, sameEmail, typedInvitees,
} from '../../chat/chatPeople';
import { useChatPeopleContext, type ChatPeopleState } from '../../chat/useChatPeople';
import { dropChatMembership } from '../../chat/chatMemberships';
import { useNavigate } from 'react-router-dom';
import { emptyHint } from '../../previewLinks/TeammatePicker';
import { chatHref } from '../../chat/simpleChat';
import { useProjects } from '../../contexts/ProjectContext';
import { FocusLine, InviteWays, SummaryFocusField, SummaryReview, SummaryWriting, withWhom, type InviteWay } from './InviteFromSummary';
import './multiplayer.css';

/** A row of the invite list: someone found, or the typed addresses to invite as they are. */
type InviteOption = { id: string; person: PersonMatch } | { id: string; add: string[] };
const ADD_KEY = 'add:';
/** The most one invite takes (backend routes/chatMembers.ts MAX_INVITE_EMAILS): more and it refuses them all. */
export const MAX_INVITES = 20;

/**
 * A person's avatar: their Slack photo (PersonAvatar), else their initials on their own hue, with a
 * green dot when they have the chat open. The ring is hand-rolled because LaunchPad's InitialsAvatar draws
 * nothing behind the letters in termag's theme and has no place for the dot; PersonAvatar's `plain` look
 * draws the photo or the letters inside it.
 */
export function PersonAv({ userId, name, size = 'small', here }: { userId: string; name: string; size?: 'small' | 'medium'; here?: boolean }) {
  return (
    <span className="mpc-av" data-size={size} style={{ ['--mpc-hue' as string]: personHue(userId) }} aria-hidden="true">
      <PersonAvatar userId={userId} look="plain" className="mpc-av-face" initials={personInitials(name)} />
      {here && <span className="mpc-av-here" />}
    </span>
  );
}

/** What the header calls the box the chat runs on, for the viewer. */
export function boxWords(people: ChatPeopleAnswer, viewerId: string | undefined, fallback?: string | null): string {
  const name = people.owner.boxName ?? fallback ?? null;
  if (people.owner.id === viewerId) return name ?? 'your box';
  return name ? `${firstName(people.owner.name)}'s ${name}` : `${firstName(people.owner.name)}'s box`;
}

/** The facepile and Invite, at the end of the header's title row. Nothing without the flag or a people route. */
export function ChatPeopleControls({ title, boxName }: { title: string; boxName?: string | null }) {
  const state = useChatPeopleContext();
  const { user } = useAuth();
  const [inviting, setInviting] = useState(false);
  const [open, setOpen] = useState(false);
  if (!state?.people) return null;
  const people = state.people;
  const owner = people.you.role === 'owner';
  const shown = chatPeopleIn(people);
  return (
    <span className="mpc-controls">
      <DialogTrigger isOpen={open} onOpenChange={setOpen}>
        <TooltipTrigger delay={300}>
          <Button variant="minimal" size="small" className="mpc-pile" data-active={open || undefined}
            aria-label={`${shown.length} ${shown.length === 1 ? 'person' : 'people'} in this chat: ${facepileLabel(shown)}`}>
            {shown.slice(0, 4).map(p => <PersonAv key={p.userId} userId={p.userId} name={p.name} here={p.here} />)}
            <span className="mpc-pile-n">{shown.length}</span>
          </Button>
          <Tooltip className={LP_THEME}>{facepileLabel(shown)}</Tooltip>
        </TooltipTrigger>
        <Popover className={`${LP_THEME} mpc-people-pop`} placement="bottom end">
          <Dialog aria-label="People in this chat" className="mpc-people-dialog">
            <PeoplePanel state={state} viewerId={user?.id} boxName={boxName}
              onInvite={owner ? () => { setOpen(false); setInviting(true); } : undefined} />
          </Dialog>
        </Popover>
      </DialogTrigger>
      {owner && (
        <Button variant="default" size="small" className="mpc-invite-btn" onPress={() => setInviting(true)}>
          <Icon name="person-add" size="small" aria-hidden="true" />Invite
        </Button>
      )}
      {inviting && (
        <InviteDialog projectId={state.projectId} workstream={state.workstream} title={title}
          boxName={people.owner.boxName ?? boxName ?? null} fullAccess={people.fullAccess}
          onClose={() => setInviting(false)} onInvited={() => state.reload()} />
      )}
    </span>
  );
}

type Busy = { memberId: string; what: 'approve' | 'remove' } | null;

export function PeoplePanel({ state, viewerId, boxName, onInvite }: {
  state: ChatPeopleState; viewerId: string | undefined; boxName?: string | null;
  /** The owner's Invite people…, which closes the popover and opens the dialog. */
  onInvite?: () => void;
}) {
  const navigate = useNavigate();
  const people = state.people!;
  const owner = people.you.role === 'owner';
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState('');
  const head = peopleHead(people);

  const setCanApprove = (m: ChatMemberView, on: boolean) => {
    setBusy({ memberId: m.memberId, what: 'approve' });
    setError('');
    state.patch(a => ({ ...a, members: a.members.map(x => (x.memberId === m.memberId ? { ...x, canApprove: on } : x)) }));
    chatPeopleApi.setSwitches(state.projectId, m.memberId, { canApprove: on })
      .catch(err => { setError(peopleErrorText(err, "Couldn't change that")); })
      .finally(() => { setBusy(null); state.reload(); });
  };
  const remove = (m: ChatMemberView) => {
    setBusy({ memberId: m.memberId, what: 'remove' });
    setError('');
    chatPeopleApi.remove(state.projectId, m.memberId)
      .then(() => state.patch(a => ({ ...a, members: a.members.filter(x => x.memberId !== m.memberId) })))
      .catch(err => { setError(peopleErrorText(err, m.status === 'invited' ? "Couldn't withdraw the invite" : "Couldn't remove them")); })
      .finally(() => { setBusy(null); state.reload(); });
  };
  const leave = () => {
    if (people.you.role !== 'member') return;
    const memberId = people.you.memberId;
    setBusy({ memberId, what: 'remove' });
    chatPeopleApi.remove(state.projectId, memberId)
      // Gone from Shared with me at once, as left (not removed), and back to the person's own sessions.
      .then(() => { dropChatMembership(state.projectId, state.workstream); navigate('/', { replace: true }); })
      .catch(err => { setError(peopleErrorText(err, "Couldn't leave the chat")); setBusy(null); });
  };

  const ownerBox = boxWords(people, viewerId, boxName);
  return (
    <div className="mpc-people">
      <div className="mpc-people-head">
        <Heading slot="title" level={3} className="mpc-people-title">{head.count} {head.count === 1 ? 'person' : 'people'}</Heading>
        {head.here > 0 && <span className="mpc-muted">· {head.here} here now</span>}
      </div>
      {error && <Alert status="error" className="mpc-people-error">{error}</Alert>}
      <ul className="mpc-people-list">
        <li className="mpc-person">
          <PersonAv userId={people.owner.id} name={people.owner.name} size="medium" here={people.owner.here} />
          <span className="mpc-person-text">
            <span className="mpc-person-name">{people.owner.name}</span>
            <span className="mpc-person-sub">{people.owner.id === viewerId ? 'Owner · you' : people.owner.typing ? 'Owner · typing' : people.owner.here ? 'Owner · here now' : 'Owner'}</span>
          </span>
        </li>
        {people.members.map(m => {
          const self = m.userId === viewerId;
          const removing = busy?.memberId === m.memberId && busy.what === 'remove';
          return (
            <li key={m.memberId} className="mpc-person" data-status={m.status}>
              <PersonAv userId={m.userId} name={m.name} size="medium" here={m.here} />
              <span className="mpc-person-text">
                <span className="mpc-person-name">{m.name}{self ? ' (you)' : ''}</span>
                <span className="mpc-person-sub">{memberSub(m)}</span>
                {owner && (
                  <span className="mpc-perms">
                    <Switch className="mpc-perm" isSelected={m.canApprove === true} isDisabled={busy != null}
                      onChange={v => setCanApprove(m, v)} aria-label={`${firstName(m.name)} can approve`}>Can approve</Switch>
                  </span>
                )}
              </span>
              {owner && m.status === 'invited' && (
                <Button size="small" variant="minimal" isPending={removing} isDisabled={busy != null && !removing} onPress={() => remove(m)}>Withdraw</Button>
              )}
              {owner && m.status === 'joined' && (
                <MenuTrigger>
                  <IconButton icon="more-horiz" variant="minimal" size="small" aria-label={`${firstName(m.name)}'s options`} isDisabled={busy != null} />
                  <Popover placement="bottom end" className={`${LP_THEME} chat-menu-popover mpc-person-menu`}>
                    <Menu aria-label={`${firstName(m.name)}'s options`} onAction={key => { if (key === 'remove') remove(m); }}>
                      <MenuItem id="remove" textValue="Remove from chat" className="mpc-remove-item">
                        <Icon name="person-remove" size="medium" aria-hidden="true" />
                        <Text slot="label">Remove from chat</Text>
                        <Text slot="description">{firstName(m.name)} can't open this chat from now on. Their messages stay, with their name.</Text>
                      </MenuItem>
                    </Menu>
                  </Popover>
                </MenuTrigger>
              )}
              {!owner && self && m.status === 'joined' && (
                <Button size="small" variant="minimal" isPending={removing} onPress={leave}>Leave</Button>
              )}
            </li>
          );
        })}
        {people.shares.filter(s => !people.members.some(m => m.userId === s.userId)).map(s => (
          <li key={s.userId} className="mpc-person" data-status="share">
            <PersonAv userId={s.userId} name={s.name} size="medium" here={s.here} />
            <span className="mpc-person-text">
              <span className="mpc-person-name">{s.name}{s.userId === viewerId ? ' (you)' : ''}</span>
              <span className="mpc-person-sub">{s.typing ? 'Typing · ' : s.here ? 'Here now · ' : ''}Via project share{owner ? ': remove them in Project settings' : ''}</span>
            </span>
          </li>
        ))}
      </ul>
      <div className="mpc-people-foot">
        {onInvite && <Button size="small" variant="default" onPress={onInvite}><Icon name="person-add" size="small" aria-hidden="true" />Invite people…</Button>}
        <span className="mpc-muted mpc-tiny">Every turn runs on {ownerBox} as {people.owner.id === viewerId ? 'you' : firstName(people.owner.name)}</span>
      </div>
    </div>
  );
}

interface Picked { email: string; name: string }

/**
 * Invite people to one chat (mock screen 1). People come from GET /api/users/search, as Share sessions…
 * finds them, but only those chat-multiplayer-enabled is on for (`for=chat-invite`, recent people too); any
 * address can be typed, and the server refuses one it is off for (`not-enabled`). On a Full access chat, Invite stays off until the owner ticks the
 * confirm, and the server refuses without it (`fullAccessAck`).
 *
 * Or start a new chat from a summary (InviteFromSummary.tsx): the owner may steer it, termag writes it on
 * their box (never a turn here), they read and edit it, and Start chat makes the new chat with these people in it.
 */
export function InviteDialog({ projectId, workstream, title, boxName, fullAccess, onClose, onInvited }: {
  projectId: string; workstream: string; title: string; boxName: string | null; fullAccess: boolean;
  onClose: () => void;
  /** Some were invited: People reads again. */
  onInvited: () => void;
}) {
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<Picked[]>([]);
  const [ack, setAck] = useState(false);
  const [needsAck, setNeedsAck] = useState(fullAccess);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refused, setRefused] = useState<string[]>([]);
  // A new chat from a summary: the way picked, the step it's on, the steer, and what the owner will start it with.
  const [way, setWay] = useState<InviteWay>('chat');
  const [step, setStep] = useState<'pick' | 'writing' | 'review'>('pick');
  const [focus, setFocus] = useState('');
  const [summary, setSummary] = useState('');
  const [newTitle, setNewTitle] = useState('');
  // A new chat the start made but couldn't finish (its first message may still run, or its invite failed): open it, never make another.
  const [kept, setKept] = useState<string | null>(null);
  // The summary call that's out: one Back or a second Write supersedes, so a late answer lands nowhere.
  const navigate = useNavigate();
  const { reloadProjects } = useProjects();
  // Only people multiplayer is on for: anyone else couldn't open the chat.
  const { people, refreshRecent } = usePeopleSuggestions(query, 'chat-invite');
  // Whether the key going down is Escape: its commit drops the text rather than adding it (TeammatePicker's guard).
  const escaping = useRef(false);
  const [listOpen, setListOpen] = useState(false);
  const typed = typedInvitees(query);
  // People found, then the typed addresses as they are when nobody found is one of them (TeammatePicker's list).
  const options = useMemo((): InviteOption[] => {
    const has = (e: string) => picked.some(x => x.email.toLowerCase() === e.toLowerCase());
    const out: InviteOption[] = people.filter(p => !has(p.email)).map(p => ({ id: p.email, person: p }));
    // A typed address offers its own row unless a person found has exactly it: one differing only by casing is another account.
    const fresh = (typed ?? []).filter(e => !has(e) && !out.some(o => 'person' in o && o.person.email === e));
    if (fresh.length) out.unshift({ id: `${ADD_KEY}${fresh.join(',')}`, add: fresh });
    return out;
  }, [people, picked, typed?.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  const add = (p: Picked) => {
    const email = p.email.trim();
    if (!email || picked.some(x => x.email.toLowerCase() === email.toLowerCase())) { setQuery(''); return; }
    setPicked(cur => [...cur, { email, name: p.name || email }]);
    setQuery('');
  };
  const addAll = (list: Picked[]) => {
    const next = [...picked];
    for (const p of list) if (p.email && !next.some(x => x.email.toLowerCase() === p.email.toLowerCase())) next.push(p);
    setPicked(next);
    setQuery('');
  };
  const pickKey = (key: React.Key | null) => {
    if (key == null) {
      // React Aria commits the text with nothing picked (Enter with no row highlighted, blur, Escape): full addresses go in
      // as typed, with a name the list has for one; Escape and anything else drop it.
      const cancelled = escaping.current;
      escaping.current = false;
      if (!cancelled && typed) addAll(typed.map(email => ({ email, name: people.find(p => p.email === email)?.displayName || email })));
      else setQuery('');
      return;
    }
    const o = options.find(x => x.id === String(key));
    if (!o) return;
    if ('person' in o) add({ email: o.person.email, name: o.person.displayName || o.person.email });
    else addAll(o.add.map(email => ({ email, name: email })));
  };

  const tooMany = picked.length > MAX_INVITES;
  const invite = () => {
    if (!picked.length || tooMany || (needsAck && !ack)) return;
    setBusy(true);
    setError('');
    setRefused([]);
    chatPeopleApi.invite(projectId, workstream, picked.map(p => p.email), needsAck && ack)
      .then(r => {
        for (const p of picked) if (!r.refused.some(x => sameEmail(x.email, p.email))) rememberPerson(browserStorage(), { email: p.email, displayName: p.name !== p.email ? p.name : undefined });
        if (r.invited.length) onInvited();
        if (!r.refused.length) { onClose(); return; }
        setRefused(r.refused.map(x => inviteRefusalText(x.email, x.code)));
        setPicked(cur => cur.filter(p => r.refused.some(x => sameEmail(x.email, p.email))));
      })
      .catch(err => {
        // The chat went to Full access while the dialog was open: ask for the confirm now.
        if (peopleErrorCode(err) === 'full-access-ack') { setNeedsAck(true); setAck(false); }
        setError(peopleErrorText(err, "Couldn't send the invites"));
      })
      .finally(() => setBusy(false));
  };

  const names = picked.map(p => p.name);
  // The focus the draft in review was written for: Back, then Write summary with the same focus, returns to that
  // draft and the owner's edits in it; only Rewrite, or a new focus, writes another.
  const writtenFor = useRef<string | null>(null);
  // Whether the owner typed the new chat's name: then a later summary keeps it.
  const nameTyped = useRef(false);
  // The box writes one summary per chat at a time (summary-busy), so this dialog keeps at most one call out. Back
  // leaves it running: coming back with the same focus waits on it rather than asking again, and a new focus is
  // asked for once it ends. `wanted` is the focus the writing step waits for (null when nobody waits).
  const inflight = useRef<string | null>(null);
  const wanted = useRef<string | null>(null);
  const stepNow = useRef(step);
  stepNow.current = step;
  // Closed, nobody waits for any summary: a focus queued behind the one out is never asked for once the dialog is gone,
  // so the next dialog's Write summary isn't refused as summary-busy (Bugbot, #2799).
  useEffect(() => () => { wanted.current = null; }, []);
  const ask = (f: string) => {
    inflight.current = f;
    const next = () => { inflight.current = null; if (wanted.current != null && wanted.current !== f && stepNow.current === 'writing') ask(wanted.current); };
    chatPeopleApi.summary(projectId, workstream, f)
      .then(r => {
        // Nobody waits for it (the owner went Back, or asked for another focus): it never replaces the draft in review
        // and the owner's edits to it (Bugbot and Devin, #2799).
        if (wanted.current !== f || stepNow.current !== 'writing') { next(); return; }
        writtenFor.current = f;
        setSummary(r.summary);
        // The summary's suggested name, unless the owner named the chat themselves. Never the source's title: the
        // people invited see the new chat's name, and the source is private from them (Bugbot, #2799).
        if (!nameTyped.current) setNewTitle(r.title ?? '');
        inflight.current = null; wanted.current = null; setStep('review');
      })
      .catch(err => {
        if (wanted.current === f && stepNow.current === 'writing') {
          inflight.current = null; wanted.current = null;
          setError(peopleErrorText(err, "Couldn't write the summary"));
          setStep('pick');
          return;
        }
        next();
      });
  };
  const write = (fresh = false) => {
    if (!picked.length || tooMany) return;
    const f = focus.trim();
    // The draft for this focus, edits and all, even while an abandoned Rewrite is still out (its answer is dropped).
    if (!fresh && summary && writtenFor.current === f) { wanted.current = null; setError(''); setRefused([]); setStep('review'); return; }
    wanted.current = f;
    stepNow.current = 'writing';
    setStep('writing');
    setError('');
    setRefused([]);
    // One out already: the same focus is its answer; another is asked for when it ends (ask's next).
    if (inflight.current == null) ask(f);
  };
  const back = () => { wanted.current = null; setError(''); setRefused([]); setStep('pick'); };
  const startChat = () => {
    if (!picked.length || tooMany || !summary.trim() || (needsAck && !ack)) return;
    setBusy(true);
    setError('');
    setRefused([]);
    chatPeopleApi.fromSummary(projectId, { workstream, title: newTitle.trim(), summary: summary.trim(), emails: picked.map(p => p.email), fullAccessAck: needsAck && ack })
      .then(r => {
        for (const p of picked) if (!r.refused.some(x => sameEmail(x.email, p.email))) rememberPerson(browserStorage(), { email: p.email, displayName: p.name !== p.email ? p.name : undefined });
        // The new chat opens at once (the rule: the transition, never a wait on a button), and the sidebar learns of it.
        void reloadProjects().catch(() => {});
        // Someone named who couldn't be invited is said first, here: the chat is made, so the button now opens it.
        if (r.refused.length) {
          setRefused(r.refused.map(x => inviteRefusalText(x.email, x.code)));
          setKept(r.workstream);
          return;
        }
        onClose();
        navigate(chatHref(projectId, r.workstream));
      })
      .catch(err => {
        if (peopleErrorCode(err) === 'full-access-ack') { setNeedsAck(true); setAck(false); }
        const data = (err as { response?: { data?: { refused?: Array<{ email: string; code: string }>; workstream?: unknown } } })?.response?.data;
        if (typeof data?.workstream === 'string' && data.workstream) { setKept(data.workstream); void reloadProjects().catch(() => {}); }
        const list = data?.refused;
        if (Array.isArray(list) && list.length) setRefused(list.map(x => inviteRefusalText(x.email, x.code)));
        setError(peopleErrorText(err, "Couldn't start the chat"));
      })
      .finally(() => setBusy(false));
  };
  const box = boxName ?? 'your box';
  const ackAlert = needsAck && (
    <Alert status="warning" className="mpc-warn">
      <AlertText>
        {way === 'summary'
          ? <Text elementType="p"><b>This chat has Full access.</b> The new chat starts on it too: {withWhom(names)}'s messages run on {box} as you, and the agent runs commands without asking.</Text>
          : <Text elementType="p"><b>This chat has Full access.</b> Their messages run on {box} as you, with your Claude login and spend, and the agent runs commands without asking. Whatever you could have it do, they can too.</Text>}
      </AlertText>
      <Checkbox className="mpc-ack" isSelected={ack} onChange={setAck} isDisabled={busy}>I understand: they can have the agent run anything on {box} as me</Checkbox>
    </Alert>
  );
  const notices = (
    <>
      {refused.length > 0 && (
        <Alert status="info" className="mpc-refused">
          <AlertText>{refused.map(t => <Text key={t} elementType="p">{t}</Text>)}</AlertText>
        </Alert>
      )}
      {error && <Alert status="error" className="mpc-refused">{error}</Alert>}
    </>
  );

  if (step !== 'pick') {
    return (
      <ModalOverlay isOpen isDismissable={step === 'writing'} onOpenChange={o => { if (!o && !busy) onClose(); }} className={LP_THEME}>
        <Modal size="medium" className="mpc-invite">
          <Dialog className="mpc-invite-dialog" aria-label={`New chat with ${withWhom(names)}`}>
            <Heading slot="title" level={2} size="medium">New chat with {withWhom(names)}</Heading>
            <Text elementType="p" slot="subtitle" className="mpc-invite-sub">{kept ? `The new chat has started from this summary. “${title}” stays private to you.` : `From “${title}”. Nothing is shared until you start the chat.`}</Text>
            {step === 'writing' ? (
              <>
                <FocusLine focus={focus.trim()} />
                <SummaryWriting boxName={box} />
              </>
            ) : (
              <SummaryReview title={newTitle} onTitle={t => { nameTyped.current = true; setNewTitle(t); }} summary={summary} onSummary={setSummary} who={withWhom(names.map(firstName))}
                focus={focus.trim()} onRewrite={kept ? undefined : () => write(true)} isDisabled={busy || !!kept} />
            )}
            {step === 'review' && ackAlert}
            {notices}
            <ButtonGroup className="mpc-invite-actions">
              {step === 'review' && !kept && <span className="ifs-private">“{title}” stays private to you.</span>}
              {kept ? (
                <Button variant="primary" onPress={() => { onClose(); navigate(chatHref(projectId, kept)); }}>Open the new chat</Button>
              ) : (
                <>
                  <Button variant="minimal" onPress={back} isDisabled={busy}>Back</Button>
                  <Button variant="primary" isPending={busy} isDisabled={step !== 'review' || !summary.trim() || (needsAck && !ack)} onPress={startChat}>Start chat</Button>
                </>
              )}
            </ButtonGroup>
          </Dialog>
        </Modal>
      </ModalOverlay>
    );
  }

  return (
    <ModalOverlay isOpen isDismissable={!busy} onOpenChange={o => { if (!o && !busy) onClose(); }} className={LP_THEME}>
      <Modal size="medium" className="mpc-invite">
        <Dialog className="mpc-invite-dialog" aria-label={`Invite people to ${title}`}>
          <Heading slot="title" level={2} size="medium">Invite people to “{title}”</Heading>
          <Text elementType="p" slot="subtitle" className="mpc-invite-sub">
            Only people you invite can open this chat. Your other sessions, terminals and files stay yours.
          </Text>
          {/* As TeammatePicker has it: open while focused, since React Aria builds controlled items a render late and an empty
              list wouldn't open as results came in; and in a Group, so the list is placed under the field (Devin, #2679). */}
          {/* An Escape that closes the suggestions stops there: the modal would take it too and close the dialog (Bugbot, #2705). */}
          <div className="mpc-invite-wrap" onKeyDownCapture={e => { escaping.current = e.key === 'Escape'; }} onKeyUpCapture={() => { escaping.current = false; }}
            onKeyDown={e => { if (e.key === 'Escape' && listOpen) e.stopPropagation(); }}>
            <ComboBox<InviteOption> className="mpc-invite-field" inputValue={query} onInputChange={setQuery} selectedKey={null} onSelectionChange={pickKey}
              items={options} menuTrigger="focus" allowsEmptyCollection onOpenChange={o => { setListOpen(o); if (o) refreshRecent(); }} aria-label="Name or email" isDisabled={busy}>
              <Label>Name or email</Label>
              <Group className="mpc-invite-group">
                {/* Not autoFocus: focus opens the list (menuTrigger="focus"), and opened during the dialog's scale-in it stays placed
                    where the field was mid-animation. TeammatePicker doesn't autofocus either. */}
                <Input placeholder="Add someone from the flag source" spellCheck={false} />
              </Group>
              <Popover className={`${LP_THEME} mpc-invite-suggest`} placement="bottom start" maxHeight={260}>
                <ListBox<InviteOption> renderEmptyState={() => <Text className="mpc-muted mpc-tiny mpc-suggest-empty">{emptyHint(query)}</Text>}>
                  {o => 'person' in o ? (
                    <ListBoxItem id={o.id} textValue={o.person.displayName || o.person.email} className="mpc-suggest">
                      <span className="mpc-suggest-name">{o.person.displayName || o.person.email}</span>
                      {o.person.displayName && <span className="mpc-muted">{o.person.email}</span>}
                    </ListBoxItem>
                  ) : (
                    <ListBoxItem id={o.id} textValue={`Add ${o.add.join(', ')}`} className="mpc-suggest">
                      <span className="mpc-suggest-name">Add {o.add.join(', ')}</span>
                    </ListBoxItem>
                  )}
                </ListBox>
              </Popover>
            </ComboBox>
          </div>
          {picked.length > 0 && (
            <ul className="mpc-chips" aria-label="People to invite">
              {picked.map(p => (
                <li key={p.email}>
                  <span className="mpc-chip-name" title={p.email}>{p.name}</span>
                  <IconButton icon="cancel" variant="minimal" size="small" aria-label={`Don't invite ${p.name}`} isDisabled={busy}
                    onPress={() => setPicked(cur => cur.filter(x => x.email !== p.email))} />
                </li>
              ))}
            </ul>
          )}
          <InviteWays way={way} onChange={w => { setWay(w); setError(''); setRefused([]); }} isDisabled={busy} />
          {way === 'summary' && <SummaryFocusField value={focus} onChange={setFocus} isDisabled={busy} />}
          {way === 'chat' ? (
            <div className="mpc-can" role="group" aria-label="What they can do">
              <div><span className="mpc-can-h">They can</span>see the whole chat, prompt the agent, stop a turn</div>
              <div><span className="mpc-can-h">Approvals</span>only you, until you turn on Can approve for someone in People</div>
              <div><span className="mpc-can-h">Only you</span>change the model or access, invite and remove</div>
            </div>
          ) : (
            <div className="mpc-can" role="group" aria-label="What they can do">
              <div><span className="mpc-can-h">They can</span>see the new chat and its summary, prompt the agent, stop a turn</div>
              <div><span className="mpc-can-h">They can't</span>see this chat, or anything in it you leave out</div>
            </div>
          )}
          {/* Every member's message runs as the owner, until a send can carry its own sender's tokens (12-08). */}
          <p className="mpc-runs-as">{way === 'chat'
            ? 'People you invite run this chat as you: your box, GitHub and model spend.'
            : `The new chat runs on ${box} as you, in the same checkout: your box, GitHub and model spend.`}</p>
          {way === 'chat' && ackAlert}
          {notices}
          {tooMany && <Alert status="warning" className="mpc-refused">{`You can invite up to ${MAX_INVITES} people at a time. Take ${picked.length - MAX_INVITES} off to send these.`}</Alert>}
          <ButtonGroup className="mpc-invite-actions">
            <Button variant="minimal" onPress={onClose} isDisabled={busy}>Cancel</Button>
            {way === 'chat'
              ? <Button variant="primary" isPending={busy} isDisabled={!picked.length || tooMany || (needsAck && !ack)} onPress={invite}>{inviteButtonLabel(picked.length)}</Button>
              : <Button variant="primary" isDisabled={!picked.length || tooMany} onPress={() => write()}>{summary && writtenFor.current === focus.trim() ? 'Review summary' : 'Write summary'}</Button>}
          </ButtonGroup>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
