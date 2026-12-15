// The redesigned sidebar's Archive: one click,
// with an Undo toast, asking first only when it would stop a box. A checkout's
// last live session goes through the chat archive, whose dry run (GET
// /api/chats/:id/archive-plan) says whether the box stops; any other session
// gets the per-session archive mark (chat/cardActions.ts archiveWay). Undo puts
// it back: the mark cleared, or the chat reopened (its box started again when
// the archive stopped it, which may take a while: the toast says so and the
// reopen is asked again until the box's agent is back). Archiving the session on
// screen leaves it for the sidebar's home; its Undo goes back to it. The card's
// Archive button and the `e` key call the same `archive`. The toast is
// LaunchPad's snackbar and the confirm its alert dialog, both in termag's
// colours (LP_THEME).
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type CSSProperties } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Button, ButtonGroup, Dialog, Heading, Modal, ModalOverlay, SnackbarRegion, Text, Toast, snackbarQueue, toastRegionStyles,
} from '@launchpad-ui/components';
import type { InboxRow } from '../../mobile/inbox';
import { chatsApi, workstreamsApi } from '../../services/api';
import { boxFeed } from '../../services/boxFeed';
import {
  announceChatsChanged, archiveBoxNotice, clearRunningBox, reopenCatchUp, reopenOpensChat, runningBoxFromNotice, saveRunningBox,
} from '../../chat/archive';
import { archiveConfirm, archivedBox, archiveToast, reopenSettling, toastTitle, type ArchiveWay, type ToastTitleContent } from '../../chat/cardActions';
import { toastNode } from './ToastTitle';
import { LP_THEME } from '../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { SIDEBAR_MIN } from '../../chat/sidebarWidth';

// SnackbarRegion spreads its props after its own className, so a className passed to it replaces the region's styles:
// build the full class with LaunchPad's own toastRegionStyles (as ChatNudge.tsx does). sessionCard.css puts it over
// the sidebar's bottom left, above the bottom row.
const REGION_CLASS = toastRegionStyles({ placement: 'bottom', className: `${LP_THEME} sb-toast-region` });
/** LaunchPad's snackbar width (--lp-size-400), and the toast's inset from either side of the sidebar (sessionCard.css). */
const TOAST_WIDTH = 320;
const TOAST_INSET = 12;

/**
 * The sidebar's width, for its toasts: sessionCard.css keeps a toast inside it (--sb-toast-room), never over the chat.
 * The region is portalled to the body, outside the sidebar, so a hidden mark in the sidebar finds it and its width is
 * watched here, in its own component, so a drag of the sidebar's edge re-renders only the region. A toast narrower than
 * LaunchPad's own (TOAST_WIDTH) is marked data-narrow, for tighter spacing. A sidebar narrower than its narrowest width
 * (collapsed to its rail, or hidden) leaves the toast at LaunchPad's width.
 */
export function SidebarSnackbarRegion({ children, fallback }: { children: ComponentProps<typeof SnackbarRegion>['children']; fallback?: boolean }) {
  const mark = useRef<HTMLSpanElement>(null);
  const [room, setRoom] = useState<number | null>(null);
  useEffect(() => (fallback ? undefined : countRegion()), [fallback]);
  useEffect(() => {
    const sidebar = mark.current?.closest<HTMLElement>('.chat-sidebar');
    if (!sidebar) return undefined;
    const read = () => {
      const w = Math.round(sidebar.getBoundingClientRect().width);
      setRoom(w >= SIDEBAR_MIN ? w : null);
    };
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const sized = new ResizeObserver(read);
    sized.observe(sidebar);
    return () => sized.disconnect();
  }, []);
  const style = room === null ? undefined : ({ '--sb-toast-room': `${room}px` } as CSSProperties);
  return (
    <>
      <span ref={mark} hidden />
      <SnackbarRegion className={REGION_CLASS} aria-label="Sidebar notices" style={style}
        data-narrow={room !== null && room - 2 * TOAST_INSET < TOAST_WIDTH ? '' : undefined}>
        {children}
      </SnackbarRegion>
    </>
  );
}
// The Projects card view's region (useCardActions' `ui`) is the only one, so a sidebar showing the tabs had none, and
// the global queue's toasts that aren't an archive's (sidebarToastActions.ts: "Jo removed you")
// went unseen there. SidebarToastsFallback draws one only while no other region is up: two would show each toast twice.
let regions = 0;
const regionListeners = new Set<() => void>();
function countRegion(): () => void {
  regions += 1;
  regionListeners.forEach(l => l());
  return () => { regions -= 1; regionListeners.forEach(l => l()); };
}
function onRegions(l: () => void): () => void {
  regionListeners.add(l);
  return () => { regionListeners.delete(l); };
}

