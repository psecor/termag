// The sidebar redesign's way into reviews (user-projects-enabled), all LaunchPad: the
// blue "Review N pull requests" row, a call to action counting only the PRs that ask for your review and that you
// haven't started (chat/reviews.ts reviewAsks), with the requesters' avatars (PersonAvatar: the Slack photo of the
// termag user who connected that GitHub login, else their initials; no image from GitHub); and with none asking, a Reviews button beside New session, so reviews always have
// a way in. A started review is an ordinary card in its project (SessionCard.tsx's review mark), so the old
// Reviews section's list is gone under the flag.
import React from 'react';
import { LinkButton, Tooltip, TooltipTrigger } from '@launchpad-ui/components';
import { PersonAvatar } from '../../components/PersonAvatar';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import { loginInitials } from '../../chat/reviews';
import { AppRouter } from './SidebarChrome';

const AVATARS_SHOWN = 3;

/** The review icon, with a dot at its corner while a review waits on you. */
function ReviewIcon({ waiting }: { waiting: number }) {
  return (
    <span className="sb-reviews-button-icon">
      <Icon name="preview" size="medium" aria-hidden="true" />
      {waiting > 0 && <span className="sb-reviews-dot" aria-hidden="true" />}
    </span>
  );
}

/** `waiting`: the PRs waiting on your review (ReviewsSidebar.tsx sidebarCount); a dot on the row's icon while any do. */
export function ReviewAsksRow({ count, requesters, waiting = 0 }: { count: number; requesters: readonly string[]; waiting?: number }) {
  const words = `Review ${count} pull ${count === 1 ? 'request' : 'requests'}`;
  const who = requesters.length ? `Asked by ${requesters.join(', ')}` : words;
  const shown = requesters.slice(0, AVATARS_SHOWN);
  return (
    <AppRouter>
      <div className={`${LP_THEME} sb-reviews`}>
        <LinkButton href="/reviews" variant="minimal" className="sb-reviews-row" aria-label={`${words}${waiting > 0 ? `, ${waiting} waiting on you` : ''}. ${who}`} data-tip={who}>
          <ReviewIcon waiting={waiting} />
          {/* The short words where the sidebar is narrow (sessionCard.css), so neither is cut short. */}
          <span className="sb-reviews-label" aria-hidden="true">
            <span className="sb-reviews-long">{words}</span>
            <span className="sb-reviews-short">Review {count} {count === 1 ? 'PR' : 'PRs'}</span>
          </span>
          {shown.length > 0 && (
            <span className="sb-reviews-who" aria-hidden="true">
              {shown.map(login => <PersonAvatar key={login} githubLogin={login} size="small" className="sb-reviews-ava" initials={loginInitials(login)} />)}
              {requesters.length > AVATARS_SHOWN && <span className="sb-reviews-more">+{requesters.length - AVATARS_SHOWN}</span>}
            </span>
          )}
        </LinkButton>
      </div>
    </AppRouter>
  );
}

/**
 * Beside New session while nothing asks for your review: the Reviews page, with your team's PRs and the repositories
 * you follow. Icon only, its name in the tooltip; `waiting` puts the dot on it (as on the row) for a review that is
 * your call though nothing new asks.
 */
export function ReviewsButton({ waiting = 0 }: { waiting?: number }) {
  return (
    <AppRouter>
      <TooltipTrigger delay={300}>
        <LinkButton href="/reviews" variant="minimal" className="sb-reviews-button" aria-label={waiting > 0 ? `Reviews, ${waiting} waiting on you` : 'Reviews'}>
          <ReviewIcon waiting={waiting} />
        </LinkButton>
        <Tooltip placement="bottom" className={LP_THEME}>{waiting > 0 ? `Reviews · ${waiting} waiting on you` : 'Reviews'}</Tooltip>
      </TooltipTrigger>
    </AppRouter>
  );
}
