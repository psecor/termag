// A file chip under a reply (7/7): for each space page the reply links
// to (an HTML page or a Markdown file) with open comments, `plan.html · checkout-v2 · 3 open comments · Open in panel`.
// Open in panel opens it as a file tab beside this chat, as the link does (ChatApp.tsx SpaceFileLinks), and asks its
// Comments to open (pageComments/openComments.ts); on a phone, or with no side panel, it opens the file's page. Under
// page-comments-enabled (it shows comments), not the send flag. A file the person can't read shows nothing.
import { Button } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { startTransition, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { parseMarkdown, type Inline, type MdBlock } from '../../chat/markdownParse';
import { FollowBottomContext } from '../../chat/useFollowBottom';
import { itemHref } from '../../chat/openItems';
import { FLAGS, useFlag } from '../../flags';
import { MOBILE_MEDIA_QUERY } from '../../mobile/redirect';
import { counts } from '../../pageComments/commentsModel';
import { askComments } from '../../pageComments/openComments';
import { pageCommentsApi } from '../../services/api';
import { parseSpaceFileLink } from '../../utils/spaces';
import { useChatChrome } from './chatChrome';
import { useSimpleDataIfAny } from './simpleData';

/** The most chips one reply gets: the first files it names that have open comments. */
export const CHIPS_MAX = 3;
/** The most files one reply's links are looked up for, so a long list of links asks a bounded number of times. */
export const SCAN_MAX = 10;
/** How long a file's open count is kept before a chip asks again. */
export const COUNT_TTL_MS = 30_000;

// Files that take comments: HTML pages and Markdown files (SpaceFileView.tsx mounts PageComments for those). The
// server decides by the file's content; this only spares a request for a file that can't have any.
const COMMENTABLE = /\.(?:html?|md|markdown)$/i;

/** Every link `blocks` draws, in order: as the bubble renders them (chat/markdownParse.ts), so code shows none. */
function linksIn(blocks: readonly MdBlock[], out: string[] = []): string[] {
  const inline = (xs: readonly Inline[]) => {
    for (const x of xs) {
      if (x.t === 'a') out.push(x.href);
      if (x.t === 'details' && x.summary) inline(x.summary);
      if ('c' in x) inline(x.c);
    }
  };
  for (const b of blocks) {
    if (b.type === 'p' || b.type === 'h') inline(b.inline);
    else if (b.type === 'ul' || b.type === 'ol') for (const it of b.items) linksIn(it.blocks, out);
    else if (b.type === 'quote') linksIn(b.blocks, out);
    else if (b.type === 'details') { if (b.summary) inline(b.summary); linksIn(b.blocks, out); }
    else if (b.type === 'table') { b.head.forEach(inline); b.rows.forEach(r => r.forEach(inline)); }
  }
  return out;
}

/**
 * The space pages a reply's `texts` (its text blocks, in order) link to, once each, in the order named, at most `max`
 * (SCAN_MAX): the links its bubbles draw, so a link in code, or one the renderer doesn't make, gets none (Devin, Bugbot,
 * #2815). Which of them get a chip is up to their open comments (ReplyFileChips).
 */
export function namedSpaceFiles(texts: string | readonly string[], origin: string, base: string, max = SCAN_MAX): Array<{ space: string; path: string }> {
  const out: Array<{ space: string; path: string }> = [];
  const seen = new Set<string>();
  for (const text of typeof texts === 'string' ? [texts] : texts) {
    for (const href of linksIn(parseMarkdown(text))) {
      const file = parseSpaceFileLink(href, origin, base);
      if (!file || !COMMENTABLE.test(file.path)) continue;
      const k = `${file.space}\n${file.path}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(file);
      if (out.length >= max) return out;
    }
  }
  return out;
}

// One request per file at a time, kept briefly: a transcript names the same page in many replies.
const asked = new Map<string, { at: number; count: Promise<number | null> }>();
function openCount(space: string, path: string, now = Date.now()): Promise<number | null> {
  const k = `${space}\n${path}`;
  const have = asked.get(k);
  if (have && now - have.at < COUNT_TTL_MS) return have.count;
  // Not one the person can read, or no comments there: no chip.
  const count = pageCommentsApi.list(space, path).then(l => counts(l.threads).open, () => null);
  asked.set(k, { at: now, count });
  return count;
}

/** For tests. */
export function resetFileChipCounts(): void { asked.clear(); }

function FileChip({ space, path, open }: { space: string; path: string; open: number }) {
  const navigate = useNavigate();
  const data = useSimpleDataIfAny();
  const { sidePanel } = useChatChrome();
  const place = sidePanel?.place ?? null;
  const showFile = sidePanel?.showFile;
  const phone = typeof window !== 'undefined' && window.matchMedia?.(MOBILE_MEDIA_QUERY).matches === true;
  const inPanel = !phone && !!place && !!showFile && !!data;
  if (!open || !data) return null;
  const name = path.split('/').pop() ?? path;
  const onOpen = () => {
    askComments(space, path);
    const ref = { kind: 'file' as const, space, path };
    if (inPanel && place && showFile) { showFile(data.items.openInPanel(ref, place)); return; }
    startTransition(() => navigate(itemHref(ref, data.items.pick(ref, data.activeTab))));
  };
  return (
    <div className="chat-file-chip" data-space={space} data-path={path}>
      <Icon name="file" size="small" className="chat-file-chip-icon" />
      <span className="chat-file-chip-name" title={path}>{name}</span>
      <span className="chat-file-chip-space">{space}</span>
      <span className="chat-file-chip-open"><Icon name="chat-bubble-outline" size="small" />{open} open comment{open === 1 ? '' : 's'}</span>
      <Button size="small" variant="minimal" className="chat-file-chip-btn" onPress={onOpen}>
        <Icon name="sidebar-right-expand" size="small" />{inPanel ? 'Open in panel' : 'Open'}
      </Button>
    </div>
  );
}

/**
 * The chips under a finished reply whose `texts` (its text blocks, before and after its tool runs) link to space pages
 * with open comments: one list for the whole reply (Devin, #2815), outside its quotable text, so a quote never takes a
 * chip's words (SdkChatView.tsx TranscriptGroup).
 */
export function ReplyFileChips({ texts }: { texts: readonly string[] }) {
  const on = useFlag(FLAGS.pageComments, false);
  const joined = texts.join('\u0000');
  const files = useMemo(
    () => (on && typeof window !== 'undefined' ? namedSpaceFiles(joined.split('\u0000'), window.location.origin, import.meta.env.BASE_URL) : []),
    [on, joined],
  );
  // Every named page's open count, then the first CHIPS_MAX that have any: pages linked earlier with none never push
  // out a later one that has some (Devin, #2815).
  const [opens, setOpens] = useState<ReadonlyArray<number | null>>([]);
  useEffect(() => {
    let live = true;
    setOpens([]);
    if (files.length) void Promise.all(files.map(f => openCount(f.space, f.path))).then(n => { if (live) setOpens(n); });
    return () => { live = false; };
  }, [files]);
  const shown = files.flatMap((f, i) => (opens[i] ? [{ ...f, open: opens[i]! }] : [])).slice(0, CHIPS_MAX);
  // The chips come after their counts do, once the transcript has followed the reply down: a reader who was following
  // the bottom then stays there, rather than the chips (and the reply's cost line) landing below the fold (Bugbot,
  // #2815). Whether they were is the transcript's own word (useFollowBottom), not a gap measured here, and a transcript
  // that doesn't follow (a saved one while its box wakes) isn't moved (Devin, Bugbot, #2815).
  const stay = useContext(FollowBottomContext);
  const some = shown.length > 0;
  useLayoutEffect(() => { if (some) stay?.(); }, [some, stay]);
  if (!shown.length) return null;
  return (
    <div className="chat-file-chips">
      {shown.map(f => <FileChip key={`${f.space}\n${f.path}`} space={f.space} path={f.path} open={f.open} />)}
    </div>
  );
}
