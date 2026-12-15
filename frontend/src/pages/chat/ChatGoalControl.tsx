import { useEffect, useState } from 'react';
import { Button, Dialog, DialogTrigger, Form, IconButton, Label, Popover, TextArea, TextField, Tooltip, TooltipTrigger } from '@launchpad-ui/components';
import { goalLabel, type ChatGoal } from '../../chat/chatGoal';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { LP_THEME } from '../../launchpad/theme';

export function ChatGoalControl({ goal, running, canEdit, open, onOpen, send, iconOnly = false }: {
  goal?: ChatGoal | null;
  running: boolean;
  canEdit: boolean;
  open: boolean;
  onOpen: (open: boolean) => void;
  send: (command: string) => Promise<boolean>;
  iconOnly?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  useEffect(() => { if (iconOnly) void ensureLaunchPadSprite(); }, [iconOnly]);
  const label = goal ? goalLabel(goal, running) : 'Set goal';
  const iconLabel = goal ? 'Edit goal' : 'Set goal';
  const objective = draft ?? goal?.objective ?? '';
  // Bare command words, not objectives: saving one would pause, resume or clear the goal instead of renaming it.
  const valid = Boolean(objective.trim()) && !/^(clear|stop|off|pause|resume)$/i.test(objective.trim());
  if (!iconOnly && !goal && !open) return null;

  const close = () => { setDraft(null); onOpen(false); };
  const submit = async (command: string) => {
    setSending(true);
    try { if (await send(command)) close(); }
    finally { setSending(false); }
  };

  const control = (
    <DialogTrigger isOpen={open} onOpenChange={next => next ? onOpen(true) : close()}>
      {iconOnly ? (
        <TooltipTrigger delay={300}>
          <IconButton className={`${LP_THEME} chat-icon-btn chat-goal-icon`} icon="bullseye" variant="minimal" aria-label={iconLabel} />
          <Tooltip className={LP_THEME} placement="top">{iconLabel}</Tooltip>
        </TooltipTrigger>
      ) : (
        <Button className="chat-goal-chip" variant="minimal" size="small" data-status={goal?.status}>
          <span aria-hidden="true">{goal?.status === 'complete' ? '✓' : '◎'}</span>
          <span aria-live="polite">{label}</span>
          {goal && <span className="chat-goal-objective" title={goal.objective}>{goal.objective}</span>}
        </Button>
      )}
      <Popover className={`${LP_THEME} chat-goal-panel`} placement="top end">
        <Dialog aria-label="Chat goal">
          {canEdit ? <Form onSubmit={event => {
            event.preventDefault();
            event.stopPropagation();
            if (!sending && valid) void submit(`/goal ${objective.trim()}`);
          }}>
            <TextField value={objective} onChange={setDraft} isDisabled={sending} autoFocus>
              <Label>Goal</Label>
              <TextArea rows={3} maxLength={4000} />
            </TextField>
            {goal?.reason && <p>{goal.reason}</p>}
            <div className="chat-goal-actions">
              {goal && <Button size="small" variant="minimal" onPress={() => void submit('/goal clear')} isDisabled={sending}>Clear goal</Button>}
              <Button type="submit" size="small" variant="primary" isDisabled={sending || !valid}>{goal ? 'Save goal' : 'Start goal'}</Button>
            </div>
          </Form> : <>
            <p>{goal?.objective}</p>
            {goal?.reason && <p>{goal.reason}</p>}
          </>}
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
  return iconOnly ? control : <div className={`${LP_THEME} chat-goal`}>{control}</div>;
}
