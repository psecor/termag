// The page New session's Send moves to at once (chat/sessionStart.ts), instead of waiting on its button under a
// "Starting…" line: the session's header, your message, and the steps its create goes through (getting ready, a new
// box if it needs one, the session), in the session's own setup steps. Once the create answers it replaces itself with
// the session. A start that fails says why here, with Retry when it can be asked again, and Back to New session with
// the message; one this page lost to a reload never runs again (it may have made its session already).
import React, { useEffect } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Button, Link } from '@launchpad-ui/components';
import { useAuth } from '../../contexts/AuthContext';
import { SetupSteps } from '../../chat/SetupSteps';
import type { SetupStep } from '../../chat/newChat';
import { forgetSessionStart, retrySessionStart, sessionStartFor, useSessionStart, type StartRecord, type StartStep } from '../../chat/sessionStart';
import { chatHref } from '../../chat/simpleChat';
import { ChatHistoryButton } from './chatChrome';
import { PaneInboxBell } from './InboxBell';
import { ChatNavButtons } from './ChatNavButtons';

const ORDER: StartStep[] = ['space', 'box', 'chat'];

/** The steps as the session's setup steps draw them. */
export function sessionStartSteps(r: StartRecord): SetupStep[] {
  const at = r.state === 'running' || r.state === 'failed' ? ORDER.indexOf(r.step) : ORDER.length;
  const state = (s: StartStep): SetupStep['state'] => {
    const i = ORDER.indexOf(s);
    if (i < at) return 'done';
    if (i > at) return 'pending';
    return r.state === 'failed' ? 'failed' : 'active';
  };
  return [
    { id: 'space', state: state('space'), text: 'Getting ready' },
    ...(r.newBox ? [{ id: 'box' as const, state: state('box'), text: 'Launching a box' }] : []),
    { id: 'session', state: state('chat'), text: 'Starting the session' },
  ];
}

export function SessionStart() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const start = useSessionStart(id, user?.id ?? null);
  // The session exists: it replaces this page, so Back goes to where Send was.
  useEffect(() => {
    if (start?.state !== 'done') return;
    navigate(chatHref(start.to.projectId, start.to.workstream), { replace: true, state: start.to.state });
  }, [start, navigate]);
  // Forgotten once this page has gone to its session, not before: cleared while it still shows, it would say nothing is
  // starting.
  useEffect(() => () => {
    if (sessionStartFor(id)?.state === 'done') forgetSessionStart(id);
  }, [id]);
  // Back to New session with the message, the start forgotten: it never runs again from here.
  const backToNew = () => {
    const draft = start?.message ?? '';
    const startFailure = start?.state === 'failed' ? { message: start.error, effect: start.effect, launched: start.launched, project: start.project } : undefined;
    forgetSessionStart(id);
    // Only ever New session (a path of its own), whatever a stored record says.
    const to = start?.backTo?.startsWith('/new?') ? start.backTo : '/new';
    navigate(to, { replace: true, state: { ...(start?.restore ?? {}), draft, ...(startFailure ? { startFailure } : {}) } });
  };
  const title = start?.title || 'New session';
  return (
    <div className="chat-view">
      <section className="chat-conv">
        <header className="chat-header">
          <ChatHistoryButton />
          <ChatNavButtons />
          <div className="chat-title"><span className="chat-title-name">{title}</span></div>
          <div className="chat-header-actions"><PaneInboxBell /></div>
        </header>
        <div className="chat-transcript" role="log">
          <div className="chat-transcript-inner">
            {!start && (
              <p className="rv-note">Nothing is starting here now. <Link onPress={() => navigate('/new')}>New session</Link>.</p>
            )}
            {start && (
              <div className="chat-setup">
                {start.state !== 'lost' && <SetupSteps steps={sessionStartSteps(start)} />}
                {start.state === 'failed' && (
                  <div className="chat-setup-actions">
                    <span className="chat-setup-error" role="alert">{start.error}</span>
                    {start.retry && <Button variant="primary" onPress={() => { retrySessionStart(id); }}>Retry</Button>}
                    <Button variant={start.retry ? 'default' : 'primary'} onPress={backToNew}>Back to New session</Button>
                  </div>
                )}
                {start.state === 'lost' && (
                  <div className="chat-setup-actions">
                    <span role="status">
                      The page reloaded while this session was starting, so termag can't tell whether it started. If it
                      did, it's in your sessions list.
                    </span>
                    <Button variant="primary" onPress={backToNew}>Back to New session</Button>
                  </div>
                )}
              </div>
            )}
            {/* The message, held as a session's first message is until it's up (ChatView's queued echo). */}
            {start?.message && (
              <div className="m-block m-block-you" data-queued="">
                <div className="m-block-who">you</div>
                <div className="m-block-text">{start.message}</div>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
