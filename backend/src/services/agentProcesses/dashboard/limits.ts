/**
 * What a dashboard's filled-in data must keep to, the frontend reader's own
 * limits (`frontend/src/chat/genui/spec.ts` SPEC_MAX_CHARS, `limits.ts`
 * REPEAT_MAX_ITEMS) plus the dashboard's own row caps.
 * `frontend/src/chat/genui/dashboardContract.test.ts` holds them to the
 * frontend's.
 */
export const DASHBOARD_LIMITS = {
  /** The file with its data in, as the viewer reads it (readSpec refuses more). */
  maxChars: 64 * 1024,
  /** The most items one repeat draws: the board's lanes are one repeat. */
  maxRepeatItems: 100,
  /** The dashboard's own: at most this many rows a table, the rest counted in a summary. */
  maxRowsPerTable: 50,
  maxTimelineEvents: 50,
} as const;
