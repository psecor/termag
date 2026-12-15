import React, { useState } from 'react';
import { Button, ButtonGroup, Dialog, Heading, Link as LpLink, Modal, ModalOverlay, Text } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { Markdown } from '../../chat/Markdown';
import { handoffBody, handoffSummary, type HandoffTurn } from '../../chat/handoff';
import { REPLAY_BLOCK_CLASS } from '../../observability';
import type { ChatItem } from '../../chat/sdkChat';

/**
 * A handoff's write turn in the transcript (agent/chat-handoff.js): its prompt is the box's own request, so
 * it is a line, not the person's words; its answer is the handoff, drawn as a card that opens in full.
 */
export function HandoffRequestLine({ writing, failed = false }: { writing: boolean; failed?: boolean }) {
  return (
    <div className="sdk-divider" data-variant="handoff" data-failed={failed || undefined} role="status">
      <span className="sdk-divider-label">{writing ? 'Writing a handoff for the next turn…' : failed ? 'Handoff not finished' : 'Wrote a handoff'}</span>
    </div>
  );
}

/**
 * The write turn's reply: its last text is the handoff, as the box keeps it (the turn's result); tool runs and earlier
 * text are left out. A turn that ended without its clear (stopped, failed) wrote none: it says so, and its draft is not
 * offered as a handoff (Devin, #2323).
 */
export function HandoffCard({ items, turn, streaming }: { items: readonly ChatItem[]; turn: HandoffTurn; streaming: boolean }) {
  const [open, setOpen] = useState(false);
  const { request } = turn;
  const body = handoffBody(items);
  if (turn.failed || (!body && !streaming)) return <div className="sdk-note chat-handoff-none">The handoff didn't finish, so the context stays as it was.</div>;
  if (!body) return null;
  const s = handoffSummary(body);
  const rows: Array<[string, string | null]> = [['Goal', s.goal], ['State', s.state], ['Next', s.next]];
  return (
    <div className={`chat-handoff-card ${LP_THEME}`} data-streaming={streaming || undefined}>
      <div className="chat-handoff-card-top">
        <span className="chat-handoff-card-title">Handoff</span>
        <Button variant="default" size="small" className="chat-handoff-open" isDisabled={streaming} onPress={() => setOpen(true)}>Open</Button>
      </div>
      <dl className="chat-handoff-card-rows">
        {rows.filter(([, v]) => v).map(([k, v]) => (
          <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>
        ))}
      </dl>
      {request.note && <div className="chat-handoff-card-note">Your note: {request.note}</div>}
      {open && (
        <ModalOverlay isOpen isDismissable onOpenChange={o => { if (!o) setOpen(false); }} className={LP_THEME}>
          {/* The chat's own words, out of Session Replay as the transcript is (observability.ts, Devin #2323). */}
          <Modal size="large" className={`chat-handoff-full ${REPLAY_BLOCK_CLASS}`}>
            <Dialog className="chat-handoff-full-dialog" aria-label="Handoff">
              <Heading slot="title" level={2} size="medium">Handoff</Heading>
              {request.note && <Text elementType="p" slot="subtitle">Your note: {request.note}</Text>}
              <div className="chat-handoff-full-body"><Markdown text={body} streaming={false} /></div>
              <ButtonGroup className="chat-handoff-buttons">
                <Button variant="primary" autoFocus onPress={() => setOpen(false)}>Close</Button>
              </ButtonGroup>
            </Dialog>
          </Modal>
        </ModalOverlay>
      )}
    </div>
  );
}

/** A Restart's other session, as the chat's answer names it: its workstream and its title. */
export interface HandoffPeer { workstream: string; title: string | null }

/**
 * A Restart's continuation, at the top of its transcript: the session it continues, and the handoff it
 * started from (the box's `handoffFrom`), openable in full. Before the handoff is written, it says it waits for it.
 */
export function HandoffStartCard({ continues, handoff, waiting = true, onOpenSource }: {
  continues: HandoffPeer | null;
  handoff: { id: string; body?: string; failed?: true; from: { workstream: string } } | null;
  /** Nothing in the transcript yet: a session that has turns but no record of its handoff waits for none. */
  waiting?: boolean;
  onOpenSource: (() => void) | null;
}) {
  const [open, setOpen] = useState(false);
  const name = continues?.title || continues?.workstream || handoff?.from.workstream || 'another session';
  // LaunchPad's Link (Devin, #2340), in the theme, pressed like any of the simple UI's links.
  const from = onOpenSource ? <LpLink className={`chat-handoff-from-link ${LP_THEME}`} onPress={onOpenSource}>{name}</LpLink> : <b>{name}</b>;
  if (!handoff) {
    return <div className="sdk-divider" data-variant="handoff" role="status"><span className="sdk-divider-label">Continues {from}{waiting ? ' · waiting for its handoff…' : ''}</span></div>;
  }
  // Its write turn wrote none (failed or stopped): nothing to start from, said once (Bugbot, #2339).
  if (handoff.failed || handoff.body == null) {
    return <div className="sdk-divider" data-variant="handoff" data-failed="" role="status"><span className="sdk-divider-label">Continues {from} · its handoff didn't finish, so this session has nothing to start from</span></div>;
  }
  const body = handoff.body;
  const s = handoffSummary(body);
  const rows: Array<[string, string | null]> = [['Goal', s.goal], ['State', s.state], ['Next', s.next]];
  return (
    <>
      <div className="sdk-divider" data-variant="handoff"><span className="sdk-divider-label">Continues {from}</span></div>
      <div className={`chat-handoff-card ${LP_THEME}`}>
        <div className="chat-handoff-card-top">
          <span className="chat-handoff-card-title">Handoff</span>
          <Button variant="default" size="small" className="chat-handoff-open" onPress={() => setOpen(true)}>Open</Button>
        </div>
        <dl className="chat-handoff-card-rows">
          {rows.filter(([, v]) => v).map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}
        </dl>
        {open && (
          <ModalOverlay isOpen isDismissable onOpenChange={o => { if (!o) setOpen(false); }} className={LP_THEME}>
            <Modal size="large" className={`chat-handoff-full ${REPLAY_BLOCK_CLASS}`}>
              <Dialog className="chat-handoff-full-dialog" aria-label="Handoff">
                <Heading slot="title" level={2} size="medium">Handoff</Heading>
                <Text elementType="p" slot="subtitle">From {name}</Text>
                <div className="chat-handoff-full-body"><Markdown text={body} streaming={false} /></div>
                <ButtonGroup className="chat-handoff-buttons"><Button variant="primary" autoFocus onPress={() => setOpen(false)}>Close</Button></ButtonGroup>
              </Dialog>
            </Modal>
          </ModalOverlay>
        )}
      </div>
    </>
  );
}

/**
 * A Restart's source: kept to read, its composer replaced by where the work went, with Send here anyway one
 * click away, so two agents don't carry on the same work by accident.
 */
export function HandedOffNote({ to, onOpen, onSendAnyway }: { to: HandoffPeer; onOpen: () => void; onSendAnyway: () => void }) {
  const name = to.title || to.workstream;
  return (
    <div className={`chat-handed-off ${LP_THEME}`} role="status">
      <div className="chat-handed-off-text">
        <b>This session continues in {name}.</b>
        <div>It's kept to read. Carry on there, so two agents don't work on the same thing.</div>
      </div>
      <Button variant="minimal" size="small" onPress={onSendAnyway}>Send here anyway</Button>
      <Button variant="primary" size="small" className="chat-handed-off-open" onPress={onOpen}>Open the continuation</Button>
    </div>
  );
}
