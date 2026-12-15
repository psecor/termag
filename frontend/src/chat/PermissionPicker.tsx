// What a new session's Claude may do, as an icon pill in New session's bar.
// The two choices are the trust tick's (services/chatTrust.ts on the server):
// Full access records it (bypassPermissions), Read only leaves the session
// read-only until it is trusted from the session. The trigger names the
// choice beside its icon. A worktree session
// gets the same two: its Read only is kept on the session alone, and its pill
// says where Full access comes from.
// Hand-rolled, as the bar's other pills are (ModelPicker); moving them to
// LaunchPad's Menu together is its own change.
import React, { useEffect, useRef } from 'react';
import { Tooltip } from '../components/Tooltip';

export type PermissionChoice = 'read' | 'full';

function LockIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function BoltIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M9 1.8 3.8 9h3.6L6.8 14.2 12.2 7H8.6z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  );
}

const LABEL: Record<PermissionChoice, string> = { read: 'Read only', full: 'Full access' };

/** What each choice means; an automation's runs read the same tick as their tier. */
export function permissionHint(choice: PermissionChoice, scheduled: boolean): string {
  if (scheduled) {
    return choice === 'full'
      ? 'Runs commit and open PRs with nobody watching. Its classifier denies rather than asks.'
      : 'Every run is read-only.';
  }
  return choice === 'full'
    ? 'Runs commands and edits files in its box without asking.'
    : 'Reads the code and answers. No commands or edits until you trust it from the session.';
}

/**
 * A worktree session's own pick: the
 * checkout it branches, the project that checkout is of (null outside
 * projects), whether the checkout has its trust tick, whether the session
 * starts from freshly fetched code, and the branch fetched (origin/<branch>).
 * The words name the checkout and its project, never the box: a checkout is
 * named like a box (`termag-22`).
 */
export interface WorktreePermissions {
  checkout: string;
  project: string | null;
  trusted: boolean;
  fetched: boolean;
  branch?: string | null;
}

/** The project that names the checkout, when it says more than the checkout's own name. */
function projectOf(w: WorktreePermissions): string | null {
  return w.project && w.project !== w.checkout ? w.project : null;
}

function checkoutWords(w: WorktreePermissions): string {
  const project = projectOf(w);
  return project ? `${w.checkout}, your checkout of ${project}` : w.checkout;
}

/** The pill's words for a worktree session: the setting, and where Full access comes from. */
export function worktreePermissionLabel(choice: PermissionChoice, w: WorktreePermissions): string {
  return choice === 'read' ? LABEL.read : `${LABEL.full} · from ${w.checkout}`;
}

/**
 * What each choice means for a worktree session. Read only is this session's
 * own (backend workstreams.chatReadOnly), so the checkout keeps its trust;
 * from a fresh fetch it is read only for good. Full access is the checkout's:
 * New session never trusts a checkout, so on one nobody trusted the session is
 * read only, as the checkout is, until it is trusted from the session.
 */
export function worktreePermissionHint(choice: PermissionChoice, w: WorktreePermissions): string {
  if (choice === 'full') {
    // From a fresh fetch the code that runs is origin's tip, not the checkout's tree: the checkout's trust doesn't vouch
    // for that tip's hooks or MCP config, so it says what Full access grants instead (Bugbot's security review, and the review on #1880).
    if (w.trusted && w.fetched) {
      return `Runs the freshly fetched ${w.branch ? `origin/${w.branch}` : 'code'} with full access, its hooks and MCP servers included.`;
    }
    return w.trusted
      ? `Runs commands and edits files without asking, as ${projectOf(w) ? `${checkoutWords(w)},` : w.checkout} is trusted.`
      // Freshly fetched code from a checkout nobody trusted stays read only for good (backend `fetched`): no lift later.
      : w.fetched
        ? `Not for freshly fetched code from ${w.checkout}, which isn't trusted: it stays read only. Trust ${w.checkout} in one of its sessions first, or start from its checkout under Options.`
        : `Needs ${w.checkout} trusted: start read only, then trust it from the session.`;
  }
  if (w.fetched) return `Reads the code and answers. A worktree of freshly fetched code kept read only stays read only, even if ${w.checkout} is trusted later.`;
  return w.trusted
    ? `Reads the code and answers. No commands or edits until you give this session full access from it; ${w.checkout} keeps its own permissions.`
    : `Reads the code and answers, as ${w.checkout} isn't trusted. Trust it from the session to run commands.`;
}

export function PermissionPicker({ value, onChange, open, onOpenChange, scheduled = false, disabled, checkouts, worktree }: {
  value: PermissionChoice;
  onChange: (choice: PermissionChoice) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scheduled?: boolean;
  disabled?: boolean;
  /** What the choice is for, when that isn't the one repository picked: an environment's checkouts, each at its branch. */
  checkouts?: string[];
  /** A worktree session's own pick: the words name where its permissions come from. */
  worktree?: WorktreePermissions;
}) {
  const label = (choice: PermissionChoice) => (worktree ? worktreePermissionLabel(choice, worktree) : LABEL[choice]);
  const hint = (choice: PermissionChoice) => (worktree ? worktreePermissionHint(choice, worktree) : permissionHint(choice, scheduled));
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    function onPointer(e: PointerEvent) {
      if (!rootRef.current?.contains(e.target as Node)) onOpenChange(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onOpenChange(false);
    }
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onOpenChange]);

  return (
    <div className="chat-compose-model chat-permission" ref={rootRef}>
      <Tooltip content={<><strong>{label(value)}</strong><span className="ui-tooltip-sub">{hint(value)}</span></>}>
      <button
        type="button"
        className="chat-compose-model-btn chat-permission-btn"
        data-choice={value}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={`Permissions: ${label(value)}`}
        disabled={disabled}
        onClick={() => { if (!disabled) onOpenChange(!open); }}
      >
        {value === 'full' ? <BoltIcon /> : <LockIcon />}
        <span className="chat-compose-pill-label">{label(value)}</span>
      </button>
      </Tooltip>
      {open && (
        <div className="chat-compose-model-menu chat-permission-menu" role="listbox" aria-label="Permissions">
          <div className="chat-menu-heading">Permissions</div>
          {checkouts?.length ? (
            <div className="chat-permission-for">For {checkouts.map((c, i) => <span key={c}>{i ? ', ' : ''}<code>{c}</code></span>)}</div>
          ) : null}
          {(['read', 'full'] as const).map(choice => (
            <button
              key={choice}
              type="button"
              role="option"
              aria-selected={choice === value}
              // A worktree of a checkout nobody trusted can't start with full access: New session never trusts a checkout.
              aria-disabled={worktree && choice === 'full' && !worktree.trusted ? true : undefined}
              className="chat-compose-option chat-permission-option"
              onClick={() => {
                if (worktree && choice === 'full' && !worktree.trusted) return;
                onChange(choice); onOpenChange(false);
              }}
            >
              <span className="chat-permission-icon">{choice === 'full' ? <BoltIcon /> : <LockIcon />}</span>
              <span className="chat-permission-text">
                <span>{LABEL[choice]}</span>
                <small>{hint(choice)}</small>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
