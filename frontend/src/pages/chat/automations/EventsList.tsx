// An automation's Events on its simple-UI page (AutomationDetail.tsx):
// what its incoming webhooks
// accepted, newest first, and what became of each in the server's words:
// started a run, merged into one, waiting and why, or skipped and why. A
// row whose run has a conversation opens it. Reloaded with the page's own
// poll (`version` is the detail it last fetched).
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { automationsApi, type AutomationEventView } from '../../../services/api';
import { errorText } from '../../../chat/automationsView';
import { chatHref } from '../../../chat/simpleChat';
import { agoLabel } from '../../../utils/automationSchedule';
import { ChatError } from '../TranscriptNotices';

/** The run state an event's outcome chip takes its colour from (StateChip.tsx's data-state). */
function toneOf(e: AutomationEventView): string {
  if (e.state === 'skipped') return 'skipped';
  if (e.state === 'queued') return 'pending';
  return e.run?.state ?? 'pending';
}

/** The list, for an automation with a webhook, or without one now but with events it kept from one. */
export function EventsList({ automationId, projectId, version, hasWebhook }: { automationId: string; projectId: string; version: unknown; hasWebhook: boolean }) {
  const [events, setEvents] = useState<AutomationEventView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    automationsApi.events(automationId)
      .then(r => { if (live) { setEvents(r.events); setError(null); } })
      .catch(err => { if (live) setError(errorText(err, 'Could not load the events')); });
    return () => { live = false; };
  }, [automationId, version]);

  // Without a webhook the card shows only kept events, or why they could not be loaded.
  if (!hasWebhook && !error && (events === null || events.length === 0)) return null;
  return (
    <div className="chat-auto-card" aria-label="Events" role="region">
      <h2>Events</h2>
      {error && <ChatError text={error} />}
      {events === null ? (!error && <p className="chat-auto-dim">Loading…</p>)
        : events.length === 0 ? <p className="chat-auto-dim">No calls yet. Each call to an incoming webhook shows here, with the run it started or merged into.</p>
          : (
            <ul className="chat-auto-runs">
              {events.map(e => {
                const body = (
                  <>
                    <span className="chat-auto-line">
                      <span className="chat-auto-run-state" data-state={toneOf(e)}>{e.state}</span>
                      <span className="chat-auto-name">{e.outcome}</span>
                      <span className="chat-auto-dim chat-auto-took chat-auto-when" title={e.receivedAt}>{agoLabel(e.receivedAt)}</span>
                    </span>
                    {!!e.repeats && <span className="chat-auto-sub chat-auto-dim">Sent again {e.repeats === 1 ? 'once' : `${e.repeats} times`}, not run again{e.lastRepeatAt ? ` (last ${agoLabel(e.lastRepeatAt)})` : ''}</span>}
                    <code className="chat-auto-sub chat-auto-event-body" title={e.preview}>{e.preview || '(empty body)'}</code>
                  </>
                );
                const href = e.run?.workstream ? chatHref(projectId, e.run.workstream) : null;
                return (
                  <li key={e.id} className="chat-auto-item">
                    {href ? <Link to={href} className="chat-auto-link">{body}</Link> : <div className="chat-auto-link">{body}</div>}
                  </li>
                );
              })}
            </ul>
          )}
    </div>
  );
}
