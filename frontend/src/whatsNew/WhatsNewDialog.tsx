// The What's new dialog (What people see): a tab for
// termag and one for lab, each listing its entries by week, newest first.
// It opens on the tab for the UI it was opened from, and showing a tab marks
// its entries seen. LaunchPad's modal, dialog and tabs, in termag's colours.
import React, { useEffect, useMemo, useState } from 'react';
import { Dialog, Heading, IconButton, Modal, ModalOverlay, Tab, TabList, TabPanel, Tabs as LpTabs } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { Markdown } from '../chat/Markdown';
import { ensureLaunchPadSprite } from '../launchpad/sprite';
import { LP_THEME } from '../launchpad/theme';
import { markSeen, type DialogTab, type Tabs, type TryEarlyView } from './useWhatsNew';
import { markTryEarlySeen } from './useTryEarly';
import { TryEarlyPanel } from './TryEarlyPanel';
import { unseenTryEarly } from './tryEarly';
import { groupByWeek, localDay, unseenIds, WINDOW_DAYS } from './view';
import { SURFACES, WHATS_NEW_ENTRIES, type Category, type Surface, type WhatsNewEntry } from './whatsNew';


const CATEGORY_LABEL: Record<Category, string> = { new: 'New', changed: 'Changed', fixed: 'Fixed', removed: 'Removed' };

function Entry({ entry, fresh }: { entry: WhatsNewEntry; fresh: boolean }) {
  return (
    <li className="whats-new-entry" data-fresh={fresh || undefined}>
      <span className="whats-new-dot" aria-hidden="true" />
      {/* A label, not a control: LaunchPad has no badge or lozenge to use here. */}
      <span className="whats-new-category" data-category={entry.category}>{CATEGORY_LABEL[entry.category]}</span>
      <div className="whats-new-text">
        <Heading level={4} className="whats-new-title">
          {entry.title}
          {fresh && <span className="whats-new-visually-hidden"> (unseen)</span>}
        </Heading>
        <div className="whats-new-body"><Markdown text={entry.body} /></div>
      </div>
    </li>
  );
}

function TabBody({ surface, entries, fresh, today }: { surface: Surface; entries: WhatsNewEntry[]; fresh: ReadonlySet<string>; today: string }) {
  if (!entries.length) {
    return (
      <div className="whats-new-empty">
        {/* Plain paragraphs: inside a Dialog, LaunchPad's Text must take one of its slots. */}
        <p>Nothing new in {surface} in the last {WINDOW_DAYS} days.</p>
        <p className="whats-new-empty-sub">Changes show up here as they ship.</p>
      </div>
    );
  }
  return (
    <>
      {groupByWeek(entries, today).map(week => (
        <section key={week.start} className="whats-new-week" aria-label={week.label}>
          <Heading level={3} className="whats-new-week-label">{week.label}</Heading>
          <ul className="whats-new-list">
            {week.entries.map(e => <Entry key={e.id} entry={e} fresh={fresh.has(e.id)} />)}
          </ul>
        </section>
      ))}
    </>
  );
}

export default function WhatsNewDialog({ surface, tabs, seen, tryEarly, onRetryTryEarly, onClose }: {
  /** The tab it opens on. */
  surface: DialogTab;
  tabs: Tabs;
  seen: ReadonlySet<string>;
  tryEarly: TryEarlyView;
  onRetryTryEarly: () => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<DialogTab>(surface === 'try-early' && !tryEarly.enabled ? 'termag' : surface);
  // Unseen as of the dialog's opening: its dots and the tabs' counts hold still
  // while it stays open, though showing a tab marks its entries seen. An entry
  // that appears while it's open (a Try early switch turned its flag on) wasn't
  // seen then either, so it gets its dot too (Bugbot on #1896).
  const [seenAtOpen] = useState(seen);
  const fresh = useMemo(() => new Set(SURFACES.flatMap(s => unseenIds(tabs[s], seenAtOpen))), [tabs, seenAtOpen]);
  // The same for Try early's rows, once they have loaded.
  const [freshEarly, setFreshEarly] = useState<ReadonlySet<string> | null>(null);
  const rows = tryEarly.rows;
  useEffect(() => { if (rows && !freshEarly) setFreshEarly(new Set(unseenTryEarly(rows, tryEarly.seen))); }, [rows, freshEarly, tryEarly.seen]);
  const today = localDay();

  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  useEffect(() => {
    if (tab === 'try-early') { if (rows) markTryEarlySeen(rows.map(r => r.flag)); }
    else markSeen(tabs[tab].map(e => e.id));
  }, [tab, tabs, rows]);
  const earlyCount = rows && freshEarly ? rows.filter(r => freshEarly.has(r.flag)).length : 0;

  return (
    <ModalOverlay isOpen isDismissable onOpenChange={open => { if (!open) onClose(); }} className={`whats-new-layer ${LP_THEME}`}>
      <Modal size="medium" className="whats-new">
        <Dialog className="whats-new-dialog">
          <div className="whats-new-head">
            <Heading slot="title" level={2} size="medium">What's new</Heading>
            <IconButton icon="cancel" aria-label="Close" variant="minimal" size="small" onPress={onClose} />
          </div>
          <LpTabs className="whats-new-tabs" selectedKey={tab} onSelectionChange={key => setTab(key as DialogTab)}>
            <TabList aria-label={tryEarly.enabled ? 'termag, lab or Try early' : 'termag or lab'} className="whats-new-tablist">
              {SURFACES.map(s => {
                const count = tabs[s].filter(e => fresh.has(e.id)).length;
                return (
                  <Tab key={s} id={s} className="whats-new-tab" data-surface={s}>
                    {s === 'lab' && <Icon name="flask" size="medium" aria-hidden="true" />}
                    {s}
                    {count > 0 && <span className="whats-new-count" aria-label={`${count} unseen`}>{count}</span>}
                  </Tab>
                );
              })}
              {tryEarly.enabled && (
                <Tab id="try-early" className="whats-new-tab" data-surface="try-early">
                  Try early
                  {earlyCount > 0 && <span className="whats-new-count" aria-label={`${earlyCount} new to try`}>{earlyCount}</span>}
                </Tab>
              )}
            </TabList>
            {SURFACES.map(s => (
              <TabPanel key={s} id={s} className="whats-new-panel">
                <TabBody surface={s} entries={tabs[s]} fresh={fresh} today={today} />
              </TabPanel>
            ))}
            {tryEarly.enabled && (
              <TabPanel id="try-early" className="whats-new-panel">
                <TryEarlyPanel rows={rows} entries={WHATS_NEW_ENTRIES} fresh={freshEarly ?? new Set()} failed={tryEarly.failed} onRetry={onRetryTryEarly} />
              </TabPanel>
            )}
          </LpTabs>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
