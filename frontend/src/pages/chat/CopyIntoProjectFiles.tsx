// Copy into Project files: one of the
// places a project's earlier sessions kept their files, copied into its Project files at the same paths through
// POST /api/spaces/:space/files/copy-to. It counts first (the route's dry run) and says what it copies and skips; a
// copy goes a page at a time, with a progress bar, and can stop between pages; the result says what was copied and
// what was skipped and why. It never replaces a file and never changes the source, so running it again only copies
// what's new. With the project's sessions in that space, it also offers to move them, with the space's memory
// (MoveSessionsOption): on by default, done once every page is copied. All LaunchPad.
import React, { useEffect, useRef, useState } from 'react';
import { Alert, AlertText, Button, ButtonGroup, Dialog, Heading, Modal, ModalOverlay, ProgressBar, Text } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { spacesApi, type SessionMoveResult, type SpaceCopyPage, type SpaceCopyPlan } from '../../services/api';
import { addSessionMoves, copyPlanText, copyResultText, sessionMoveDidSome, sessionMoveFailureText, sessionMoveResultText, sessionMoveSkippedText } from '../../chat/filesTool';
import { MoveSessionsOption, useSessionMovePlan } from './MoveSessionsOption';
import { formatBytes } from '../../utils/spaces';

/** How long after a copy starts a Stop is taken for the start's own second click. */
const STOP_GRACE_MS = 500;

type Step =
  | { kind: 'counting' }
  | { kind: 'plan'; plan: SpaceCopyPlan }
  | { kind: 'copying'; done: number; total: number }
  | { kind: 'moving' }
  | { kind: 'finished'; stopped: boolean; error: string | null };

function errorText(err: unknown): string {
  const data = (err as { response?: { status?: number; data?: { code?: string; error?: string } } })?.response;
  if (data?.status === 413 && data.data?.code !== 'copy_too_large') return 'Project files has no room for them.';
  return data?.data?.error ?? 'The copy stopped.';
}

/** The confirm's button: what it copies, and the sessions it moves with them. */
function primaryLabel(files: number, sessions: number): string {
  const f = `${files} ${files === 1 ? 'file' : 'files'}`;
  const s = `${sessions} ${sessions === 1 ? 'session' : 'sessions'}`;
  if (files > 0 && sessions > 0) return `Copy ${f}, move ${s}`;
  if (files > 0) return `Copy ${f}`;
  if (sessions > 0) return `Move ${s}`;
  return 'Copy';
}

