// Composer tips: every tip, one entry each. The card, its slot and the rules are shared
// (pickTip.ts, ComposerTip.tsx), so a new tip is an entry here and its tests. Ids are kept on the server: never reuse one.
import { IDLE_COMPACTION_TIP } from './idleCompactionTip';
import type { Tip, TipMoment } from './types';

export const TIPS: readonly Tip<TipMoment>[] = [
  IDLE_COMPACTION_TIP as unknown as Tip<TipMoment>,
];
