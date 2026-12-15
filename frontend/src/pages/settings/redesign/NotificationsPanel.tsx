// Settings › Notifications, redesigned: every
// ping termag sends, in one grid of events by where they go (this browser or
// a Slack DM), and the daily briefing's schedule. The same preferences and
// APIs as today's NotificationsSection, BoxNoticesSection and BriefingSection.
import React, { useEffect, useState } from 'react';
import { Button, Input, Label, Switch, TextField, ToggleButton, ToggleButtonGroup } from '@launchpad-ui/components';
import { useAuth } from '../../../contexts/AuthContext';
import { browserTz } from '../../../components/briefing';
import { briefingsApi, type BriefingSchedule } from '../../../services/api';
import { currentPushSupport, enablePush, pushEndpointRemembered, registerServiceWorker } from '../../../mobile/push';
import { notifyState, type NotifyState } from '../../../chat/turnNotify';
import { currentPermission, pushConfigured, useChatTurnEnabled, usePushAvailable } from '../../../chat/useChatTurnNotifications';
import { apiError } from '../AppearanceSection';
import { DAY_NAMES, enableSchedule, scheduleEqual } from '../briefingSchedule';
import { FLAGS, useFlag } from '../../../flags';
import { inbox, useInbox } from '../../../notifications/inbox';
import { SettingsCard, SettingsGroup, SettingsRow, SwitchRow, Tag } from './ui';

const BROWSER_STATUS: Record<Exclude<NotifyState, 'hidden'>, { text: string; tone: 'ok' | 'warn' | 'dim' }> = {
  unsupported: { text: 'This browser can\'t show notifications.', tone: 'dim' },
  blocked: { text: 'Blocked for termag in this browser. Allow notifications in the site settings, then try again.', tone: 'warn' },
  off: { text: 'Off in this browser.', tone: 'dim' },
  'on-tab': { text: 'On in this browser while termag is open in a tab.', tone: 'ok' },
  'on-push': { text: 'On in this browser, also while termag is closed.', tone: 'ok' },
};

/** The chat-ready switch: asks the browser first, inside the click (as NotificationsSection does). */
function useChatReady() {
  const { user, updatePreferences } = useAuth();
  const { flag } = useChatTurnEnabled();
  const pushAvailable = usePushAvailable(flag);
  const [permission, setPermission] = useState(currentPermission);
  const [registered, setRegistered] = useState(pushEndpointRemembered);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const state = notifyState({ flag, optedIn: !!user?.chatTurnNotify, permission, pushCovers: pushAvailable && registered });
  const set = async (on: boolean) => {
    setBusy(true); setError('');
    try {
      if (!on) { await updatePreferences({ chatTurnNotify: false }); return; }
      // First, before any await, so the click still counts as the gesture.
      const p = await Notification.requestPermission();
      setPermission(p);
      if (p !== 'granted') return;
      await updatePreferences({ chatTurnNotify: true });
      await registerServiceWorker();
      if (currentPushSupport() === 'supported' && await pushConfigured()) {
        const r = await enablePush();
        setRegistered(r.ok || pushEndpointRemembered());
      }
    } catch {
      setError(on ? 'Could not turn notifications on.' : 'Could not save that.');
    } finally {
      setBusy(false);
    }
  };
  return { state, busy, error, set };
}

const NA = <span className="sr-na" aria-label="Not sent here">—</span>;

/** The comment row's Inbox switch: off, the bell counts nothing; the items are kept. */
function useCommentInbox(on: boolean) {
  const state = useInbox(on);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = async (next: boolean) => {
    setBusy(true); setError('');
    try { await inbox.setInbox(next); } catch { setError('Could not save that.'); } finally { setBusy(false); }
  };
  return { loaded: state.loaded && !state.error, on: state.inbox, busy, error, set };
}

