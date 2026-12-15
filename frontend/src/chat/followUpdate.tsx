// A session follow's update in the transcript ("The
// update"; backend services/prFollowMessage.ts): termag's own line reads as an
// event, "Update on termag#2030: 1 check failed, 2 new comments", and what the
// agent was told after FOLLOW_MARK folds under it, closed.
import React from 'react';
import { Button, Disclosure, DisclosurePanel, Heading } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';

/** Must match the backend's FOLLOW_MARK (services/prFollowMessage.ts). */
export const FOLLOW_MARK = '\n\n[termag: the follow update]\n';

/** A termag note's event line and, for a follow update, what the agent was told; null for any other note. */
export function splitFollowUpdate(note: string): { headline: string; body: string } | null {
  const at = note.indexOf(FOLLOW_MARK);
  return at < 0 ? null : { headline: note.slice(0, at), body: note.slice(at + FOLLOW_MARK.length) };
}

export function FollowUpdateEvent({ headline, body }: { headline: string; body: string }) {
  return (
    <div className="follow-update" role="note">
      <div className="rv-event follow-update-line">
        <Icon name="visibility" size="medium" aria-hidden="true" />
        <span>{headline}</span>
      </div>
      <Disclosure className="follow-update-told">
        {({ isExpanded }) => (
          <>
            <Heading level={5} className="follow-update-head">
              <Button slot="trigger" variant="minimal" size="small" className="follow-update-trigger">
                <Icon name={isExpanded ? 'chevron-down' : 'chevron-right'} size="small" aria-hidden="true" />
                What termag told the agent
              </Button>
            </Heading>
            <DisclosurePanel>
              <div className="follow-update-body">{body}</div>
            </DisclosurePanel>
          </>
        )}
      </Disclosure>
    </div>
  );
}
