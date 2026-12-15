// One space file in the simple UI's main pane (/chat/f/<space>/<path>),
// opened from the file explorer, the sidebar
// or a space link in a reply. The server signs a 30-minute presigned S3 URL
// and says how to show it. PDFs are the src
// of an unsandboxed iframe and the browser's own viewer renders them. Text
// and code are fetched (the first CODE_VIEW_MAX_BYTES) and shown by CodeView:
// line numbers, highlight.js, a wrap toggle; a .mmd or .mermaid file is its
// Mermaid diagram (chat/MermaidBlock.tsx), source a toggle away. Images are an <img> scaled to
// fit (a phone's frame shows one at full size, cut off), and video and audio
// the browser's player, inline (an iframe of a video goes full screen on an
// iPhone). A touch screen gets
// an Open PDF button instead of a framed PDF: iOS Safari draws only the
// first page in a frame and Android Chrome draws nothing. Markdown, HTML and SVG are signed as
// plain text and fetched: Markdown is rendered by the chat's renderer (text
// only, no HTML; an image of a file in this space is shown, any other is linked and never
// fetched, SpaceMarkdownImage.tsx), HTML is the srcdoc of an iframe
// sandboxed with no allowances (no scripts, an opaque origin), SVG is a data:
// URL in an <img>. Types the browser can't show are a download. A path
// that names a folder, not a file (a folder's link without its trailing
// slash), opens that folder in the space's explorer instead, in the same
// tab (chat/openItems.ts folderHref). The space's
// explorer is the side panel's Files tab, and Tools opens it, as does a folder
// of the header's breadcrumb, with that folder open. A file picked
// in the explorer replaces this one in the same tab. The breadcrumb is the
// header's only title line. Reload and Download are icons (named by their
// aria-label, with a tooltip on hover or focus). The buttons go Reload,
// Download, Share | 🔗, then Tools, beside the panel it opens, as in every
// chat header; on a phone (or a header too narrow for them) they are under ⋮
// in the same order, as an agent's actions are. Copy link answers on the button
// pressed (🔗, or ⋮ for its menu's): a check and "Link copied" in its tooltip for a
// moment, or "Couldn't copy the link", and the same to a screen reader. The back arrow at the
// header's left, before the breadcrumb and the same button as Reload, closes
// the file's tab and goes back to the tab shown before it (TabClose.tsx).
// Under space-dashboards-enabled a *.ui.json or *.ui.jsonl file is drawn as a dashboard, view-only, from the chat's
// generative UI catalog (SpaceDashboard.tsx).
// Under agent-processes-enabled a *.bpmn file is its diagram (chat/bpmnView.tsx, bpmn-js), laid out first when it has
// no BPMNDI, source a toggle away.
// The same view is a side panel's file tab (project-files-enabled, SidePanel.tsx: `file` and `inPanel`), beside
// the chat: there it has no Back and Forward, sessions button, Tools, Close or chat about the file, which the page
// beside it has. Like every panel tab it ends in Expand and Open in new window: Expand opens the file's page in
// the main pane, keeping the tab, and that page has Back to panel in Expand's place; Open in new window opens the file
// in a window of its own (chat/fileWindow.ts), with just its own actions and Bring it back. Its page comments picked to send to an
// agent go as a card in the composer of the chat beside it (page-comments-send-enabled, CommentsCard.tsx).
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { spacesApi, type SpaceViewUrl } from '../../services/api';
import { Dialog } from '../../components/Dialog';
import { announceShared, linkAudience, skipShareConfirm, skipsShareConfirm } from '../../chat/fileShare';
import { downloadFile, errorMessage } from '../../services/spaceTransfer';
import { formatBytes, PAGE_HTML_MAX_BYTES, spaceFileLink, TEXT_PREVIEW_MAX_BYTES } from '../../utils/spaces';
import { Markdown } from '../../chat/Markdown';
import { fetchesText, fileCrumbs, fileShow, foldedCrumbs, headerNeedsMenu, showsAsCode, svgDataUrl, type FileShow } from '../../chat/fileExplorer';
import { CODE_VIEW_MAX_BYTES } from '../../chat/codeView';
import { CodeView } from './CodeView';
import { MermaidBlock } from '../../chat/MermaidBlock';
import { isMermaidPath } from '../../chat/mermaidFence';
import { BpmnBlock } from '../../chat/bpmnView';
import { isBpmnPath } from '../../chat/bpmnPath';
import { LiveCue, useSpaceFileLive } from './SpaceFileLive';
import { isDashboardPath } from '../../chat/spaceDashboard';
import { SpaceDashboard } from './SpaceDashboard';
import { REPLAY_BLOCK_CLASS } from '../../observability';
import { ChatHistoryButton, SidePanelButton, useChatChrome } from './chatChrome';
import { ChatNavButtons } from './ChatNavButtons';
import { CloseTabButton, useBackToPanel, useCloseTabs, useTabGroups } from './TabClose';
import { isFileWindow, openFileWindow } from '../../chat/fileWindow';
import { Button } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { FLAGS, useFlag } from '../../flags';
import { MarkdownComments } from '../../pageComments/MarkdownSurface';
import { PageComments } from '../../pageComments/PageComments';
import { PageFocusContext, parsePageFocus } from '../../pageComments/pageFocus';
import { PageFrame } from '../../pageComments/PageFrame';
import type { FramePin } from '../../pageComments/frameProtocol';
import { menuButtonKeys, useCoarsePointer, useContextMenu, type MenuTrigger } from './ContextMenu';
import { FileComposeLinks, SpaceFileChat } from './FileChat';
import { SpaceMarkdownImages } from './SpaceMarkdownImage';
import { folderHref, itemHref, tabForRoute } from '../../chat/openItems';
import { useSimpleDataIfAny } from './simpleData';
import { retip } from './Tooltips';
import { PaneInboxBell } from './InboxBell';

