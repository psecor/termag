/**
 * An agent step's reason for its outcome (`termag process result <outcome> --why "<text>"`,
 * "Agent steps" → Completion). One to three sentences of plain text: the instance page's Why card shows it beside the
 * outcome as the agent's own words, and the next agent step's brief carries it as data. The agent wrote it, so it is
 * untrusted: control and bidi characters go, and whitespace runs (newlines too) become one space, so it is one line
 * wherever it is shown. Pure.
 */

/** Control and bidi characters: what agent-written text loses before it is shown or briefed (brief.ts too). */
export const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** The longest reason kept, in characters (code points), after it is tidied. */
export const WHY_MAX_CHARS = 500;
/** A step that declares at least this many outcomes made a choice, so its result needs a reason. */
export const WHY_REQUIRED_OUTCOMES = 2;

export type WhyCheck = { ok: true; why: string | null } | { ok: false; code: 'why_required' | 'why_too_long' | 'bad_why'; error: string };

/** The text as kept: control and bidi characters stripped, whitespace runs one space, trimmed. */
export function tidyWhy(raw: string): string {
  return raw.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
}

/** The reason a `result` gave, checked against the step's declared outcomes: the text to keep (null: none), or why not. */
export function checkWhy(raw: unknown, declared: readonly string[]): WhyCheck {
  if (raw !== undefined && raw !== null && typeof raw !== 'string') return { ok: false, code: 'bad_why', error: 'Give --why as text' };
  const why = typeof raw === 'string' ? tidyWhy(raw) : '';
  const chars = [...why].length;
  if (chars > WHY_MAX_CHARS) {
    return { ok: false, code: 'why_too_long', error: `--why is ${chars} characters; keep it to one to three sentences, at most ${WHY_MAX_CHARS} characters, and run result again` };
  }
  if (!why && declared.length >= WHY_REQUIRED_OUTCOMES) {
    return {
      ok: false, code: 'why_required',
      error: `This step chooses between ${declared.join(', ')}, so say why: add --why "<one to three sentences>" and run result again. People read it on the instance page, and the next step gets it.`,
    };
  }
  return { ok: true, why: why || null };
}
