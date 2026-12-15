// A Run now's session, opened at once (as asked): /automations/:id/runs/:runId, under
// automations-rework-enabled. Run now always wakes the box (backend scheduler.ts wakesBox), so the person lands here
// rather than waiting on the page: the automation's prompt, and the steps its run takes to come up (waking the box,
// its fresh branch with the notes from earlier runs, its agent starting: chat/automationRunSetup.ts). A message typed
// meanwhile is kept, and goes to the run's chat with it, through the first-message queue a new chat uses
// (chat/newChat.ts writeQueued), where the orchestrator holds it until the run is done (chatGate.ts). Once the run has
// its workstream this page hands over to that chat; one that ends first (skipped, failed) says why.
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button, ButtonGroup, Dialog, Heading, Modal, ModalOverlay, Text, TextArea } from '@launchpad-ui/components';
import { LP_THEME } from '../../../launchpad/theme';
import { automationsApi, type AutomationRunView } from '../../../services/api';
import { boxFeed } from '../../../services/boxFeed';
import { chatHref } from '../../../chat/simpleChat';
import { automationHref as automationPageHref } from '../../../chat/automationsView';
import { queueKey, writeQueued } from '../../../chat/newChat';
import { runEndedEarly, runSetupSteps } from '../../../chat/automationRunSetup';
import { SetupSteps } from '../../../chat/SetupSteps';
import type { AutomationDetailView } from '../../../chat/useAutomation';
import { ChatHistoryButton } from '../chatChrome';
import { ChatNavButtons } from '../ChatNavButtons';
import { ChatError } from '../TranscriptNotices';
import { ClockIcon } from './AutomationDetail';
import './automations.css';
import { PaneInboxBell } from '../InboxBell';

/** How often the page asks after its run while it comes up. */
export const RUN_START_POLL_MS = 2000;

export function runStartHref(automationProjectId: string, runId: string): string {
  return `/automations/${encodeURIComponent(automationProjectId)}/runs/${encodeURIComponent(runId)}`;
}

export function AutomationRunStartRoute() {
  const { id = '', runId = '' } = useParams();
  return <AutomationRunStart key={`${id}/${runId}`} id={id} runId={runId} />;
}

