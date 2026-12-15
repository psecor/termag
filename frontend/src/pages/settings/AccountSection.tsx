import React from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { DocsLink } from './DocsLink';

/** Who you are, first-time setup again and Sign out: the last section of today's page, and part of the redesign's Account. */
export function AccountSection() {
  const { user, logout } = useAuth();
  return (
    // Sign out lives here rather than the sidebar header: rarely used, and
    // the header slot is better spent on the Recents switcher.
    <section className="dash-section settings-account" aria-labelledby="account-h">
      <div className="dash-section-title" id="account-h">
        <span>Account</span> <DocsLink anchor="account" topic="Account" />
      </div>
      <div className="dash-card settings-account-card">
        <span className="usage-dim">Signed in as {user?.email}</span>
        <span className="settings-account-actions">
          <Link className="btn-ghost" to="/welcome" title="Walk through SSH key, GitHub, dotfiles, box and first project again">Run first-time setup</Link>
          <button className="btn-ghost" onClick={logout}>Sign out</button>
        </span>
      </div>
    </section>
  );
}
