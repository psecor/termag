// One automation in the simple UI, at /chat/automations/:id (the
// automation's or its project's id; behind simple-ui-automations-enabled and
// automations-enabled): its name and state, Run now, a ⋮ with Pause/Enable,
// Resume, Open in Lab and Archive, what it runs and when in words, the model
// its next run starts on (the owner changes it here, AutomationModelSelect.tsx),
// its incoming webhooks and their Events (IncomingWebhooks.tsx, EventsList.tsx),
// and its run history (RunHistory.tsx). Editing the schedule and prompt is the
// owner's action in chat (EditAutomationDialog.tsx). There is no list
// of automations: each is in its space's explorer, with the space's agents
// and files (or under No space), and its row there opens this page, with that
// explorer beside it in the side panel (ExplorerTree.tsx, ChatApp.tsx).
//
// The header, facts and actions come from the automation's detail fetch, or
// from the shared list until that answers or when it fails, so a failed
// detail or run-history load is an inline error beside the runs rather than
// a blank page. The route remounts this per id (AutomationDetailRoute) and
// useAutomation drops answers for an id no longer on screen, so a slow
// fetch or a reload after an action on the previous automation never
// overwrites this one.
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { boxFeed } from '../../../services/boxFeed';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '@launchpad-ui/components';
import { LP_THEME } from '../../../launchpad/theme';
import { automationsApi, type AutomationRunView } from '../../../services/api';
import { acceptsWebhookCalls, automationCostWords, automationState, errorText, isLiveRun, shownAutomation } from '../../../chat/automationsView';
import { useAutomation } from '../../../chat/useAutomation';
import { useAutomations, useAutomationsEnabled } from '../../../chat/useAutomations';
import { repoSlug } from '../../../chat/simpleChat';
import { recordLabOpened } from '../../../chat/labOpened';
import { agoLabel, boxStartFailuresLabel, occurrenceShort, RUN_STATE_LABEL, triggersWords, untilLabel } from '../../../utils/automationSchedule';
import { runNowRefusal } from '../../../utils/automationRunNow';
import { ConfirmDialog } from '../../../components/ConfirmDialog';
import type { MenuAction } from '../ContextMenu';
import { ChatHistoryButton, ChatMoreButton, SidePanelButton } from '../chatChrome';
import { ChatNavButtons } from '../ChatNavButtons';
import { ChatError } from '../TranscriptNotices';
import { automationModelBody, automationModelId } from '../../../utils/automationModel';
import { chatEffortLabel, chatModelLabel } from '../../../chat/composer';
import { AutomationModelSelect } from './AutomationModelSelect';
import { AutomationEffortSelect } from './AutomationEffortSelect';
import { EventsList } from './EventsList';
import { IncomingWebhooks } from './IncomingWebhooks';
import { RunHistory } from './RunHistory';
import { StateChip } from './StateChip';
import { EditAutomationDialog } from './EditAutomationDialog';
import { runStartHref } from './AutomationRunStart';
import { FLAGS, useFlag } from '../../../flags';
import './automations.css';
import { PaneInboxBell } from '../InboxBell';

export function ClockIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
      <circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 4.6V8l2.4 1.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** The Notes fact: where the notes its runs share are kept. */
const NOTES_FACT = { project: 'Project files', mine: 'My files', box: 'only on the box' } as const;

/** The Box fact: the box by name and whether it's up, then what waking means for this automation. */
export function boxFact(box: { name: string; status: string } | null, wakeBox: boolean): string {
  const name = box?.name ?? 'Its box';
  const asleep = box && ['stopped', 'hibernated', 'stopping', 'hibernating'].includes(box.status);
  const state = box ? (asleep ? ' · asleep' : box.status === 'ready' ? ' · up' : ` · ${box.status.replace(/-/g, ' ')}`) : '';
  return `${name}${state} · ${wakeBox ? 'wakes for each run' : 'skips runs while it sleeps'}`;
}

/** The route: one AutomationDetail per id, so nothing of the previous automation's page carries over. */
export function AutomationDetailRoute() {
  const { id = '' } = useParams();
  return <AutomationDetail key={id} id={id} />;
}

