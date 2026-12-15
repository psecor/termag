// Needs-you items for tests (chat/needsYou.ts, pages/chat/NeedsYouPage.tsx).
import type { NeedsYouItem, NeedsYouList } from './needsYou';

/** A question for the editors of project `shop`, answerable, with `over` on top. */
export function item(over: Partial<NeedsYouItem> & { id: string }): NeedsYouItem {
  return {
    kind: 'question', title: 'Ship this release?', question: 'Ship this release?', evidence: '', recommendation: null,
    choices: [{ id: 'ship', label: 'Ship it' }, { id: 'hold', label: 'Hold it' }], freeText: false, tier: '3', defaultAnswer: 'hold',
    due: null, createdAt: '2026-12-10T00:00:00.000+0000', priority: 50, priorityReason: null, assignee: null, forwards: [],
    forwardedToYou: false, canAnswer: true, whyNot: null,
    actions: { answer: `/tasks/${over.id}/answer`, delegate: `/tasks/${over.id}/delegate`, forward: `/tasks/${over.id}/forward` },
    process: { id: 'proc1', slug: 'release', ref: 'shop-files:release', space: 'shop-files', engineKey: 'ap_1', suspended: false },
    instance: { id: 'pi1', businessKey: 'rc-9', version: 1 }, project: { id: 'P1', name: 'shop', role: 'editor' },
    step: { activityId: 'ask_ship', name: 'Ship this release?' }, variables: {},
    ...over,
  };
}

export const list = (items: NeedsYouItem[]): NeedsYouList => ({ items, count: items.length, answerable: items.filter(i => i.canAnswer).length });
