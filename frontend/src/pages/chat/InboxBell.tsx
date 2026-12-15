// The inbox bell and its popover, behind comment-notifications-enabled:
// the unread count on the bell, and a popover of one item per thread, unread first. On a desktop it lives in the main
// pane's header, on the right, whether the sidebar is open or collapsed (PaneInboxBell). A page with no header (the New
// session page) has it in the main pane's top-right corner (CornerInboxBell), or on the rail while the sidebar is
// collapsed (RailInboxBell); notifications/bellPlace.ts keeps it to one. On a phone, where the sidebar is the sessions
// page or a drawer and the main pane can be hidden, it stays in the sidebar head (SidebarInboxBell) until wave 4.
// An item opens its page on the thread and turns read; Mark all read is the inbox's one action. All LaunchPad: an
// IconButton, a Popover with a Dialog, Buttons. The badge and the item rows are styled spans and buttons: LaunchPad
// has no badge for an icon button, nor a list row that holds avatars and three lines.
import { useLayoutEffect, useRef, useState } from 'react';
import { useHref, useNavigate } from 'react-router-dom';
import {
  Button, Dialog, DialogTrigger, Heading, IconButton, LinkButton, Popover, RouterProvider, Tooltip, TooltipTrigger,
} from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import { FLAGS, useFlag } from '../../flags';
import { PersonAvatar } from '../../components/PersonAvatar';
import { agoLabel } from '../../utils/automationSchedule';
import { inbox, useInbox, type InboxState } from '../../notifications/inbox';
import { announceInboxNavigated, useBellHosted, useHostBell, useMarkRail, usePhoneWidth, useRailShown } from '../../notifications/bellPlace';
import { REPLAY_BLOCK_CLASS } from '../../observability';
import { badgeText, bellLabel, bodyPrefix, headline, headlineText, threadHref } from '../../notifications/inboxText';
import type { InboxActor, InboxItem } from '../../services/api';
import './inbox.css';

const SETTINGS_HREF = '/settings#notifications';

/** Up to two initials, for an avatar without a photo. */
function initialsOf(name: string): string {
  const words = name.replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[words.length - 1][0] : (words[0] ?? '?').slice(0, 2)).toUpperCase();
}

function ActorAvatar({ a }: { a: InboxActor }) {
  if (a.agent) {
    return <span className="inbox-av inbox-av-agent" aria-hidden="true"><Icon name="robot" size="medium" /></span>;
  }
  return <PersonAvatar userId={a.userId} initials={initialsOf(a.name)} size="small" className="inbox-av" />;
}

function Item({ item, onOpen }: { item: InboxItem; onOpen: (item: InboxItem) => void }) {
  const h = headline(item);
  const prefix = bodyPrefix(item);
  // The two newest writers, the newest on top; a new thread shows who started it.
  const faces = item.reason === 'new-thread' ? [item.startedBy] : item.actors.slice(0, 2);
  return (
    <Button variant="minimal" className="inbox-item" data-unread={item.unread || undefined} onPress={() => onOpen(item)}
      aria-label={`${headlineText(item)}${item.unread && item.count > 1 ? `, ${item.count} new` : ''}, on ${item.path}`}>
      {item.unread && <span className="inbox-udot" aria-hidden="true" />}
      <span className="inbox-avs" data-two={faces.length > 1 || undefined}>
        {faces.map((a, i) => <ActorAvatar key={`${a.userId}:${a.agent?.box ?? ''}:${i}`} a={a} />)}
      </span>
      <span className="inbox-item-text">
        <span className="inbox-l1">
          {h.who.map((name, i) => (
            <span key={`${name}:${i}`}>
              {i > 0 && (i === h.who.length - 1 ? ' and ' : ', ')}
              <b>{name}</b>
            </span>
          ))}
          {' '}{h.what}
          {item.unread && item.count > 1 && <span className="inbox-newc">{item.count} new</span>}
          <span className="inbox-when">{agoLabel(item.at)}</span>
        </span>
        {item.quote && <span className="inbox-anc">{item.quote}</span>}
        <span className="inbox-body">{prefix && <b>{prefix}: </b>}{item.body}</span>
        <span className="inbox-where">
          <Icon name="file" size="medium" aria-hidden="true" />
          <code className="inbox-path">{item.path}</code>
          <span>· {item.space}</span>
        </span>
      </span>
    </Button>
  );
}

export function InboxPanel({ state, onOpen }: { state: InboxState; onOpen: (item: InboxItem) => void }) {
  const unread = state.items.filter(i => i.unread);
  const earlier = state.items.filter(i => !i.unread);
  const anyUnread = unread.length > 0;
  return (
    <div className="inbox-panel">
      <div className="inbox-head">
        <Heading slot="title" className="inbox-title">Inbox</Heading>
        <Button variant="minimal" size="small" className="inbox-markall" isDisabled={!anyUnread} onPress={() => void inbox.readAll()}>
          <Icon name="check" size="medium" aria-hidden="true" />Mark all read
        </Button>
      </div>
      <div className="inbox-list">
        {!state.loaded && <p className="inbox-empty">Loading…</p>}
        {state.loaded && state.error && !state.items.length && <p className="inbox-empty" role="alert">Could not load the inbox.</p>}
        {state.loaded && !state.error && !state.items.length && (
          <p className="inbox-empty">Nothing yet. Replies in threads you're in, and new threads on pages in spaces you own, show up here.</p>
        )}
        {!state.inbox && state.items.length > 0 && (
          <p className="inbox-off">The bell doesn't count these while Inbox is off in Settings.</p>
        )}
        {anyUnread && <div className="inbox-group" role="presentation">Unread</div>}
        {unread.map(i => <Item key={i.id} item={i} onOpen={onOpen} />)}
        {earlier.length > 0 && <div className="inbox-group" role="presentation">Earlier</div>}
        {earlier.map(i => <Item key={i.id} item={i} onOpen={onOpen} />)}
      </div>
      <div className="inbox-foot">
        <span>Kept for 30 days</span>
        <LinkButton href={SETTINGS_HREF} variant="minimal" size="small" className="inbox-settings">
          <Icon name="gear-outline" size="medium" aria-hidden="true" />Notification settings
        </LinkButton>
      </div>
    </div>
  );
}