/** The sidebar's toast region when the Projects card view's isn't mounted (the tabs view). */
export function SidebarToastsFallback() {
  const others = useSyncExternalStore(onRegions, () => regions);
  if (others > 0) return null;
  return (
    <SidebarSnackbarRegion fallback>
      {({ toast }) => (
        <Toast toast={toast} variant="snackbar" className="sb-toast" />
      )}
    </SidebarSnackbarRegion>
  );
}

const UNDO_MS = 8000;
/** Where archiving the session on screen leaves the person: the sidebar's home. */
const LEFT_TO = '/';
const REOPEN_POLL_MS = 5000;
const REOPEN_TRIES = 36;

export interface ArchiveTarget {
  row: Pick<InboxRow, 'key' | 'projectId' | 'workstream' | 'workstreamId'>;
  /** The card's title, for the toast and the confirm. */
  title: string;
  way: ArchiveWay;
  /** The checkout, for a box the archive couldn't stop (chat/archive.ts's running-box recovery). */
  project: { id: string; name: string; instanceId?: string | null };
  /** The session is the one on screen: archiving it leaves for the home, and Undo comes back. */
  open: boolean;
  href: string;
  /** The name of a session under this one that is working or open, which keeps it in the list after the archive. */
  stays?: string | null;
}

const errorText = (err: unknown, fallback: string): string =>
  (err as { response?: { data?: { error?: string } } })?.response?.data?.error || (err instanceof Error ? err.message : '') || fallback;