export function AutomationDetail({ id }: { id: string }) {
  const navigate = useNavigate();
  const enabled = useAutomationsEnabled();
  const { list, reload: reloadList } = useAutomations();
  const { detail, error: loadError, reload } = useAutomation(id, enabled);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const rework = useFlag(FLAGS.automationsRework, false);
  // Changes the Edit dialog opens with (Wake it for runs on a paused automation).
  const [editStart, setEditStart] = useState<{ wakeBox: boolean } | undefined>(undefined);
  const boxes = useSyncExternalStore(boxFeed.subscribe, boxFeed.getSnapshot);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  if (!enabled) return <div className="chat-home"><p>Automations are not on in this UI for you yet.</p></div>;
  const view = shownAutomation(id, detail, list);
  if (!view) {
    if (loadError) {
      return (
        <div className="chat-home">
          <ChatError text={loadError} onRetry={() => { void reload(); }} />
          <p><Link to="/">Back to your sessions</Link></p>
        </div>
      );
    }
    return <div className="chat-home"><p>Loading…</p></div>;
  }

  /** Runs one action, then reloads this page and the list; true when it worked. */
  const act = async (fn: () => Promise<unknown>, done: string): Promise<boolean> => {
    setNotice(null); setError(null); setBusy(true);
    try {
      await fn();
      if (!mounted.current) return true;
      setNotice(done);
      await Promise.all([reload(), reloadList()]);
      return true;
    } catch (err) {
      if (mounted.current) setError(errorText(err, 'That did not work'));
      return false;
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const owner = view.owner && !view.archived;
  const runs: AutomationRunView[] | null = detail ? detail.runs : null;
  const live = (runs ?? []).some(isLiveRun) || isLiveRun(view.lastRun);
  const state = automationState(view);
  const repo = repoSlug(view.repoUrl);
  const next = view.enabled && !view.pausedReason ? view.next[0] ?? view.nextRunAt : null;
  const last = view.lastRun;
  const model = automationModelId(view);
  const closeEditor = () => { setEditing(false); setError(null); setEditStart(undefined); };

  const runNow = () => act(async () => {
    // 409 (skipped, with why) and 502 (failed on the box) are refusals: say the reason.
    try {
      const started = await automationsApi.runNow(view.id);
      // Under the rework, Run now opens the run's session at once, its box waking in its steps (AutomationRunStart).
      // Not for a T3 task: its run is one webhook call, with no session to open (Devin, #2321).
      if (rework && started.run && view.kind !== 't3') navigate(runStartHref(view.projectId, started.run.id));
    } catch (err) {
      const refusal = runNowRefusal(err);
      if (refusal) throw { response: { data: { error: refusal } } };
      throw err;
    }
  }, 'Run started; it shows in the runs below');

  // Archive leaves the page for Home; the shared list reloads, so its row leaves its space's explorer.
  const archive = async () => {
    setNotice(null); setError(null); setBusy(true);
    try {
      await automationsApi.remove(view.id);
      await reloadList();
      if (mounted.current) navigate('/');
    } catch (err) {
      if (mounted.current) { setError(errorText(err, 'Could not archive it')); setBusy(false); }
    }
  };

  const menu: MenuAction[] = [];
  if (owner) {
    menu.push({ label: 'Run now', onSelect: () => { void runNow(); }, disabled: busy || live });
    // Off stops every trigger: with an incoming webhook its URL refuses calls too.
    const hooked = acceptsWebhookCalls(view);
    const what = hooked ? 'automation' : 'schedule';
    menu.push(view.enabled
      ? { label: `Pause ${what}`, hint: hooked ? 'Incoming calls are refused; Run now still works' : 'Run now still works', onSelect: () => { void act(() => automationsApi.update(view.id, { enabled: false }), hooked ? 'Automation paused' : 'Schedule paused'); }, disabled: busy }
      : { label: `Enable ${what}`, onSelect: () => { void act(() => automationsApi.update(view.id, { enabled: true }), hooked ? 'Automation on' : 'Schedule on'); }, disabled: busy });
    if (view.pausedReason) menu.push({ label: 'Resume', hint: "Clear the scheduler's pause", onSelect: () => { void act(() => automationsApi.update(view.id, {}), 'Resumed'); }, disabled: busy });
    menu.push({ label: 'Edit automation…', onSelect: () => { setError(null); setEditing(true); }, disabled: busy });
  }
  menu.push({ label: 'Open in Lab', hint: owner ? 'Read notes between runs' : undefined, onSelect: () => { recordLabOpened('automation'); navigate(`/labs/automations/${encodeURIComponent(view.projectId)}`); } });
  if (owner) menu.push({ label: 'Archive…', onSelect: () => setConfirmArchive(true), disabled: busy });

  return (
    <div className={`chat-view ${LP_THEME}`}>
      <section className="chat-conv">
        <header className="chat-header">
          <ChatHistoryButton />
          <ChatNavButtons />
          <div className="chat-title">
            <span className="chat-glyph" aria-hidden="true"><ClockIcon size={14} /></span>
            <span className="chat-title-name">{view.projectName}</span>
            <StateChip automation={view} />
            {repo && <span className="chat-title-repo" title={view.repoUrl ?? undefined}>{repo}</span>}
          </div>
          <div className="chat-header-actions">
            {owner && rework && (
              <Button variant="default" size="small" className="chat-auto-edit" isDisabled={busy}
                onPress={() => { setError(null); setEditing(true); }}>Edit…</Button>
            )}
            {owner && (
              <Button variant="primary" size="small" className="chat-auto-run" isDisabled={busy || live}
                aria-description={live ? 'A run is already live' : 'Start a run now, outside the schedule'} onPress={() => { void runNow(); }}>Run now</Button>
            )}
            <ChatMoreButton label={`${view.projectName}: actions`} actions={menu} />
            <PaneInboxBell />
            <SidePanelButton />
          </div>
        </header>
        <div className="chat-auto-page">
          <div className="chat-auto-card">
            {notice && <p className="chat-auto-notice" role="status">{notice}</p>}
            {error && !editing && <ChatError text={error} />}
            <dl className="chat-auto-facts">
              <div><dt>Runs</dt><dd>{triggersWords(view)}</dd></div>
              {!rework && boxStartFailuresLabel(view.boxStartFailures) && <div><dt>Box</dt><dd className="chat-auto-warn">{boxStartFailuresLabel(view.boxStartFailures)}</dd></div>}
              <div><dt>Next</dt><dd>{next ? <>{occurrenceShort(next, view.timezone)} <span className="chat-auto-dim">({untilLabel(next)})</span></> : <span className="chat-auto-dim">{state.title}</span>}</dd></div>
              <div><dt>Last</dt><dd>{last ? <>{last.state === 'skipped' && last.reasonLabel ? `skipped: ${last.reasonLabel}` : RUN_STATE_LABEL[last.state] ?? last.state}{(last.finishedAt ?? last.startedAt) && <span className="chat-auto-dim"> {agoLabel((last.finishedAt ?? last.startedAt)!)}</span>}</> : <span className="chat-auto-dim">no runs yet</span>}</dd></div>
              <div><dt>Model</dt><dd>{owner
                ? <AutomationModelSelect value={model} codex={view.tier === 'full' && view.kind !== 't3'} vercel={view.kind !== 't3'} disabled={busy}
                    vercelBox={view.runBox && view.runBox !== 'auto' ? view.runBox : view.instanceId ?? undefined}
                    onPick={(id, label) => { void act(() => automationsApi.update(view.id, automationModelBody(id)), `The next run starts on ${label}`); }} />
                : chatModelLabel(model)}</dd></div>
              {/* The effort its runs start at (AutomationEffortSelect.tsx): only while it's on for the owner, and for a model that takes one. */}
              {view.effortChoice && (view.efforts?.length ?? 0) > 0 && <div><dt>Effort</dt><dd>{owner
                ? <AutomationEffortSelect value={view.effort ?? 'default'} efforts={view.efforts ?? []} disabled={busy}
                    onPick={(id, label) => { void act(() => automationsApi.update(view.id, { effort: id === 'default' ? null : id }), id === 'default' ? "The next run starts at the model's default effort" : `The next run starts at ${label} effort`); }} />
                : chatEffortLabel(view.effort ?? 'default')}</dd></div>}
              <div><dt>Permissions</dt><dd>{view.tier === 'read' ? 'read-only' : view.chatProvider === 'codex-chat' ? 'full, Codex with automatic review' : 'full, Claude in auto mode'}{view.prOnChange && view.tier !== 'read' && ' · opens a draft PR when a run committed'}</dd></div>
              {/* The rework's Box and Cost facts: what waking means for it, with a one-click change, and its runs' cost. */}
              {(rework || view.kind !== 't3') && <div><dt>Box</dt><dd>{view.runBox === 'auto' ? 'Auto · chooses a box for each run' : boxFact(boxes.find(b => b.id === (view.runBox ?? view.instanceId)) ?? null, view.wakeBox)}
                {boxStartFailuresLabel(view.boxStartFailures) && <span className="chat-auto-warn"> · {boxStartFailuresLabel(view.boxStartFailures)}</span>}
                {rework && owner && !view.wakeBox && view.runBox !== 'auto' && <> <Button variant="minimal" size="small" className="chat-auto-wake" isDisabled={busy}
                  onPress={() => {
                    // Any save resumes a paused automation (updateAutomationFor): its Edit dialog says so first (Devin, #2325).
                    if (view.pausedReason) { setError(null); setEditStart({ wakeBox: true }); setEditing(true); return; }
                    void act(() => automationsApi.update(view.id, { wakeBox: true }), 'Runs wake the box now');
                  }}>Wake it for runs</Button></>}</dd></div>}
              {rework && runs && automationCostWords(runs) && <div><dt>Cost</dt><dd>{automationCostWords(runs)}</dd></div>}
              {/* The owner's own: a sharee isn't told it (placeViewFor), so no fact rather than "none" (Bugbot, #2353). */}
              {rework && view.notes && view.owner && <div><dt>Project</dt><dd>{view.userProjectName ?? <span className="chat-auto-dim">none</span>}</dd></div>}
              {rework && view.notes && view.notes !== 'space' && <div><dt>Notes</dt><dd>{NOTES_FACT[view.notes]}{view.spaceFolder ? <span className="chat-auto-dim"> · {view.spaceFolder}</span> : null}</dd></div>}
              {view.spaceName && !(rework && view.notes && view.notes !== 'space') && <div><dt>Space</dt><dd>{view.spaceName}{view.spaceFolder ? <span className="chat-auto-dim"> · {view.spaceFolder}</span> : null}</dd></div>}
            </dl>
            {!view.owner && (view.runDetails === false
              ? <p className="chat-auto-dim">In your team project: you see its runs. Their conversations and webhook events stay with its owner and the people it's shared with, since it runs as its owner.</p>
              : <p className="chat-auto-dim">Shared with you: you can open its runs; its owner changes the schedule.</p>)}
          </div>

          {view.triggers && view.kind !== 't3' && (
            <IncomingWebhooks automationId={view.id} triggers={view.triggers} owner={owner} minting={view.incomingWebhooks === true} busy={busy} act={act} />
          )}
          {/* A team project's member without the run details gets 404 from …/events (store.ts seesRunDetails). */}
          {view.triggers && view.kind !== 't3' && view.runDetails !== false && (
            <EventsList automationId={view.id} projectId={view.projectId} version={detail} hasWebhook={view.triggers.some(t => t.kind === 'webhook')} />
          )}

          <RunHistory
            boxNames={new Map(boxes.map(box => [box.id, box.name]))}
            runs={runs}
            error={loadError}
            onRetry={() => { void reload(); }}
            projectId={view.projectId}
            timezone={view.timezone}
            owner={owner}
            busy={busy}
            open={href => navigate(href)}
            actions={{
              stop: r => { void act(() => automationsApi.stopRun(view.id, r.id), 'Run stopped'); },
              retire: r => { void act(() => automationsApi.retireRun(view.id, r.id), 'Worktree removed'); },
              // Keep in project (as asked): keeping needs the automation's project; stopping doesn't.
              ...(rework && owner ? {
                keep: (r: AutomationRunView, kept: boolean) => { void act(() => automationsApi.keepRun(view.id, r.id, kept), kept ? `Kept in ${view.userProjectName ?? 'its project'}` : 'Back under Automations'); },
                canKeep: !!view.userProjectId,
              } : {}),
            }}
          />

          <div className="chat-auto-card">
            <h2>Prompt</h2>
            <pre className="chat-auto-prompt">{view.prompt}</pre>
          </div>
        </div>
      </section>
      {editing && owner && (
        <EditAutomationDialog automation={view} busy={busy} error={error} onClose={closeEditor}
          {...(rework ? { title: view.projectName, start: editStart, onRunNow: live ? undefined : () => { closeEditor(); void runNow(); } } : {})}
          onSave={async changes => {
            const saved = await act(() => automationsApi.update(view.id, changes), 'Automation saved');
            if (saved && mounted.current) closeEditor();
          }} />
      )}
      {confirmArchive && (
        <ConfirmDialog
          message={`Archive ${view.projectName}? Its runs stop; the project and its branches stay archived.`}
          confirmLabel="Archive"
          onCancel={() => setConfirmArchive(false)}
          onConfirm={() => {
            setConfirmArchive(false);
            void archive();
          }}
        />
      )}
    </div>
  );
}