export function AutomationRunStart({ id, runId }: { id: string; runId: string }) {
  const navigate = useNavigate();
  const [detail, setDetail] = useState<AutomationDetailView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [leaving, setLeaving] = useState(false);
  // Its chat, when the typed message couldn't be kept for it (storage refused): the page stays, with the text.
  const [unkept, setUnkept] = useState<string | null>(null);
  const draftRef = useRef('');
  draftRef.current = draft;
  const boxes = useSyncExternalStore(boxFeed.subscribe, boxFeed.getSnapshot);
  const stopPolling = useRef<() => void>(() => {});

  useEffect(() => {
    let live = true;
    // Newest wins: a slower earlier answer never replaces a later one, and once the run has its workstream no answer
    // without it is applied, so the handoff can't be undone (Bugbot, #2321; as useAutomation does).
    let asked = 0;
    let applied = 0;
    const load = () => {
      const mine = ++asked;
      return automationsApi.get(id)
        .then(d => {
          if (!live || mine < applied) return;
          applied = mine;
          setDetail(prev => {
            const had = prev?.runs.find(r => r.id === runId)?.workstream;
            return had && !d.runs.find(r => r.id === runId)?.workstream ? prev : d;
          });
          setError(null);
        })
        .catch(() => { if (live && mine >= applied) setError('Could not load this run; trying again'); });
    };
    void load();
    const t = setInterval(() => { void load(); void boxFeed.reload(); }, RUN_START_POLL_MS);
    stopPolling.current = () => clearInterval(t);
    return () => { live = false; clearInterval(t); };
  }, [id, runId]);

  const run: AutomationRunView | null = detail?.runs.find(r => r.id === runId) ?? null;
  const instanceId = run?.instanceId ?? detail?.instanceId;
  const box = boxes.find(b => b.id === instanceId) ?? null;

  // The run has its workstream: its chat takes over, with what was typed here as its first message.
  useEffect(() => {
    if (!detail || !run?.workstream) return;
    const text = draftRef.current.trim();
    const href = chatHref(run.executionProjectId ?? detail.projectId, run.workstream);
    if (text) {
      let kept = false;
      try { kept = writeQueued(window.localStorage, queueKey(run.executionProjectId ?? detail.projectId, run.workstream), text); } catch { /* storage denied */ }
      // Not kept (the browser refused storage): stay, with the text, and say so (Devin, #2321).
      if (!kept) { stopPolling.current(); setUnkept(href); return; }
    }
    navigate(href, { replace: true });
  }, [detail, run?.workstream, navigate]);

  const startError = detail?.boxStartFailures?.count ? detail.boxStartFailures.lastError : null;
  const steps = runSetupSteps({ run, box, startError, agentName: detail?.chatProvider === 'codex-chat' ? 'Codex' : 'Claude' });
  const ended = run ? runEndedEarly(run) : null;
  // A run that ended before it began is a result: nothing more to ask after (Devin, #2321).
  useEffect(() => { if (ended) stopPolling.current(); }, [ended]);
  // Where Leave goes: the automation's page from this page's back, or the header's Back or Forward.
  const leaveTo = useRef<() => void>(() => {});
  const back = () => { leaveTo.current = () => { void navigate(pageHref); }; if (draft.trim()) setLeaving(true); else leaveTo.current(); };
  const guardNav = (go: () => void) => { if (!draft.trim()) { go(); return; } leaveTo.current = go; setLeaving(true); };
  const pageHref = automationPageHref(id);

  return (
    <div className={`chat-view ${LP_THEME}`}>
      <section className="chat-conv">
        <header className="chat-header">
          <ChatHistoryButton />
          <ChatNavButtons guard={guardNav} />
          <div className="chat-title">
            <span className="chat-glyph" aria-hidden="true"><ClockIcon size={14} /></span>
            <span className="chat-title-name">{detail?.projectName ?? 'Automation'}</span>
            <span className="chat-title-repo">Run now</span>
          </div>
          <div className="chat-header-actions"><PaneInboxBell /></div>
        </header>
        <div className="chat-auto-page chat-auto-run-start">
          <div className="chat-auto-card">
            {detail && <div className="sdk-user"><div className="sdk-user-bubble">{detail.prompt}</div><div className="sdk-user-note">Automation prompt</div></div>}
            <SetupSteps steps={steps} />
            {error && <ChatError text={error} />}
            {unkept && <p className="chat-auto-warn" role="alert">Couldn't keep your message for the run's chat. <Link to={unkept}>Open the run</Link> and send it there.</p>}
            {ended && draft.trim() && (
              // What was typed stays, so it isn't lost with the run that didn't start (Bugbot, #2321).
              <div className="chat-auto-run-start-composer">
                <p className="chat-auto-warn" role="status">Not sent: the run didn't start, so your message has nowhere to go. Copy it if you want it.</p>
                {/* Read-only: it's here to copy, so clearing it can't take the field away (Devin, #2321). */}
                <TextArea aria-label="Your message, not sent" value={draft} readOnly rows={2} />
              </div>
            )}
            {ended && <p><Link to={pageHref}>Back to {detail?.projectName ?? 'the automation'}</Link></p>}
            {!ended && (
              <form className="chat-auto-run-start-composer" onSubmit={e => e.preventDefault()}>
                <TextArea aria-label="Message this run" value={draft} onChange={e => setDraft(e.target.value)} rows={2}
                  placeholder="Type a message; it goes in once the run is done" />
                <Button variant="minimal" size="small" onPress={back}>Back to the automation</Button>
              </form>
            )}
          </div>
        </div>
      </section>
      {/* Leaving drops what was typed: it isn't kept until the run's chat exists (Devin, #2321). */}
      {leaving && (
        // LaunchPad's dialog, which keeps focus in it (Devin, #2321), as ArchivedRows.tsx's confirm does.
        <ModalOverlay isOpen isDismissable onOpenChange={o => { if (!o) setLeaving(false); }} className={LP_THEME}>
          <Modal size="small">
            <Dialog role="alertdialog">
              <Heading slot="title" level={2} size="medium">Leave without your message?</Heading>
              <Text elementType="p" slot="subtitle">It goes in only from here, once the run has started.</Text>
              <ButtonGroup>
                <Button variant="minimal" autoFocus onPress={() => setLeaving(false)}>Stay</Button>
                <Button variant="destructive" onPress={() => { setLeaving(false); leaveTo.current(); }}>Leave</Button>
              </ButtonGroup>
            </Dialog>
          </Modal>
        </ModalOverlay>
      )}
    </div>
  );
}
