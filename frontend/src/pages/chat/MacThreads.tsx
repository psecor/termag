/**
 * The sidebar's "On <Mac name>" groups: each of
 * the person's Macs and the threads it copied to termag. Nothing while
 * desktop-mac-threads-enabled is off for them, or they have none.
 */
import React from 'react';
import { NavLink } from 'react-router-dom';
import { groupByMac, useMacThreads } from '../../chat/macThreads';
import './macThreads.css';

export function MacThreadsGroup() {
  const threads = useMacThreads();
  if (!threads?.length) return null;
  return (
    <div className="chat-items mt-groups" aria-label="Threads on your Macs">
      {groupByMac(threads).map(g => (
        <section key={g.id} className="mt-group" aria-label={`On ${g.name}`}>
          <h3 className="mt-head">
            <span>On {g.name}</span>
            {!g.awake && <span className="mt-asleep">asleep or offline</span>}
          </h3>
          {g.threads.map(t => (
            <NavLink key={t.id} to={`/mac/${encodeURIComponent(t.id)}`} className="mt-row" title={t.projectName ? `${t.title} · ${t.projectName}` : t.title}>
              <span className="mt-dot" data-status={t.status} aria-label={t.status} />
              <span className="mt-title">{t.title}</span>
              {t.waiting > 0 && <span className="mt-waiting" title="Replies waiting for the Mac">{t.waiting}</span>}
            </NavLink>
          ))}
        </section>
      ))}
    </div>
  );
}