type Loaded =
  | { state: 'loading' }
  | { state: 'gone'; notShared?: boolean }
  | { state: 'error'; text: string }
  | { state: 'ok'; url: string; size: number; type: string; show: FileShow; text?: string; truncated?: boolean; readMax?: number };

type ShareState = NonNullable<SpaceViewUrl['share']>;

/** How long Copy link's answer shows: a failure a little longer, to be read. */
const COPY_SHOWN_MS = { copied: 1500, failed: 3000 } as const;
const COPY_WORDS = { copied: 'Link copied', failed: "Couldn't copy the link" } as const;
/** The button's own text, where it has some (no Share beside it). */
const COPY_SHORT = { copied: 'Copied', failed: "Couldn't copy" } as const;

function localStore(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

function LockIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function PeopleIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <circle cx="6" cy="5.5" r="2.3" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M1.8 13.5c.4-2.4 2.1-3.8 4.2-3.8s3.8 1.4 4.2 3.8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M10.6 3.4a2.3 2.3 0 0 1 0 4.3M12.2 9.9c1.1.5 1.8 1.7 2 3.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function LinkIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M6.8 9.2a2.8 2.8 0 0 0 4 0l2-2a2.8 2.8 0 0 0-4-4l-.7.7M9.2 6.8a2.8 2.8 0 0 0-4 0l-2 2a2.8 2.8 0 0 0 4 4l.7-.7"
        fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/** Turning sharing on: who will be able to see the file, and "Don't ask again" for this space. */
function ShareConfirm({ name, space, onCancel, onConfirm }: { name: string; space: string; onCancel: () => void; onConfirm: (dontAsk: boolean) => void }) {
  const [dontAsk, setDontAsk] = useState(false);
  return (
    <Dialog title={`Share ${name} with everyone on termag?`} onClose={onCancel} className="fv-share-dialog">
      <p className="confirm-message">
        Anyone who can sign in to termag will be able to open and download this file from its link.
        They won't see the rest of {space} and can't change anything.
      </p>
      <label className="fv-share-skip">
        <input type="checkbox" checked={dontAsk} onChange={e => setDontAsk(e.target.checked)} />
        Don't ask again for files in {space}
      </label>
      <div className="confirm-actions">
        <button type="button" className="confirm-btn confirm-btn-cancel" onClick={onCancel}>Cancel</button>
        <button type="button" className="confirm-btn confirm-btn-primary" onClick={() => onConfirm(dontAsk)} autoFocus>Share file</button>
      </div>
    </Dialog>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M3.2 8.4 6.4 11.4 12.8 4.8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ExpandIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M9.5 2.5h4v4M13.5 2.5 8.5 7.5M6.5 13.5h-4v-4M2.5 13.5l5-5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Expand's arrows turned inward. */
function BackToPanelIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M13.5 2.5 9 7M9 3.5V7h3.5M2.5 13.5 7 9M3.5 9H7v3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function PopOutIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/**
 * The right end of a file's own window (Open in new window): back to the window it came from, which still shows the
 * file. A window opened some other way (its link pasted) can't close itself, so it becomes the file's page instead.
 * LaunchPad's Button, as the header's Close is LaunchPad's IconButton.
 */
function BringItBack({ href }: { href: string }) {
  const navigate = useNavigate();
  return (
    <Button variant="minimal" className={`fv-bring-back ${LP_THEME}`} onPress={() => {
      try { window.opener?.focus(); } catch { /* another origin's: nothing to focus */ }
      window.close();
      window.setTimeout(() => { if (!window.closed) navigate(href, { replace: true }); }, 150);
    }}>Bring it back</Button>
  );
}

function ReloadIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.5-3.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M12 1.8v3.1H8.9" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function DownloadIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M8 2v8M4.8 7 8 10.2 11.2 7" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M2.5 11v1.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V11" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/**
 * The header's title: `space / folder / … / file` on one line, ending in the
 * file. Without room, folders from the space inward fold into one "…" whose
 * menu lists them (foldedCrumbs, measured on a hidden copy of the whole
 * path). A folder (or the space) opens Files in Tools with it open.
 */
function FileBreadcrumb({ space, path, revealDir, onFoldedWidth }: {
  space: string; path: string; revealDir?: (dir: string) => void;
  /** The width of `… / file`, the least this breadcrumb can show without cutting the name. */
  onFoldedWidth?: (px: number) => void;
}) {
  const crumbs = fileCrumbs(space, path);
  const navRef = useRef<HTMLElement>(null);
  const measureRef = useRef<HTMLOListElement>(null);
  const [folded, setFolded] = useState(0);
  const menu = useContextMenu();
  useLayoutEffect(() => {
    const nav = navRef.current;
    const measure = measureRef.current;
    if (!nav || !measure) return;
    const fit = () => {
      const widths = [...measure.children].map(el => Math.ceil(el.getBoundingClientRect().width));
      const ellipsis = widths.pop() ?? 0;
      setFolded(foldedCrumbs(widths, ellipsis, nav.clientWidth));
      onFoldedWidth?.(ellipsis + (widths[widths.length - 1] ?? 0));
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(fit);
    ro.observe(nav);
    ro.observe(measure);
    return () => ro.disconnect();
  }, [space, path, !!revealDir]);

  const label = (c: (typeof crumbs)[number]) => c.dir == null ? (
    <span className="fv-crumb fv-crumb-current" aria-current="page" data-tip={`${space}/${path}`}>{c.label}</span>
  ) : revealDir ? (
    <button type="button" className="fv-crumb fv-crumb-link" data-tip={`Show ${c.dir || `${space}/`} in Files`} onClick={() => revealDir(c.dir)}>{c.label}</button>
  ) : (
    <span className="fv-crumb">{c.label}</span>
  );
  const sep = <span className="fv-crumb-sep" aria-hidden="true">/</span>;
  const cls = (i: number) => i === 0 ? 'fv-crumb-space' : i === crumbs.length - 1 ? 'fv-crumb-file' : 'fv-crumb-dir';
  const spaceFolded = folded >= crumbs.length - 1;
  const hidden = spaceFolded ? crumbs.slice(0, -1) : crumbs.slice(1, 1 + folded);
  const hiddenNames = hidden.map(c => c.label).join(' / ');
  const openHidden = (e: MenuTrigger) => menu.open(e, 'Hidden folders', hidden.map(c => ({ label: c.label, onSelect: () => revealDir?.(c.dir ?? '') })));
  const start = spaceFolded ? crumbs.length - 1 : 1 + folded;
  return (
    <nav ref={navRef} className="fv-crumbs" aria-label="File path">
      <ol>
        {!spaceFolded && <li className={cls(0)}>{label(crumbs[0])}</li>}
        {folded > 0 && (
          <li className="fv-crumb-fold">
            {!spaceFolded && sep}
            {revealDir ? (
              <button type="button" className="fv-crumb fv-crumb-link fv-crumb-more" aria-haspopup="menu"
                aria-label={`More of the path: ${hiddenNames}`}
                data-tip={hiddenNames}
                onPointerDown={e => { e.currentTarget.dataset.pointer = e.pointerType; }}
                onClick={e => openHidden(e)} onKeyDown={menuButtonKeys(e => openHidden(e))}>…</button>
            ) : (
              <span className="fv-crumb"><span aria-hidden="true">…</span><span className="chat-sr">{hiddenNames}</span></span>
            )}
          </li>
        )}
        {crumbs.slice(start).map((c, j) => {
          const i = start + j;
          return <li key={i} className={cls(i)}>{sep}{label(c)}</li>;
        })}
      </ol>
      <ol ref={measureRef} className="fv-crumbs-measure" aria-hidden="true">
        {crumbs.map((c, i) => (
          <li key={i} className={cls(i)}>
            {i > 0 && sep}
            <span className={`fv-crumb${c.dir == null ? ' fv-crumb-current' : revealDir ? ' fv-crumb-link' : ''}`}>{c.label}</span>
          </li>
        ))}
        <li className="fv-crumb-fold">{sep}<span className={`fv-crumb${revealDir ? ' fv-crumb-link fv-crumb-more' : ''}`}>…</span></li>
      </ol>
      {menu.menu}
    </nav>
  );
}

/** A deleted file's Close, in place: its tab goes, as the Files tool's Open list closes one. Nothing outside the tabs. */
function GoneClose({ name }: { name: string }) {
  const tab = useSimpleDataIfAny()?.activeTab ?? null;
  return tab ? <GoneCloseTab name={name} tab={tab} /> : null;
}

function GoneCloseTab({ name, tab }: { name: string; tab: string }) {
  const close = useCloseTabs(useTabGroups());
  // In LaunchPad's theme whether or not the chrome refresh scopes the page (ChatApp adds it only with the refresh).
  return <Button size="small" variant="default" className={`${LP_THEME} fv-gone-close`} aria-label={`Close ${name}`} onPress={() => close([tab])}>Close</Button>;
}

/** A shared page's reader gets no comment layer, and so no pins. */
const NO_PINS: FramePin[] = [];

export function SpaceFileView({ file, inPanel }: {
  /** The file, for a side panel's file tab; else the route's. */
  file?: { space: string; path: string };
  /** Shown in a side panel's file tab: Expand opens this file's page in the main pane. */
  inPanel?: { openInMain: () => void };
} = {}) {
  const params = useParams();
  const space = file?.space ?? params.space ?? '';
  const path = file?.path ?? params['*'] ?? '';
  const navigate = useNavigate();
  const { search, key: navKey } = useLocation();
  // The tab showing this file (the route's ?tab=, or the one the route opened for a pasted link): a folder takes it over.
  const routeActiveTab = useSimpleDataIfAny()?.activeTab ?? null;
  const tabShown = tabForRoute(search) ?? routeActiveTab;
  // `?thread=` (an inbox item's link): the comment layer opens that thread. Not in a
  // side panel's file tab, whose URL is the main view's.
  const focus = useMemo(() => (inPanel ? null : parsePageFocus(new URLSearchParams(search), navKey)), [inPanel, search, navKey]);
  const tabRef = useRef(tabShown);
  tabRef.current = tabShown;
  const [loaded, setLoadedNow] = useState<Loaded>({ state: 'loading' });
  // Under project-files-enabled a deleted file offers to close its tab in place.
  const freshFiles = useFlag(FLAGS.projectFiles, false);
  // An HTML file's own scripts, and comments on it.
  const pageComments = useFlag(FLAGS.pageComments, false);
  // A *.ui.json or *.ui.jsonl file as a dashboard, view-only.
  const dashboards = useFlag(FLAGS.spaceDashboards, false);
  // A *.bpmn file as its diagram (chat/bpmnView.tsx).
  const processes = useFlag(FLAGS.agentProcesses, false);
  // A commented page is read whole, as its /files/ link shows it (up to the link's 10 MiB), not cut at the preview cap.
  const htmlMax = pageComments ? PAGE_HTML_MAX_BYTES : TEXT_PREVIEW_MAX_BYTES;
  // Copy link's answer, for COPY_SHOWN_MS: the button pressed (🔗, or ⋮ whose menu closed on Copy link) shows a check
  // and says so in its tooltip, and the status line says it to a screen reader. A refused clipboard says that.
  const [copy, setCopy] = useState<{ result: 'copied' | 'failed'; from: 'link' | 'more' } | null>(null);
  const copyTimer = useRef<number | undefined>(undefined);
  const linkRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const [reloads, setReloads] = useState(0);
  // The file's sharing as the server last said, and whether the viewer reached the space through a share
  // (not a member). Each is kept with what it was read for, so another file or space shows neither until it loads.
  const [shareFor, setShareFor] = useState<{ space: string; path: string; state: ShareState | null } | null>(null);
  const [accessFor, setAccessFor] = useState<{ space: string; viaShare: boolean } | null>(null);
  const share = shareFor?.space === space && shareFor.path === path ? shareFor.state : null;
  const known = accessFor?.space === space;
  const viaShare = known && accessFor.viaShare;
  const member = known && !accessFor.viaShare;
  // The Share confirmation, kept with the file it asks about: opening another file drops it rather than share that one.
  const [confirmFor, setConfirmFor] = useState<{ space: string; path: string } | null>(null);
  const confirming = confirmFor?.space === space && confirmFor.path === path;
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const { sidePanel } = useChatChrome();
  const coarse = useCoarsePointer();
  // A file's own window (chat/fileWindow.ts): just the file and its own actions, with Bring it back. `page` is the
  // main pane's page, the one with the tab controls (history, Back and Forward, Tools, Close) and the chat.
  const inWindow = !inPanel && isFileWindow(search);
  const page = !inPanel && !inWindow;
  const backToPanel = useBackToPanel();
  // Not on a phone, where a popup is just another tab.
  const canPopOut = !inWindow && !coarse;
  const more = useContextMenu();
  // Too narrow for the buttons beside `… / file` (Tools open at 1024px, say): the phone's ⋮ layout.
  // Measured on the header itself, not the viewport; the buttons stay laid out (unseen) to be measured.
  const headerRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const wideRef = useRef<HTMLSpanElement>(null);
  const [foldedWidth, setFoldedWidth] = useState(0);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const header = headerRef.current;
    const title = titleRef.current;
    const wide = wideRef.current;
    if (!header || !title || !wide) return;
    const fit = () => {
      if (!header.clientWidth) return;
      const width = (el: Element) => el.getBoundingClientRect().width;
      const hs = getComputedStyle(header);
      const gap = parseFloat(hs.columnGap) || 0;
      let room = header.clientWidth - (parseFloat(hs.paddingLeft) || 0) - (parseFloat(hs.paddingRight) || 0) - gap;
      for (const el of header.children) {
        if (el !== title && el !== actionsRef.current && width(el) > 0) room -= width(el) + gap;
      }
      // Expand (or Back to panel), Open in new window, Close and Bring it back sit in the actions but outside the
      // folding group, and always show: keep their room.
      const actionsGap = actionsRef.current ? parseFloat(getComputedStyle(actionsRef.current).columnGap) || 0 : 0;
      for (const el of actionsRef.current?.querySelectorAll('.fv-shared, .chat-page-close, .fv-bring-back') ?? []) {
        if (width(el) > 0) room -= width(el) + actionsGap;
      }
      const titleGap = parseFloat(getComputedStyle(title).columnGap) || 0;
      for (const el of title.children) {
        if (!el.classList.contains('fv-crumbs') && width(el) > 0) room -= width(el) + titleGap;
      }
      setCompact(headerNeedsMenu(room, Math.ceil(width(wide)), foldedWidth));
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(fit);
    ro.observe(header);
    ro.observe(wide);
    return () => ro.disconnect();
  }, [foldedWidth, member, share, inWindow, Boolean(backToPanel), canPopOut]); // eslint-disable-line react-hooks/exhaustive-deps
  // A change to this file reloads it in place (SpaceFileLive.tsx).
  const live = useSpaceFileLive<Loaded>({ space, path, loaded, setLoaded: setLoadedNow, reload: () => setReloads(n => n + 1), gone: { state: 'gone' } });
  const setLoaded = live.setLoaded;
  // Another file drops the Share confirmation for good, so coming back doesn't reopen it; a live reload in place keeps it.
  useEffect(() => { setConfirmFor(null); }, [space, path]);

  useEffect(() => {
    let cancelled = false;
    let viaLink = false;
    setLoaded({ state: 'loading' });
    setShareError(null);
    (async () => {
      let signed: SpaceViewUrl;
      let shared = false;
      try {
        signed = await spacesApi.view(space, path);
      } catch (err) {
        // Not a member (or no such space): the file may still be shared with termag.
        const r = (err as { response?: { data?: { code?: string }; status?: number } })?.response;
        if (r?.data?.code === 'file_not_found' && !cancelled) setAccessFor({ space, viaShare: false });
        if (r?.status !== 404 || r.data?.code === 'file_not_found') throw err;
        viaLink = true;
        signed = await spacesApi.sharedView(space, path);
        shared = true;
      }
      if (cancelled) return;
      setAccessFor({ space, viaShare: shared });
      setShareFor({ space, path, state: signed.share ?? null });
      const show = fileShow(signed.view);
      const type = signed.view?.contentType ?? '';
      if (!fetchesText(show, type)) {
        if (!cancelled) setLoaded({ state: 'ok', url: signed.url, size: signed.size, type, show });
        return;
      }
      const max = showsAsCode(show, type) ? CODE_VIEW_MAX_BYTES : show?.kind === 'html' ? htmlMax : TEXT_PREVIEW_MAX_BYTES;
      const capped = signed.size > max;
      const res = await fetch(signed.url, capped ? { headers: { Range: `bytes=0-${max - 1}` } } : {});
      if (!res.ok && res.status !== 206) throw new Error(`The file could not be read (${res.status})`);
      const text = await res.text();
      if (!cancelled) setLoaded({ state: 'ok', url: signed.url, size: signed.size, type, show, text, truncated: capped, readMax: max });
    })().catch(async err => {
      if (cancelled) return;
      const code = (err as { response?: { data?: { code?: string }; status?: number } })?.response;
      if (code?.data?.code === 'file_not_found' || code?.status === 404) {
        // A member's path with no file may be a folder: shown in the explorer, in this tab.
        const folder = !viaLink && await spacesApi.tree(space, `${path}/`)
          .then(t => t.dirs.length > 0 || t.files.length > 0, () => false);
        if (cancelled) return;
        // A side panel's tab has no page to take over: a folder there is no file.
        // Not in a file's own window, which keeps out of the tabs (Cursor Bugbot, #2846): there a folder shows as gone.
        if (folder && page) navigate(folderHref(space, `${path}/`, tabRef.current), { replace: true });
        else setLoaded({ state: 'gone', notShared: viaLink });
      } else setLoaded({ state: 'error', text: errorMessage(err, 'Could not open the file') });
    });
    return () => { cancelled = true; };
  }, [space, path, reloads]);
  // Page comments turning on mid-view reads an open HTML page again, whole, if it was cut (Devin): judged by the cap
  // each read used, so a read still in flight when the flag turns on is caught when it lands (Bugbot). Nothing else
  // reloads, so a playing video or audio file goes on playing.
  useEffect(() => {
    if (loaded.state === 'ok' && loaded.show?.kind === 'html' && loaded.truncated && (loaded.readMax ?? htmlMax) < htmlMax) setReloads(n => n + 1);
  }, [htmlMax, loaded]);

  const copyLink = (from: 'link' | 'more') => {
    const done = (result: 'copied' | 'failed') => {
      window.clearTimeout(copyTimer.current);
      setCopy({ result, from });
      copyTimer.current = window.setTimeout(() => setCopy(null), COPY_SHOWN_MS[result]);
    };
    try {
      const wrote = navigator.clipboard?.writeText(spaceFileLink(window.location.origin, import.meta.env.BASE_URL, space, path));
      if (!wrote) done('failed');
      else wrote.then(() => done('copied'), () => done('failed'));
    } catch { done('failed'); }
  };
  // The tooltip of the button pressed says what happened, though the press hid it; back to its own once that's done.
  const copyShownOn = useRef<HTMLButtonElement | null>(null);
  // Leaving the view mid-answer: no timer left, and no "Link copied" left on screen.
  useEffect(() => () => { window.clearTimeout(copyTimer.current); retip(copyShownOn.current, true); }, []);
  useEffect(() => {
    if (copy) {
      copyShownOn.current = copy.from === 'link' ? linkRef.current : moreRef.current;
      retip(copyShownOn.current);
    } else {
      retip(copyShownOn.current, true);
      copyShownOn.current = null;
    }
  }, [copy]);
  const download = () => { void downloadFile(space, path).catch(() => {}); };

  const shared = share?.shared === true;
  const canShare = share?.canShare === true && member && loaded.state !== 'gone';
  const setSharing = async (on: boolean) => {
    setShareBusy(true);
    setShareError(null);
    try {
      const next = on ? await spacesApi.share(space, path) : await spacesApi.unshare(space, path);
      setShareFor(s => s?.space === space && s.path === path ? { space, path, state: { ...next, canShare: s.state?.canShare ?? true } } : s);
      announceShared(space, path, next.shared);
    } catch (err) {
      setShareError(errorMessage(err, on ? 'Could not share the file' : 'Could not make the file private'));
    } finally {
      setShareBusy(false);
    }
  };
  const toggleShare = () => {
    if (shareBusy) return;
    if (shared) { void setSharing(false); return; }
    if (skipsShareConfirm(localStore(), space)) { void setSharing(true); return; }
    setConfirmFor({ space, path });
  };
  const copied = copy?.result === 'copied';
  const copyWords = copy ? COPY_WORDS[copy.result] : null;
  const copyLabel = copyWords ?? `Copy link (${linkAudience(shared || viaShare)})`;

  const name = path.slice(path.lastIndexOf('/') + 1);
  const show = loaded.state === 'ok' ? loaded.show : null;
  const media = loaded.state === 'ok' && show?.kind === 'frame' ? loaded.type.split('/')[0] : null;
  const code = loaded.state === 'ok' && show != null && showsAsCode(show, loaded.type) && loaded.text !== undefined;
  const pdfOutside = loaded.state === 'ok' && show?.kind === 'frame' && loaded.type === 'application/pdf'
    && (coarse || (navigator as { pdfViewerEnabled?: boolean }).pdfViewerEnabled === false);
  const openMore = (e: MenuTrigger) => more.open(e, `${name}: more`, [
    { label: 'Reload', onSelect: () => setReloads(n => n + 1) },
    ...(member ? [{ label: 'Download', disabled: loaded.state === 'gone', onSelect: download }] : []),
    ...(canShare ? [{ label: shared ? 'Make private' : 'Share with termag users…', disabled: shareBusy, onSelect: toggleShare }] : []),
    { label: 'Copy link', onSelect: () => copyLink('more') },
    ...(sidePanel && member && page ? [{ label: sidePanel.open ? 'Hide tools' : 'Show tools', onSelect: sidePanel.toggle }] : []),
  ]);

  return (
    <PageFocusContext.Provider value={focus}>
    <div className="chat-view">
      <section className="chat-conv">
        <LiveCue space={space} cue={live.cue} onReload={live.applyPending} name={name} onKeepMine={live.keepMine} />
        <header ref={headerRef} className="chat-header fv-header" data-compact={compact || undefined}>
          {page && <ChatHistoryButton />}
          {page && <ChatNavButtons />}
          <div ref={titleRef} className="chat-title">
            <FileBreadcrumb space={space} path={path} revealDir={member && page ? sidePanel?.revealDir : undefined} onFoldedWidth={setFoldedWidth} />
            {viaShare && share?.shared && (
              <span className="fv-shared-by">Shared by {share.sharedBy?.displayName ?? 'someone who left termag'}</span>
            )}
          </div>
          <div ref={actionsRef} className="chat-header-actions">
            <span ref={wideRef} className="fv-wide-group">
              <button type="button" className="btn-ghost fv-icon-btn fv-reload" aria-label="Reload" data-tip="Reload (signs a fresh link)" onClick={() => setReloads(n => n + 1)}>
                <ReloadIcon />
              </button>
              {member && (
                <button type="button" className="btn-ghost fv-icon-btn fv-download" aria-label="Download" data-tip={`Download ${name}`}
                  disabled={loaded.state === 'gone'} onClick={download}>
                  <DownloadIcon />
                </button>
              )}
              <div className="fv-share" role="group" aria-label="Sharing">
                {canShare && (
                  <button type="button" className="btn-ghost fv-share-main" aria-pressed={shared} disabled={shareBusy}
                    data-tip={shared ? 'Anyone signed in to termag can view. Click to make private' : 'Let anyone signed in to termag view this file'}
                    onClick={toggleShare}>
                    {shared ? <PeopleIcon /> : <LockIcon />}
                    <span>{shared ? 'Shared' : 'Share'}</span>
                  </button>
                )}
                <button ref={linkRef} type="button" className={`btn-ghost fv-share-link${canShare ? '' : ' alone'}`} aria-label={copyLabel} data-tip={copyLabel}
                  data-copied={copied || undefined} onClick={() => copyLink('link')}>
                  {copied ? <CheckIcon /> : <LinkIcon />}
                  {!canShare && <span>{copy ? COPY_SHORT[copy.result] : 'Copy link'}</span>}
                </button>
              </div>
              {page && <PaneInboxBell host={!compact} />}
              {sidePanel && member && page && <span className="fv-tools"><SidePanelButton /></span>}
            </span>
            {/* The ⋮ layout hides the buttons above (still measured, their bell included): the bell stays out here. */}
            {compact && page && <PaneInboxBell />}
            {/* What every panel tab has, in this order, and never folded (the mock's shared three, with ⋮ after them):
                Expand, which reads Back to panel on the page it opened, and Open in new window. Hand-rolled like Reload:
                one button box, border and 14px icon across this header, where LaunchPad's IconButton and 20px icons aren't. */}
            {(inPanel || (page && backToPanel) || canPopOut) && (
              <span className="fv-shared">
                {inPanel && (
                  <button type="button" className="btn-ghost fv-icon-btn fv-expand" aria-label="Expand" data-tip="Expand" onClick={inPanel.openInMain}>
                    <ExpandIcon />
                  </button>
                )}
                {page && backToPanel && (
                  <button type="button" className="btn-ghost fv-icon-btn fv-back-panel" aria-label="Back to panel" data-tip="Back to panel" onClick={backToPanel}>
                    <BackToPanelIcon />
                  </button>
                )}
                {canPopOut && (
                  <button type="button" className="btn-ghost fv-icon-btn fv-pop-out" aria-label="Open in new window" data-tip="Open in new window"
                    onClick={() => openFileWindow(space, path)}>
                    <PopOutIcon />
                  </button>
                )}
              </span>
            )}
            <button ref={moreRef} type="button" className="btn-ghost fv-more" aria-label="More" aria-haspopup="menu"
              data-tip={copy?.from === 'more' ? copyWords ?? undefined : undefined} data-copied={(copied && copy?.from === 'more') || undefined}
              onPointerDown={e => { e.currentTarget.dataset.pointer = e.pointerType; }}
              onClick={openMore} onKeyDown={menuButtonKeys(openMore)}>
              {copied && copy?.from === 'more' ? <CheckIcon /> : (
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                  <circle cx="8" cy="3.5" r="1.4" fill="currentColor" /><circle cx="8" cy="8" r="1.4" fill="currentColor" /><circle cx="8" cy="12.5" r="1.4" fill="currentColor" />
                </svg>
              )}
            </button>
            {more.menu}
            {/* Closes this tab: its back is the header's Back. Outside the buttons the ⋮ layout hides, so it always shows
                (the fit above keeps its room). */}
            {page && <CloseTabButton />}
            {inWindow && <BringItBack href={itemHref({ kind: 'file', space, path })} />}
            {/* Outside the buttons, which are hidden in the ⋮ layout, so it is read either way. */}
            <span className="chat-sr" role="status" aria-live="polite">{copyWords ?? ''}</span>
          </div>
        </header>
        {shareError && <div className="fv-note fv-share-error" role="alert">{shareError}</div>}
        {confirming && (
          <ShareConfirm name={name} space={space} onCancel={() => setConfirmFor(null)}
            onConfirm={dontAsk => {
              if (dontAsk) skipShareConfirm(localStore(), space);
              setConfirmFor(null);
              void setSharing(true);
            }} />
        )}
        {pdfOutside && loaded.state === 'ok' ? (
          <div className="chat-transcript">
            <div className="chat-transcript-inner fv" data-kind="pdf">
              <div className="chat-empty fv-open">
                <p>{name} · {formatBytes(loaded.size)}. This browser can't show a PDF inside the page.</p>
                <a className="btn-primary fv-open-btn" href={loaded.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Open PDF</a>
                {member && <button type="button" className="btn-ghost fv-open-btn" onClick={download}>Download</button>}
              </div>
            </div>
          </div>
        ) : loaded.state === 'ok' && media === 'image' ? (
          <div className={`fv-media fv-image ${REPLAY_BLOCK_CLASS}`}>
            <img key={loaded.url} src={loaded.url} alt={name} referrerPolicy="no-referrer" />
          </div>
        ) : loaded.state === 'ok' && (media === 'video' || media === 'audio') ? (
          <div className={`fv-media ${REPLAY_BLOCK_CLASS}`}>
            {media === 'video'
              ? <video key={loaded.url} src={loaded.url} controls playsInline preload="metadata" aria-label={name} />
              : <audio key={loaded.url} src={loaded.url} controls preload="metadata" aria-label={name} />}
          </div>
        ) : code && loaded.state === 'ok' ? (
          <div className={`fv-code ${REPLAY_BLOCK_CLASS}`}>
            {isMermaidPath(path) && !loaded.truncated ? <MermaidBlock file source={loaded.text ?? ''} name={name} />
              : processes && isBpmnPath(path) && !loaded.truncated ? <BpmnBlock key={path} file xml={loaded.text ?? ''} name={name} />
              : dashboards && isDashboardPath(path) && !loaded.truncated ? <SpaceDashboard key={path} space={space} path={path} text={loaded.text ?? ''} /> : (
              <CodeView path={path} text={loaded.text ?? ''}
                note={loaded.truncated ? `showing the first ${formatBytes(CODE_VIEW_MAX_BYTES)} of ${formatBytes(loaded.size)}; download for the rest` : null} />
            )}
          </div>
        ) : loaded.state === 'ok' && show?.kind === 'frame' ? (
          <iframe
            key={loaded.url}
            className={`fv-frame ${REPLAY_BLOCK_CLASS}`}
            title={name}
            src={loaded.url}
            referrerPolicy="no-referrer"
          />
        ) : loaded.state === 'ok' && show?.kind === 'html' && loaded.text !== undefined ? (
          <>
            {loaded.truncated && <div className="fv-note fv-html-note">Showing the first {formatBytes(loaded.readMax ?? htmlMax)} of {formatBytes(loaded.size)}; download for the rest.</div>}
            {pageComments && viaShare ? (
              // A reader through a file share isn't in the space, so the comments aren't theirs to read: the page only.
              <PageFrame
                key={loaded.url}
                className={`fv-frame fv-html ${REPLAY_BLOCK_CLASS}`}
                title={name}
                html={loaded.text}
                commenting={false}
                pins={NO_PINS}
              />
            ) : pageComments ? (
              // Its own scripts run, in two sandboxed frames that reach neither termag nor the network
              // (pageComments/frameProtocol.ts), with comments on it.
              <PageComments
                key={loaded.url}
                space={space}
                path={path}
                frameClassName={`fv-frame fv-html ${REPLAY_BLOCK_CLASS}`}
                title={name}
                content={loaded.text}
              />
            ) : (
              <iframe
                key={loaded.url}
                className={`fv-frame fv-html ${REPLAY_BLOCK_CLASS}`}
                title={name}
                sandbox=""
                srcDoc={loaded.text}
                referrerPolicy="no-referrer"
              />
            )}
          </>
        ) : pageComments && !viaShare && loaded.state === 'ok' && show?.kind === 'markdown' && loaded.text !== undefined ? (
          // Comments on a Markdown file: termag draws it, each block marked
          // with its source lines, and a comment starts from a selection. A reader through a share gets the file only.
          // Keyed on the file, not its signed url: a live reload gets a new url, and the layer (an open composer) stays.
          <MarkdownComments key={`${space}/${path}`} space={space} path={path} title={name} text={loaded.text}>
            <div className="fv-md sdk-text"><FileComposeLinks space={space}>
              <SpaceMarkdownImages space={space} path={path} viaShare={viaShare}><Markdown text={loaded.text} marks /></SpaceMarkdownImages>
            </FileComposeLinks></div>
            {loaded.truncated && <div className="fv-note">Showing the first {formatBytes(TEXT_PREVIEW_MAX_BYTES)} of {formatBytes(loaded.size)}; download for the rest.</div>}
          </MarkdownComments>
        ) : (
          <div className="chat-transcript">
            <div className={`chat-transcript-inner fv ${REPLAY_BLOCK_CLASS}`} data-kind={show?.kind ?? loaded.state}>
              {loaded.state === 'loading' && <div className="chat-empty">Loading…</div>}
              {loaded.state === 'gone' && <div className="chat-empty">{loaded.notShared
                ? 'This file isn\'t shared with you. It may have been made private, moved or deleted.'
                : freshFiles
                  ? <>This file isn't in {space} anymore: it was moved or deleted. {page && <GoneClose name={name} />}</>
                  : <>This file is gone from {space}. Close its tab from the ⋮ menu.</>}</div>}
              {loaded.state === 'error' && <div className="chat-archived-error" role="alert">{loaded.text}</div>}
              {loaded.state === 'ok' && show?.kind === 'markdown' && loaded.text !== undefined && (
                <div className="fv-md sdk-text"><FileComposeLinks space={space}>
                  <SpaceMarkdownImages space={space} path={path} viaShare={viaShare}><Markdown text={loaded.text} /></SpaceMarkdownImages>
                </FileComposeLinks></div>
              )}
              {loaded.state === 'ok' && show?.kind === 'svg' && loaded.text !== undefined && (
                <div className="fv-svg">{loaded.truncated
                  ? <div className="chat-empty">This SVG is over {formatBytes(TEXT_PREVIEW_MAX_BYTES)}; download it to see it.</div>
                  : <img src={svgDataUrl(loaded.text)} alt={name} />}</div>
              )}
              {loaded.state === 'ok' && show?.kind === 'download' && (
                <div className="chat-empty">
                  {formatBytes(loaded.size)}. Your browser can't show this kind of file.{' '}
                  {member && <button type="button" className="btn-tiny" onClick={download}>Download</button>}
                </div>
              )}
              {loaded.state === 'ok' && loaded.truncated && show?.kind !== 'svg' && <div className="fv-note">Showing the first {formatBytes(TEXT_PREVIEW_MAX_BYTES)} of {formatBytes(loaded.size)}; download for the rest.</div>}
            </div>
          </div>
        )}
        {page && <SpaceFileChat space={space} path={path} />}
      </section>
    </div>
    </PageFocusContext.Provider>
  );
}