export function useCardActions({ reloadProjects }: { reloadProjects: () => Promise<unknown> }): {
  archive: (t: ArchiveTarget) => void;
  /** The session an archive (or its confirm) is under way for. */
  busy: ReadonlySet<string>;
  /** A toast of the sidebar's own (the card menu's Copy link). */
  notify: (content: { title: ToastTitleContent; description?: string; status: 'info' | 'error' }) => void;
  /** The toast region and the confirm, drawn once with the list. */
  ui: React.ReactNode;
} {
  const navigate = useNavigate();
  // The sessions an archive is under way for: a ref, so two clicks before a render can't both start one, and a state
  // for the buttons. Held from the click through the dry run, the confirm and the archive itself.
  const busyRef = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [confirm, setConfirm] = useState<{ target: ArchiveTarget; box: string | null } | null>(null);
  const undos = useRef(new Map<string, () => void>());
  const reload = useCallback(() => reloadProjects().catch(() => { /* the list's own alert says so */ }), [reloadProjects]);
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  // Where the person is now, so an Undo that lands later goes back to the session only if they're still where the
  // archive left them; and Undo's retries, which stop with the list.
  const location = useLocation();
  const here = useRef('');
  here.current = `${location.pathname}${location.search}`;
  const retries = useRef(new Set<number>());
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    const pending = retries.current;
    return () => { live.current = false; for (const id of pending) window.clearTimeout(id); pending.clear(); };
  }, []);
  const later = (fn: () => void, ms: number) => {
    const id = window.setTimeout(() => { retries.current.delete(id); if (live.current) fn(); }, ms);
    retries.current.add(id);
  };
  // Back to the session Undo brought back, if it was the one on screen and the person hasn't gone anywhere since.
  const backTo = (t: ArchiveTarget, state?: unknown) => {
    if (t.open && here.current === LEFT_TO) navigate(t.href, state ? { state } : undefined);
  };

  const mark = (key: string, on: boolean) => {
    if (on) busyRef.current.add(key); else busyRef.current.delete(key);
    setBusy(new Set(busyRef.current));
  };
  const say = (content: { title: ToastTitleContent; description?: string; status: 'info' | 'error' }, undo?: () => void) => {
    const key = snackbarQueue.add({ ...content, title: toastNode(content.title) }, { timeout: UNDO_MS, onClose: () => { undos.current.delete(key); } });
    if (undo) undos.current.set(key, undo);
  };

  // Undo of a chat archive: reopen, and again while the box comes back up (the parked turn is dropped only once its
  // agent is connected, so the row stays archived until then: chat/archive.ts reopenOpensChat), or while it's still on
  // its way down. Once reopened it goes as Archived's Reopen does (ArchivedChats.tsx openReopened): back in the live
  // list before its recovery goes or it's opened, opened with the box's catch-up state, and the box shown starting.
  const reopen = async (t: ArchiveTarget, tries = 0): Promise<void> => {
    const name = toastTitle(t.title, t.row.workstream);
    const again = () => {
      if (tries === 0) say({ title: { lead: 'Bringing', name, tail: 'back' }, description: 'Its box is on its way; it reappears once the box is up.', status: 'info' });
      if (tries < REOPEN_TRIES) { later(() => { void reopen(t, tries + 1); }, REOPEN_POLL_MS); return; }
      say({ title: { lead: "Couldn't bring", name, tail: 'back yet' }, description: 'Its box is taking a while. Reopen it from Archived once it is up.', status: 'error' });
    };
    let res: Awaited<ReturnType<typeof chatsApi.reopen>>;
    try {
      res = await chatsApi.reopen(t.project.id);
    } catch (err) {
      // Undo straight after a stop: the box is still stopping, and the reopen waits for it to settle.
      if (reopenSettling(err)) { again(); return; }
      say({ title: { lead: "Couldn't bring", name, tail: 'back' }, description: `${errorText(err, 'The reopen failed')}. Reopen it from Archived.`, status: 'error' });
      return;
    }
    if (!reopenOpensChat(res)) { again(); return; }
    try {
      await reloadProjects();
    } catch {
      // Reopened, but the list didn't land: opening it now would find no conversation. It is live on the server
      // all the same, so its running-box recovery goes (or the chat would read as archived on its next visit).
      clearRunningBox(t.project.id);
      announceChatsChanged();
      say({ title: { lead: 'Back:', name }, description: "The list didn't refresh; reload the page to see it.", status: 'info' });
      return;
    }
    clearRunningBox(t.project.id);
    const catchUp = reopenCatchUp(res.box);
    backTo(t, catchUp);
    await boxFeed.reload();
    const box = res.box;
    if (catchUp && box) {
      const current = boxFeed.getSnapshot().find(b => b.id === box.id);
      if (current && current.status !== 'starting') boxFeed.upsert({ ...current, status: 'starting' });
    }
    announceChatsChanged();
  };
  const unmark = async (t: ArchiveTarget) => {
    if (!t.row.workstreamId) return;
    try {
      await workstreamsApi.explorerArchive(t.row.projectId, t.row.workstreamId, false);
      await reload();
      backTo(t);
    } catch (err) {
      say({ title: { lead: "Couldn't bring", name: toastTitle(t.title, t.row.workstream), tail: 'back' }, description: `${errorText(err, 'The unarchive failed')}. Unarchive it from Archived.`, status: 'error' });
    }
  };

  // The archive itself; the session is already marked busy.
  const run = async (t: ArchiveTarget, stopping: string | null) => {
    try {
      if (t.way === 'session') {
        await workstreamsApi.explorerArchive(t.row.projectId, t.row.workstreamId!, true);
        if (t.open) navigate(LEFT_TO);
        await reload();
        say(archiveToast(t.title, null, t.row.workstream, t.stays), () => { void unmark(t); });
        return;
      }
      const res = await chatsApi.archive(t.project.id);
      announceChatsChanged();
      void boxFeed.reload();
      const box = archivedBox(res.box, stopping);
      // A box left running (a stop that failed, others still on it, a self-managed host): Archived offers "Box still
      // running", as the chat's own archive does.
      const notice = archiveBoxNotice(res.box);
      if (!notice.leave) saveRunningBox(runningBoxFromNotice(t.project, notice));
      // Off the session before the list reloads: the reload drops the archived checkout, and the route would show
      // "This session is not in your project list" until the navigation (a flicker).
      if (t.open) navigate(LEFT_TO);
      await reload();
      say(archiveToast(t.title, box, t.row.workstream), () => { void reopen(t); });
    } catch (err) {
      say({ title: { lead: "Couldn't archive", name: toastTitle(t.title, t.row.workstream) }, description: errorText(err, 'The archive failed'), status: 'error' });
    } finally {
      mark(t.row.key, false);
    }
  };

  // One confirm at a time: a newer one (two dry runs that both ask) replaces it, and the one it replaces lets go of
  // its card, which can be archived again.
  const ask = (next: { target: ArchiveTarget; box: string | null }) => setConfirm(prev => {
    if (prev && prev.target.row.key !== next.target.row.key) mark(prev.target.row.key, false);
    return next;
  });
  const archive = (t: ArchiveTarget) => {
    if (busyRef.current.has(t.row.key)) return;
    mark(t.row.key, true);
    if (t.way === 'session') { void run(t, null); return; }
    // The dry run: ask first only when the box would stop. One that can't be read asks too, since it may.
    chatsApi.archivePlan(t.project.id)
      .then(plan => {
        if (plan.box.action === 'stop') ask({ target: t, box: plan.box.name });
        else void run(t, null);
      })
      .catch(() => ask({ target: t, box: null }));
  };
  const cancel = () => {
    if (confirm) mark(confirm.target.row.key, false);
    setConfirm(null);
  };

  const words = confirm ? archiveConfirm(confirm.target.title, confirm.box) : null;
  const ui = (
    <>
      <SidebarSnackbarRegion>
        {({ toast }) => (
          <Toast toast={toast} variant="snackbar" className="sb-toast">
            {undos.current.has(toast.key) && (
              <ButtonGroup className="sb-toast-actions">
                <Button variant="default" size="small" onPress={() => {
                  const undo = undos.current.get(toast.key);
                  snackbarQueue.close(toast.key);
                  undo?.();
                }}>Undo</Button>
              </ButtonGroup>
            )}
          </Toast>
        )}
      </SidebarSnackbarRegion>
      {confirm && words && (
        <ModalOverlay isOpen isDismissable onOpenChange={o => { if (!o) cancel(); }} className={LP_THEME}>
          <Modal size="small" className="chat-archived-confirm">
            <Dialog role="alertdialog" className="chat-archived-confirm-dialog">
              <Heading slot="title" level={2} size="medium">{words.heading}</Heading>
              <Text elementType="p" slot="subtitle">{words.body}</Text>
              <ButtonGroup className="chat-archived-confirm-buttons">
                <Button variant="minimal" onPress={cancel}>Cancel</Button>
                <Button variant="primary" autoFocus onPress={() => {
                  const c = confirm;
                  setConfirm(null);
                  void run(c.target, c.box);
                }}>{words.confirm}</Button>
              </ButtonGroup>
            </Dialog>
          </Modal>
        </ModalOverlay>
      )}
    </>
  );
  return { archive, busy, notify: content => say(content), ui };
}
