import { describe, expect, it } from 'vitest';
import { actorName, badgeText, bellLabel, bodyPrefix, headline, headlineText, joinNames, threadHref } from './inboxText';
import type { InboxItem } from '../services/api';

const maya = { userId: 'maya', name: 'Maya Chen' };
const mine = { userId: 'jo', name: 'Jo', agent: { mine: true, box: 'termag-12' } };
const hals = { userId: 'hal', name: 'Hal Brook', agent: { mine: false, box: 'termag-7' } };

function item(o: Partial<InboxItem> = {}): InboxItem {
  return {
    id: 'n1', reason: 'reply', unread: true, count: 3, at: '2026-12-11T12:00:00Z', actors: [maya, mine], space: 'checkout-v2',
    path: 'plans/plan v2.html', thread: 't1', startedBy: { userId: 'jo', name: 'Jo' }, yourThread: true, resolved: false,
    quote: 'Phase 1', body: 'Looks right.', bodyBy: maya, ...o,
  };
}

describe('inbox copy', () => {
  it('names people, your agent and someone else\'s agent', () => {
    expect(actorName(maya)).toBe('Maya Chen');
    expect(actorName(mine)).toBe('your agent');
    expect(actorName(hals)).toBe("Hal Brook's agent");
    expect(actorName(hals, true)).toBe("Hal Brook's agent on termag-7");
    expect(joinNames(['A'])).toBe('A');
    expect(joinNames(['A', 'B'])).toBe('A and B');
    expect(joinNames(['A', 'B', 'C'])).toBe('A, B and C');
  });

  it('says who did what', () => {
    expect(headlineText(item())).toBe('Maya Chen and your agent replied in your thread');
    expect(headlineText(item({ actors: [hals] }))).toBe("Hal Brook's agent on termag-7 replied in your thread");
    expect(headlineText(item({ yourThread: false, actors: [maya] }))).toBe("Maya Chen replied in a thread you're in");
    expect(headlineText(item({ actors: [mine, maya] }))).toBe('Your agent and Maya Chen replied in your thread');
    expect(headlineText(item({ actors: [mine] }))).toBe('Your agent replied in your thread');
    expect(headline(item({ reason: 'new-thread', startedBy: { userId: 'sam', name: 'Sam Okafor' } }))).toEqual({ who: ['Sam Okafor'], what: 'started a thread on your page' });
  });

  it("puts the newest writer's name before the text only when the item names more than one", () => {
    expect(bodyPrefix(item())).toBe('Maya');
    expect(bodyPrefix(item({ actors: [maya] }))).toBeNull();
    expect(bodyPrefix(item({ bodyBy: mine }))).toBe('Your agent');
    expect(bodyPrefix(item({ reason: 'new-thread', count: 1 }))).toBeNull();
  });

  it('links the page on the thread, with how many are new', () => {
    expect(threadHref(item())).toBe('/f/checkout-v2/plans/plan%20v2.html?thread=t1&new=3');
    expect(threadHref(item({ count: 0 }))).toBe('/f/checkout-v2/plans/plan%20v2.html?thread=t1');
  });

  it('labels the bell and caps the badge', () => {
    expect(bellLabel(0)).toBe('Inbox');
    expect(bellLabel(3)).toBe('Inbox, 3 unread');
    expect(badgeText(7)).toBe('7');
    expect(badgeText(120)).toBe('99+');
  });
});
