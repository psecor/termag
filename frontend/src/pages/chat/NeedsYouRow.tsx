// The sidebar's way into Needs-you (NeedsYouPage.tsx), behind
// agent-processes-enabled: a row with the count of open items as a badge. The count is the shared store's
// (chat/needsYou.ts), which re-reads on the backend's `needs-you` push, so the badge moves when an item opens or
// closes without a reload or a poll. With the flag off there is no row and nothing is read.
import { LinkButton } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { useMatch } from 'react-router-dom';
import { LP_THEME } from '../../launchpad/theme';
import { badgeText, entryLabel, NEEDS_YOU_LABEL, needsYou, useNeedsYouEntry, type NeedsYouStore } from '../../chat/needsYou';
import { FLAGS, useFlag } from '../../flags';
import { AppRouter } from './SidebarChrome';

export function NeedsYouRow({ store = needsYou }: { store?: NeedsYouStore }) {
  const on = useFlag(FLAGS.agentProcesses, false);
  const { shown, count: n } = useNeedsYouEntry(on, store);
  const here = useMatch('/needs-you') !== null;
  if (!shown) return null;
  const label = entryLabel(n);
  return (
    <AppRouter>
      <div className={`${LP_THEME} sb-needs-you`}>
        <LinkButton href="/needs-you" variant="minimal" className="sb-needs-you-row" aria-label={label}
          aria-current={here ? 'page' : undefined} data-tip="What your agent processes are waiting on you for">
          <Icon name="notifications" size="medium" aria-hidden="true" />
          <span className="sb-needs-you-label" aria-hidden="true">{NEEDS_YOU_LABEL}</span>
          {n > 0 && <span className="sb-needs-you-badge" aria-hidden="true" data-count={n}>{badgeText(n)}</span>}
        </LinkButton>
      </div>
    </AppRouter>
  );
}
