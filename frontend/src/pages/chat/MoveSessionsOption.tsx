// The option on Copy into Project files and Use as Project files to move the project's sessions along:
// POST /api/spaces/:space/sessions/move-to's dry run
// counts the project's sessions in the space they're leaving, those that stay and why, and what its memory copy
// does; on by default while there are any. It shows nothing while counting, when there's nothing of the project's to
// move, or when the count is refused (the space isn't the person's to own, or the flag is off). A LaunchPad Checkbox.
import React, { useEffect, useState } from 'react';
import { Checkbox } from '@launchpad-ui/components';
import { spacesApi, type SessionMovePlan } from '../../services/api';
import { sessionMoveText } from '../../chat/filesTool';

export type SessionMoveState =
  | { kind: 'counting' }
  | { kind: 'ready'; plan: SessionMovePlan }
  /** Nothing to offer: none of the project's sessions there, or the count refused. */
  | { kind: 'none' };

/** The dry run of moving `userProjectId`'s sessions from `from` to `to`; `none` with no project or no `from`. */
export function useSessionMovePlan(from: string | null, to: string | null, userProjectId: string | null | undefined): SessionMoveState {
  const [state, setState] = useState<SessionMoveState>(from && to && userProjectId ? { kind: 'counting' } : { kind: 'none' });
  useEffect(() => {
    if (!from || !to || !userProjectId || from === to) { setState({ kind: 'none' }); return; }
    let live = true;
    setState({ kind: 'counting' });
    spacesApi.sessionMovePlan(from, to, userProjectId)
      .then(plan => { if (live) setState(plan.sessions > 0 ? { kind: 'ready', plan } : { kind: 'none' }); })
      .catch(() => { if (live) setState({ kind: 'none' }); });
    return () => { live = false; };
  }, [from, to, userProjectId]);
  return state;
}

export function MoveSessionsOption({ state, from, project, selected, onChange, disabled = false }: {
  state: SessionMoveState;
  /** The space the sessions leave. */
  from: string;
  project: string;
  selected: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
}) {
  if (state.kind !== 'ready') return null;
  const text = sessionMoveText(state.plan, from, project);
  if (!text) return null;
  return (
    <div className="move-sessions-option">
      <Checkbox isSelected={selected} onChange={onChange} isDisabled={disabled} className="move-sessions-check">{text.label}</Checkbox>
      {text.notes.map(line => <p key={line} className="chat-project-dialog-note move-sessions-note">{line}</p>)}
    </div>
  );
}