/** Where a bell is drawn: a header, the main pane's corner, or the rail. Each opens its popover away from its edge. */
type BellPlace = 'header' | 'corner' | 'rail' | 'sidebar';
const PLACES: Record<BellPlace, { button: string; tip: 'bottom' | 'right'; pop: 'bottom start' | 'bottom end' | 'end top' }> = {
  sidebar: { button: 'chat-head-button', tip: 'bottom', pop: 'bottom start' },
  header: { button: 'chat-header-bell', tip: 'bottom', pop: 'bottom end' },
  corner: { button: 'chat-header-bell', tip: 'bottom', pop: 'bottom end' },
  rail: { button: 'sb-rail-btn', tip: 'right', pop: 'end top' },
};

/** The bell and its popover; nothing while comment-notifications-enabled is off. */
export function InboxBell({ place = 'header' }: { place?: BellPlace }) {
  const at = PLACES[place];
  const on = useFlag(FLAGS.commentNotifications, false);
  const state = useInbox(on);
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  if (!on) return null;
  const unread = state.inbox ? state.unread : 0;
  const openItem = (item: InboxItem) => {
    setOpen(false);
    if (item.unread) void inbox.read(item.id);
    navigate(threadHref(item));
    announceInboxNavigated();
  };
  return (
    <RouterProvider navigate={href => { setOpen(false); navigate(href); announceInboxNavigated(); }} useHref={useHref}>
      <DialogTrigger isOpen={open} onOpenChange={setOpen}>
        <span className="inbox-bell" data-place={place}>
          <TooltipTrigger delay={300}>
            <IconButton icon="notifications-outline" variant="minimal" className={`${at.button} inbox-bell-button`} aria-label={bellLabel(unread)} />
            <Tooltip placement={at.tip} className={LP_THEME}>Inbox</Tooltip>
          </TooltipTrigger>
          {unread > 0 && <span className="inbox-badge" aria-hidden="true">{badgeText(unread)}</span>}
        </span>
        {/* Comment text, which session replays must not carry (as PageComments, security review #2832). */}
        <Popover placement={at.pop} className={`${LP_THEME} inbox-pop ${REPLAY_BLOCK_CLASS}`}>
          <Dialog aria-label="Inbox" className="inbox-dialog">
            <InboxPanel state={state} onOpen={openItem} />
          </Dialog>
        </Popover>
      </DialogTrigger>
    </RouterProvider>
  );
}

/**
 * The bell in a main-pane header's actions, at the end of the page's own (before the side panel's toggle, which keeps
 * the window's corner), with the sidebar open or collapsed; never in the side panel. `host` false (the file view's
 * buttons while its ⋮ layout hides them, kept for the header's measuring) draws it without counting it.
 */
export function PaneInboxBell({ host = true }: { host?: boolean }) {
  // The refreshed chrome's (as the inbox's sidebar head was): the old chrome's headers stay as they are.
  const notificationsOn = useFlag(FLAGS.commentNotifications, false);
  const refresh = useFlag(FLAGS.chatChromeRefresh, false);
  const phone = usePhoneWidth();
  const on = notificationsOn && refresh && !phone;
  const ref = useRef<HTMLSpanElement>(null);
  const [inSide, setInSide] = useState(false);
  useLayoutEffect(() => { setInSide(!!ref.current?.closest('.chat-side-panel')); }, []);
  const shown = on && !inSide;
  useHostBell(shown && host);
  return <span ref={ref} className="inbox-pane-bell" hidden={!shown || undefined}>{shown && <InboxBell place="header" />}</span>;
}

/**
 * A page with no header (the New session page): the bell in the main pane's top-right corner, where a header's would
 * be, just left of the side panel. ChatApp puts it between the page and the panel. Not while the sidebar is collapsed:
 * the rail has it then.
 */
export function CornerInboxBell() {
  const refresh = useFlag(FLAGS.chatChromeRefresh, false);
  const phone = usePhoneWidth();
  const hosted = useBellHosted();
  const rail = useRailShown();
  if (!refresh || phone || hosted || rail) return null;
  return <span className="inbox-corner"><InboxBell place="corner" /></span>;
}

/** The rail's bell, on a page with no header. Marks the rail as shown. */
export function RailInboxBell() {
  useMarkRail();
  const hosted = useBellHosted();
  return hosted ? null : <InboxBell place="rail" />;
}

/** A phone's bell, in the sidebar head (the sessions page and the drawer): the main pane's headers have none there. */
export function SidebarInboxBell() {
  return usePhoneWidth() ? <InboxBell place="sidebar" /> : null;
}
