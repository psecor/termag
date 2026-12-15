import React, { useState } from 'react';
import { Alert, Button, ButtonGroup, Dialog, Heading, Label, Modal, ModalOverlay, Radio, RadioGroup, Text, TextArea, TextField } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { ModelPicker } from '../../chat/ModelPicker';
import { chatEffortFor, chatModelTakesEffort, type ChatEffortId, type ChatEffortWire, type ChatModelId, type ChatModelOption } from '../../chat/composer';

/** As the box caps it (agent/chat-handoff.js MAX_NOTE). */
const NOTE_MAX = 2000;

export type HandoffMode = 'clear' | 'restart';

/** What Hand off sends: the mode, the note, and a Restart's agent or model and effort, as the composer picks them. */
export interface HandoffStart { mode: HandoffMode; note: string; model?: ChatModelId | null; effort?: ChatEffortWire | null }

/** The composer's own model and effort picker, for a Restart's new session (the one the composer uses). */
export interface HandoffPicker {
  options: ChatModelOption[];
  /** The chat's model now: a Restart is for another one (the server refuses the same). */
  current: ChatModelId | null;
  effort: ChatEffortId | null;
  vercelBox?: string;
}

/**
 * Hand off this session (chat-handoff-ui-enabled), from the context ring's popover or the session's ⋯ menu:
 * the agent writes a handoff, then the work goes on from it, in this chat (Clear) or in a new session on another agent
 * or model, nested under this one, in the same checkout (Restart). Each mode is offered where the chat can do it
 * (`modes`, the server's: Restart on Claude's and Codex's chats only, so a Restart alone is for an engine that can't
 * Clear once one can Restart). LaunchPad's modal, in termag's theme.
 */
export function HandoffDialog({ agentName, modes = ['clear'], picker = null, busy, error, onStart, onClose }: {
  agentName: string;
  modes?: HandoffMode[];
  picker?: HandoffPicker | null;
  busy: boolean;
  error: string | null;
  onStart: (start: HandoffStart) => void;
  onClose: () => void;
}) {
  const offered = modes.length ? modes : ['clear' as const];
  const [mode, setMode] = useState<HandoffMode>(offered[0]);
  const [note, setNote] = useState('');
  const [model, setModel] = useState<ChatModelId | null>(null);
  const [effort, setEffort] = useState<ChatEffortId | null>(picker?.effort ?? null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const restart = mode === 'restart';
  // Restart needs another agent or model; until one is picked, Hand off waits.
  const samePick = restart && (!model || model === picker?.current);
  // The effort the picked model runs at: the source's, or another picked here, as far as that model takes it; a model
  // that takes none (Fireworks') or not that one sends none (Bugbot, #2340), as the composer's own send does.
  const sentEffort = model && effort && chatModelTakesEffort(model) ? chatEffortFor(model, effort, picker?.options) : 'default';
  const start = () => onStart({ mode, note, ...(restart ? { model, effort: sentEffort !== 'default' ? sentEffort : null } : {}) });
  return (
    <ModalOverlay isOpen isDismissable={!busy} onOpenChange={o => { if (!o && !busy) onClose(); }} className={LP_THEME}>
      <Modal size="medium" className="chat-handoff">
        <Dialog className="chat-handoff-dialog" aria-label="Hand off this session">
          <Heading slot="title" level={2} size="medium">Hand off this session</Heading>
          <Text elementType="p" slot="subtitle" className="chat-handoff-sub">
            {agentName} writes a handoff (goal, state, decisions, open questions, next steps), then the work goes on from it with a fresh context.
          </Text>
          {offered.length > 1 && (
            <RadioGroup value={mode} onChange={v => setMode(v as HandoffMode)} isDisabled={busy} orientation="horizontal" className="chat-handoff-modes">
              <Label>Then</Label>
              <Radio value="clear">Clear: start fresh in this chat</Radio>
              <Radio value="restart">Restart: a new session, on another agent or model</Radio>
            </RadioGroup>
          )}
          {restart && picker && (
            <div className="chat-handoff-pick">
              <span className="chat-handoff-pick-label">Continue on</span>
              <ModelPicker model={model ?? picker.current} options={picker.options} onChange={setModel} open={pickerOpen} onOpenChange={setPickerOpen}
                disabled={busy} effort={effort} onEffortChange={setEffort} vercelBox={picker.vercelBox} />
              {samePick && <span className="chat-composer-note">{offered.includes('clear') ? 'Pick another agent or model; on this one, Clear does it here.' : 'Pick another agent or model.'}</span>}
            </div>
          )}
          <TextField value={note} onChange={v => setNote(v.slice(0, NOTE_MAX))} isDisabled={busy} className="chat-handoff-note">
            <Label>Note for the handoff <span className="chat-handoff-optional">(optional)</span></Label>
            <TextArea placeholder="e.g. Focus on the phone layout next; the PRs stay held." rows={3} />
          </TextField>
          <div className="chat-handoff-will" role="group" aria-label="What will happen">
            <div className="chat-handoff-will-head">What will happen</div>
            {restart ? (
              <ol>
                <li><b>{agentName} writes the handoff</b> in a turn of its own here.</li>
                <li><b>A new session opens now on the agent or model you picked</b>, in this same checkout, nested under this one. Its first turn starts from the handoff when you send it: Continue, or say what to do first.</li>
                <li><b>This session stays to read.</b> Its composer points you to the new one, so two agents don't work on the same thing.</li>
              </ol>
            ) : (
              <ol>
                <li><b>{agentName} writes the handoff</b> in a turn of its own. The chat shows it as a divider, then the handoff as a card.</li>
                <li><b>This chat's context is cleared.</b> The earlier messages stay above to read, and Resume can still undo it until you send.</li>
                <li><b>Your next message starts from the handoff</b>, with nothing else of the earlier context. A message you send meanwhile waits for it.</li>
              </ol>
            )}
          </div>
          {error && <Alert status="error" className="chat-handoff-error">{error}</Alert>}
          <ButtonGroup className="chat-handoff-buttons">
            <Button variant="minimal" onPress={onClose} isDisabled={busy}>Cancel</Button>
            <Button variant="primary" autoFocus isPending={busy} isDisabled={samePick} onPress={start}>Hand off</Button>
          </ButtonGroup>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