export function CopyIntoProjectFilesDialog({ from, to, project, userProjectId, onCopied, onMoved, onClose }: {
  /** The space copied from, left as it is. */
  from: string;
  /** The project's Project files. */
  to: string;
  /** The project's name. */
  project: string;
  /** The project's id, for moving its sessions along; unset, there's no such option. */
  userProjectId?: string;
  /** Some files landed: the caller lists Project files afresh. */
  onCopied: () => void;
  /** Sessions moved or memory landed in `to`: the caller reads the project's sessions and that space's listing afresh. */
  onMoved?: (to: string) => void;
  onClose: () => void;
}) {
  const [step, setStep] = useState<Step>({ kind: 'counting' });
  const [countError, setCountError] = useState('');
  const tally = useRef<{ copied: number; skipped: SpaceCopyPage['skipped'] }>({ copied: 0, skipped: [] });
  const stop = useRef(false);
  // How many files the copy covers, from the count and then each page: Copy again starts from it, not 0 (Bugbot, #1947).
  const known = useRef(0);
  // One copy at a time, and a Stop that lands in its first moments is the start's own second click: Stop takes the
  // place of Copy and Copy again, so a double-click would stop the copy it just started (Bugbot, #1947).
  const running = useRef(false);
  const startedAt = useRef(0);
  // What the count left to copy, for a copy that has only sessions to move.
  const toCopyNow = useRef<number | null>(null);
  const live = useRef(true);
  const sessions = useSessionMovePlan(from, to, userProjectId);
  const [moveSessions, setMoveSessions] = useState(true);
  const moved = useRef<SessionMoveResult | null>(null);
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  useEffect(() => {
    live.current = true;
    spacesApi.copyPlan(from, to)
      .then(plan => { known.current = plan.files; if (live.current) setStep({ kind: 'plan', plan }); })
      .catch(err => { if (live.current) setCountError(errorText(err)); });
    return () => { live.current = false; };
  }, [from, to]);

  const copy = async () => {
    if (running.current) return;
    running.current = true;
    startedAt.current = Date.now();
    tally.current = { copied: 0, skipped: [] };
    // Kept across Copy again: a retry adds to the first move, whose sessions stay moved (Bugbot, #2050).
    stop.current = false;
    let after: string | null = null;
    let done = 0;
    let total = known.current;
    const moving = moveSessions && sessions.kind === 'ready' && !!userProjectId;
    // Once every page is copied: a copy stopped or failed moves nothing, and Copy again does both.
    const moveThem = async (): Promise<boolean> => {
      if (!moving || !userProjectId) return true;
      setStep({ kind: 'moving' });
      try {
        const r = await spacesApi.moveSessions(from, to, userProjectId);
        moved.current = addSessionMoves(moved.current, r);
        if (sessionMoveDidSome(r)) { onMoved?.(to); onCopied(); }
        // Memories left out (changed meanwhile): said, and Copy again takes them (Devin, #2050).
        if (moved.current.memory.skipped.length > 0) {
          if (live.current) setStep({ kind: 'finished', stopped: true, error: null });
          return false;
        }
        return true;
      } catch (err) {
        if (live.current) setStep({ kind: 'finished', stopped: true, error: sessionMoveFailureText(moved.current, errorText(err)) });
        return false;
      }
    };
    try {
      // Nothing new to copy, only sessions to move: no pages to walk.
      if (moving && toCopyNow.current === 0) {
        if (await moveThem() && live.current) setStep({ kind: 'finished', stopped: false, error: null });
        return;
      }
      setStep({ kind: 'copying', done, total });
      for (;;) {
        const page: SpaceCopyPage = await spacesApi.copyTo(from, to, after);
        tally.current.copied += page.copied;
        tally.current.skipped.push(...page.skipped);
        if (page.copied > 0) onCopied();
        done += page.copied + page.skipped.length;
        total = page.total;
        known.current = total;
        after = page.after;
        if (!live.current) return;
        if (page.done) {
          // A Stop pressed during the last batch stops before the sessions move (Devin, #2050).
          if (stop.current) { setStep({ kind: 'finished', stopped: true, error: null }); return; }
          if (await moveThem() && live.current) setStep({ kind: 'finished', stopped: false, error: null });
          return;
        }
        if (stop.current) { setStep({ kind: 'finished', stopped: true, error: null }); return; }
        setStep({ kind: 'copying', done, total });
      }
    } catch (err) {
      if (live.current) setStep({ kind: 'finished', stopped: true, error: errorText(err) });
    } finally {
      running.current = false;
    }
  };
  const requestStop = () => {
    if (Date.now() - startedAt.current < STOP_GRACE_MS) return;
    stop.current = true;
    setStep(s => ({ ...s }));
  };

  const busy = step.kind === 'copying' || step.kind === 'moving';
  const plan = step.kind === 'plan' ? copyPlanText(step.plan, from, project, formatBytes) : null;
  if (plan) toCopyNow.current = plan.toCopy;
  const willMove = moveSessions && sessions.kind === 'ready';
  const movedSome = sessionMoveDidSome(moved.current);
  const title = step.kind === 'finished'
    ? (step.stopped ? 'The copy stopped' : tally.current.copied > 0 ? 'Copied into Project files' : movedSome ? 'Moved into Project files' : 'Nothing new to copy')
    // Short: the modal's heading is one line.
    : `Copy ${from} into Project files?`;
  return (
    <ModalOverlay isOpen isDismissable={!busy} onOpenChange={open => { if (!open && !busy) onClose(); }} className={LP_THEME}>
      <Modal size="small" className="chat-project-modal">
        <Dialog className="chat-project-dialog copy-project-files-dialog" aria-label={title}>
          <Heading slot="title" level={2} size="medium">{title}</Heading>
          {/* Plain paragraphs past the first: in LaunchPad's Dialog a Text without slot="subtitle" throws. */}
          {step.kind === 'counting' && (countError
            ? <Alert status="error"><AlertText>{`Couldn't count ${from}'s files: ${countError}`}</AlertText></Alert>
            : <Text elementType="p" slot="subtitle" className="chat-project-dialog-note" role="status">Counting {from}'s files…</Text>)}
          {plan && (<>
            <Text elementType="p" slot="subtitle" className="chat-project-dialog-note">{plan.lines[0]}</Text>
            {/* With the sessions moving, their memory is copied too: the plan's "memory stays" line would say otherwise. */}
            {plan.lines.slice(1).filter(line => !(willMove && line.startsWith("Agents' memory"))).map(line => <p key={line} className="chat-project-dialog-note">{line}</p>)}
            <MoveSessionsOption state={sessions} from={from} project={project} selected={moveSessions} onChange={setMoveSessions} />
          </>)}
          {step.kind === 'copying' && (
            <Text elementType="p" slot="subtitle" className="chat-project-dialog-note copy-project-files-progress" role="status">
              {/* The spinner, filled to the share done: the bar variant draws a Text, which a LaunchPad Dialog refuses without a slot. */}
              <ProgressBar variant="spinner" size="small" value={step.done} maxValue={Math.max(1, step.total)} aria-label={`Copying ${from}'s files`} />
              {stop.current ? 'Stopping after this batch…' : `Copying… ${step.done} of ${step.total}`}
            </Text>
          )}
          {step.kind === 'moving' && (
            <Text elementType="p" slot="subtitle" className="chat-project-dialog-note copy-project-files-progress" role="status">
              <ProgressBar variant="spinner" size="small" isIndeterminate aria-label={`Moving ${project}'s sessions`} />
              Moving {project}'s sessions and {from}'s memory…
            </Text>
          )}
          {step.kind === 'finished' && (<>
            <Text elementType="p" slot="subtitle" className="chat-project-dialog-note" role="status">{copyResultText(tally.current, from)[0]}</Text>
            {copyResultText(tally.current, from).slice(1).map(line => <p key={line} className="chat-project-dialog-note">{line}</p>)}
            {moved.current && <p className="chat-project-dialog-note">{sessionMoveResultText(moved.current, from)}</p>}
            {moved.current && sessionMoveSkippedText(moved.current, from) && <p className="chat-project-dialog-note">{sessionMoveSkippedText(moved.current, from)}</p>}
            {step.error && <Alert status="error"><AlertText>{step.error}</AlertText></Alert>}
            {step.stopped && <p className="chat-project-dialog-note">Copy again to carry on: what's already there is skipped, so nothing is copied twice.</p>}
          </>)}
          <ButtonGroup className="chat-archived-confirm-buttons">
            {step.kind === 'finished' ? (<>
              {step.stopped && <Button variant="minimal" onPress={() => { void copy(); }}>Copy again</Button>}
              <Button variant="primary" autoFocus onPress={onClose}>Done</Button>
            </>) : busy ? (
              <Button variant="minimal" onPress={requestStop} isDisabled={stop.current || step.kind === 'moving'}>Stop</Button>
            ) : (<>
              <Button variant="minimal" onPress={onClose}>Cancel</Button>
              {/* Waits for the sessions' count, so a press never misses the option it was about to show. */}
              <Button variant="primary" autoFocus onPress={() => { void copy(); }}
                isDisabled={!plan || sessions.kind === 'counting' || (plan.toCopy === 0 && !willMove)}>
                {primaryLabel(plan?.toCopy ?? 0, willMove && sessions.kind === 'ready' ? sessions.plan.sessions : 0)}
              </Button>
            </>)}
          </ButtonGroup>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
