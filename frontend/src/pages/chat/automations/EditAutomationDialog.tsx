import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Button, ButtonGroup, Dialog, Heading, Modal, ModalOverlay } from '@launchpad-ui/components';
import { AutomationBoxSelect } from '../../../components/AutomationBoxSelect';
import { AutomationFields } from '../../../components/AutomationFields';
import { ensureLaunchPadSprite } from '../../../launchpad/sprite';
import { boxFeed } from '../../../services/boxFeed';
import { FLAGS, useFlag } from '../../../flags';
import { LP_THEME } from '../../../launchpad/theme';
import type { AutomationSettings, AutomationView } from '../../../services/api';
import { draftChanges, draftCron, draftFrom, type AutomationDraft } from '../../../utils/automationDraft';
import { oneSchedule, triggersWords } from '../../../utils/automationSchedule';
import { ChatError } from '../TranscriptNotices';
import { AutomationEditorBusy, chatAutomationControls } from './ChatAutomationFieldControls';

export function EditAutomationDialog({ automation, busy, error, onClose, onSave, title = 'Edit automation', onRunNow, start }: {
  automation: AutomationView;
  /** The dialog's heading: the automation's name under the rework. */
  title?: string;
  /** Run now in its footer (as asked); absent while a run is live, or without the rework. */
  onRunNow?: () => void;
  /** Changes it opens with, not saved yet (Wake it for runs on a paused automation: wake already on; Devin, #2325). */
  start?: Partial<AutomationDraft>;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (changes: AutomationSettings) => void;
}) {
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  // Its box by name, for the Box section's words (components/AutomationFields.tsx).
  const boxes = useSyncExternalStore(boxFeed.subscribe, boxFeed.getSnapshot);
  // Where it lives: its project (set when it was made) and its notes, from a server that says them.
  const rework = useFlag(FLAGS.automationsRework, false);
  const [original] = useState(() => draftFrom(automation, { notes: true }));
  const [draft, setDraft] = useState(() => ({ ...original, ...start }));
  const boxName = boxes.find(b => b.id === draft.runBox)?.name ?? null;
  const [fullTierTicked, setFullTierTicked] = useState(false);
  const t3Task = automation.kind === 't3';
  const fullOnly = automation.chatProvider === 'codex-chat';
  const triggersFixed = oneSchedule(automation) ? null : triggersWords(automation);
  const changes = draftChanges(original, draft);
  const triggersChanged = changes.schedule !== undefined || changes.timezone !== undefined;
  const canSave = !busy && Object.keys(changes).length > 0
    && (changes.prompt === undefined || !!changes.prompt.trim())
    && (!triggersChanged || (triggersFixed === null && !!draftCron(draft) && !!draft.timezone))
    && (!fullOnly || changes.tier !== 'read')
    && (changes.tier !== 'full' || fullTierTicked);

  return (
    <ModalOverlay isOpen isDismissable={!busy} isKeyboardDismissDisabled={busy}
      onOpenChange={open => { if (!open) onClose(); }} className={LP_THEME}>
      <Modal size="medium" className="chat-project-modal">
        <Dialog className="chat-project-dialog">
          <form noValidate onSubmit={e => { e.preventDefault(); if (canSave) onSave(changes); }}>
            <Heading slot="title" level={2} size="medium">{title}</Heading>
            {t3Task && <p className="chat-project-dialog-note">Edit the task’s prompt, model, and permissions in the Termag desktop app.</p>}
            <fieldset className="chat-auto-edit-fields" disabled={busy}>
              <AutomationEditorBusy.Provider value={busy}>
                {!t3Task && <AutomationBoxSelect boxes={boxes} value={draft.runBox}
                  onChange={runBox => setDraft({ ...draft, runBox })} controls={chatAutomationControls} />}
                <AutomationFields draft={draft} onChange={setDraft} idPrefix={`chat-auto-${automation.id}`}
                  triggersFixed={triggersFixed} webhookHost={automation.webhook?.host ?? null}
                  onFullTierTick={!t3Task && original.tier === 'read' ? setFullTierTicked : undefined}
                  t3Task={t3Task} fullOnly={fullOnly} boxName={boxName} controls={chatAutomationControls}
                  {...(rework && automation.notes ? { projectName: automation.userProjectName ?? null } : {})} />
              </AutomationEditorBusy.Provider>
            </fieldset>
            {automation.pausedReason && (changes.enabled ?? automation.enabled) && (
              <p className="chat-project-dialog-note">Saving also resumes the paused schedule.</p>
            )}
            {error && <ChatError text={error} />}
            {onRunNow && Object.keys(changes).length > 0 && (
              <p className="chat-project-dialog-note">Run now runs the saved automation: save or cancel your changes first.</p>
            )}
            <ButtonGroup className="chat-project-dialog-buttons">
              {/* Run now runs what's saved: with changes not saved yet it waits for Save or Cancel (Devin, #2325). */}
              {onRunNow && <Button variant="default" className="chat-auto-edit-run" onPress={onRunNow} isDisabled={busy || Object.keys(changes).length > 0}
                aria-description={Object.keys(changes).length > 0 ? 'Save or cancel your changes first: Run now runs the saved automation' : 'Start a run now, outside the schedule'}>Run now</Button>}
              <Button variant="minimal" onPress={onClose} isDisabled={busy}>Cancel</Button>
              <Button variant="primary" type="submit" isDisabled={!canSave}>{busy ? 'Saving…' : 'Save changes'}</Button>
            </ButtonGroup>
          </form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