export function NotificationsPanel() {
  const { user, updatePreferences } = useAuth();
  const chat = useChatReady();
  // Comment notifications: an Inbox column and their row, only with the flag on.
  const commentsOn = useFlag(FLAGS.commentNotifications, false);
  const comments = useCommentInbox(commentsOn);
  const inboxNA = commentsOn ? <td className="sr-grid-c">{NA}</td> : null;
  const [boxBusy, setBoxBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<BriefingSchedule | null>(null);
  const [draft, setDraft] = useState<BriefingSchedule | null>(null);
  const [briefBusy, setBriefBusy] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    briefingsApi.schedule().then(s => { setSaved(s); setDraft(s); }).catch(err => setError(apiError(err, 'Could not load the briefing schedule')));
  }, []);

  // An older backend sends no value: on, as the server defaults it.
  const boxOn = user?.boxIdleNotify !== false;
  const setBox = async (on: boolean) => {
    setBoxBusy(true); setError('');
    try { await updatePreferences({ boxIdleNotify: on }); } catch { setError('Could not save that.'); } finally { setBoxBusy(false); }
  };
  // Save is the form's Save: the draft becomes what was saved.
  const saveSchedule = async (next: BriefingSchedule) => {
    setBriefBusy(true); setError(''); setNotice('');
    try {
      const s = await briefingsApi.saveSchedule(next);
      setSaved(s);
      setDraft(s);
      setNotice(s.enabled ? `Scheduled at ${s.time} (${s.timezone}).` : 'The scheduled briefing is off.');
    } catch (err) {
      setError(apiError(err, 'Could not save the briefing schedule'));
    } finally {
      setBriefBusy(false);
    }
  };
  // The grid's Slack DM switch saves at once, over the schedule as the server has it now (another tab may
  // have changed it). The draft is read when the save lands, not when it was clicked: one with unsaved
  // edits (made before or during the save) keeps them and takes the DM; an untouched one follows the server.
  const setBriefingDm = async (on: boolean) => {
    if (!saved) return;
    const before = saved;
    setBriefBusy(true); setError(''); setNotice('');
    try {
      const current = await briefingsApi.schedule();
      const s = await briefingsApi.saveSchedule({ ...current, slackDm: on });
      setSaved(s);
      setDraft(prev => (prev && !scheduleEqual(prev, before) ? { ...prev, slackDm: s.slackDm } : s));
    } catch (err) {
      setError(apiError(err, 'Could not save the briefing schedule'));
    } finally {
      setBriefBusy(false);
    }
  };
  const dirty = !!draft && !!saved && !scheduleEqual(draft, saved);
  const status = chat.state !== 'hidden' ? BROWSER_STATUS[chat.state] : null;

  return (
    <>
      {(error || chat.error || comments.error) && <p className="sr-error" role="alert">{error || chat.error || comments.error}</p>}
      <SettingsGroup>
        <SettingsCard>
          <table className="sr-grid">
            <thead><tr><th scope="col">When</th>{commentsOn && <th scope="col" className="sr-grid-c">Inbox</th>}<th scope="col" className="sr-grid-c">This browser</th><th scope="col" className="sr-grid-c">Slack DM</th></tr></thead>
            <tbody>
              {commentsOn && (
                <tr id="comment-notifications">
                  <th scope="row">Someone comments on your pages<small>A reply in a thread you're in, or a new thread on a page in a space you own. Agents' comments count. Never your own, or the page you have open.</small></th>
                  <td className="sr-grid-c">
                    <Switch aria-label="Inbox for comments on my pages" isSelected={comments.on} isDisabled={!comments.loaded || comments.busy}
                      onChange={on => void comments.set(on)} />
                  </td>
                  <td className="sr-grid-c">{NA}</td>
                  <td className="sr-grid-c">{NA}</td>
                </tr>
              )}
              {chat.state !== 'hidden' && (
                <tr id="notifications-chat">
                  <th scope="row">A chat answers and it's your turn<small>Never for the chat you're looking at.</small></th>
                  {inboxNA}
                  <td className="sr-grid-c">
                    <Switch aria-label="Browser notification when a chat is ready" isSelected={chat.state === 'on-tab' || chat.state === 'on-push'}
                      isDisabled={chat.busy || chat.state === 'unsupported'} onChange={on => void chat.set(on)} />
                  </td>
                  <td className="sr-grid-c">{NA}</td>
                </tr>
              )}
              <tr id="box-notices">
                <th scope="row">termag stops an idle box<small>A message before, with Keep running, and one after. Its disk, projects and checkouts are kept.</small></th>
                {inboxNA}
                <td className="sr-grid-c">{NA}</td>
                <td className="sr-grid-c"><Switch aria-label="Slack DM when termag stops one of my boxes" isSelected={boxOn} isDisabled={boxBusy} onChange={on => void setBox(on)} /></td>
              </tr>
              <tr>
                <th scope="row">Your daily briefing is ready<small>{saved?.enabled ? 'It\'s always at the top of the dashboard too.' : 'Only once the schedule below is on.'}</small></th>
                {inboxNA}
                <td className="sr-grid-c">{NA}</td>
                <td className="sr-grid-c"><Switch aria-label="Slack DM with my daily briefing" isSelected={!!saved?.slackDm} isDisabled={!saved || briefBusy} onChange={on => void setBriefingDm(on)} /></td>
              </tr>
              <tr>
                <th scope="row">An automation was paused<small>When its box is terminated. You always hear about this.</small></th>
                {inboxNA}
                <td className="sr-grid-c">{NA}</td>
                <td className="sr-grid-c"><Switch aria-label="Slack DM when an automation is paused (always on)" isSelected isDisabled /></td>
              </tr>
            </tbody>
          </table>
        </SettingsCard>
        {status && <p className="sr-status" role="status"><Tag tone={status.tone}>This browser</Tag> {status.text}</p>}
      </SettingsGroup>

      <SettingsGroup title="Daily briefing" id="briefing"
        note="A short, read-only Claude on one of your boxes reviews your sessions since the last briefing, lists what was left open and suggests what to pick up. A stopped box is never started for it.">
        {draft && (
          <SettingsCard>
            <SwitchRow title="Run a briefing on a schedule" isSelected={draft.enabled}
              meta={draft.enabled ? undefined : 'Off. Run now on the dashboard still works.'}
              onChange={on => setDraft(on ? enableSchedule(draft, browserTz()) : { ...draft, enabled: false })} />
            {draft.enabled && (
              <>
                <SettingsRow title="When" actions={
                  <div className="sr-when">
                    <TextField aria-label="Briefing time" value={draft.time} onChange={time => setDraft({ ...draft, time })} className="sr-time">
                      <Input type="time" required />
                    </TextField>
                    <ToggleButtonGroup aria-label="Days" selectionMode="multiple" className="sr-days"
                      selectedKeys={new Set(draft.days.map(String))}
                      onSelectionChange={keys => setDraft({ ...draft, days: [...keys].map(Number).sort((a, b) => a - b) })}>
                      {DAY_NAMES.map((name, d) => <ToggleButton key={d} id={String(d)} size="small">{name}</ToggleButton>)}
                    </ToggleButtonGroup>
                  </div>
                } />
                <SettingsRow title="Time zone" actions={
                  <div className="sr-when">
                    <TextField value={draft.timezone ?? ''} onChange={tz => setDraft({ ...draft, timezone: tz.trim() || null })} className="sr-tz">
                      <Label className="sr-visually-hidden">Time zone</Label>
                      <Input placeholder={browserTz()} spellCheck={false} />
                    </TextField>
                    {draft.timezone !== browserTz() && (
                      <Button size="small" variant="minimal" onPress={() => setDraft({ ...draft, timezone: browserTz() })}>Use {browserTz()}</Button>
                    )}
                  </div>
                } />
              </>
            )}
          </SettingsCard>
        )}
        {(dirty || notice) && (
          <div className="sr-save-row">
            {dirty && <Button variant="primary" size="small" isDisabled={briefBusy} onPress={() => draft && void saveSchedule(draft)}>{briefBusy ? 'Saving…' : 'Save schedule'}</Button>}
            {notice && !dirty && <span className="sr-status" role="status">{notice}</span>}
          </div>
        )}
      </SettingsGroup>
    </>
  );
}
