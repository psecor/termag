// Tool calls in an SDK chat: one card per call, led by what the call says it
// is for, and a run of consecutive calls folded into one row
// (chat/toolRuns.ts) that opens to its cards.
import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@launchpad-ui/components';
import { RunTime, ToolTime } from './ChatTimes';
import { toolSummary, type ToolResultRef } from '../../chat/sdkChat';
import { useToolGroupAnswer } from '../../chat/toolGroupHeadings';
import { alwaysShown, runHeading, runSummary, toolIntent, type ToolItem } from '../../chat/toolRuns';
import { AgentCallRow, isAgentRow, SubagentsContext } from './Subagents';
import { AskCallRow, AsksContext, AsksLine, isAskRow } from './Asks';
import { LP_THEME } from '../../launchpad/theme';

/**
 * Loads a tool_result's whole body, which a history page carried only a head
 * of (agent chat-tool-result-v1). SdkChatView provides it from the chat, so a
 * card can ask for the rest. `found: false` once the transcript no longer has
 * it; `truncated` when the box's own read limit cut it short.
 */
export type ToolResultLoader = (ref: ToolResultRef) => Promise<
  { found: false } | { found: true; text: string; chars: number; truncated: boolean }
>;
export const ToolResultContext = createContext<ToolResultLoader | null>(null);

/** How much of a loaded body a card draws at a time (see `ToolResult`). */
const WHOLE_STEP = 200_000;

/** A body's size for the button: characters are close enough to bytes at this scale. */
function sizeLabel(chars: number): string {
  if (chars >= 1024 * 1024) return `${(chars / (1024 * 1024)).toFixed(1)} MB`;
  if (chars >= 1024) return `${Math.round(chars / 1024)} KB`;
  return `${chars} characters`;
}

/**
 * A call's result, and, when the page carried only its first 16 KB, the
 * button that asks the box for the rest. The whole body is kept here, so it
 * stays loaded while the card is open, but it is drawn `WHOLE_STEP` characters
 * at a time and "Show more" brings the rest: the box can hand back 4 MiB, and
 * one text node that big is laid out again on every render of the card, on the
 * page whose load time this change is about. A short body is drawn whole at
 * once; nothing is ever cut, only revealed.
 */
function ToolResult({ result, resultRef }: { result: string | null; resultRef?: ToolResultRef }) {
  const load = useContext(ToolResultContext);
  const [whole, setWhole] = useState<{ text: string; truncated: boolean } | null>(null);
  const [drawn, setDrawn] = useState(WHOLE_STEP);
  const [gone, setGone] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const shown = useMemo(() => (whole ? whole.text.slice(0, drawn) : null), [whole, drawn]);
  const rest = whole ? whole.text.length - (shown?.length ?? 0) : 0;
  const fetchWhole = () => {
    if (!load || !resultRef) return;
    setLoading(true);
    setFailure(null);
    load(resultRef)
      .then(r => {
        if (r.found) {
          setWhole({ text: r.text, truncated: r.truncated });
          setDrawn(WHOLE_STEP);
        } else setGone(true);
      })
      .catch((err: unknown) => setFailure(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  };
  return (
    <>
      <pre className="sdk-tool-result">{shown ?? (result || '(no output)')}</pre>
      {rest > 0 && (
        <div className="sdk-tool-note sdk-tool-more">
          <span>
            Showing the first {shown!.length.toLocaleString()} of {whole!.text.length.toLocaleString()} characters.
          </span>
          <Button variant="minimal" size="small" className={LP_THEME} onPress={() => setDrawn(d => d + WHOLE_STEP)}>
            {`Show ${Math.min(WHOLE_STEP, rest).toLocaleString()} more characters`}
          </Button>
        </div>
      )}
      {resultRef && load && !whole && !gone && (
        <div className="sdk-tool-note sdk-tool-more">
          <span>Only the start of this output came with the chat.</span>
          {/* Its own lp-theme: the chat root carries one only under the chrome refresh, and an ask's tab is not in it. */}
          <Button variant="minimal" size="small" className={LP_THEME} onPress={fetchWhole} isDisabled={loading}>
            {loading ? 'Loading full output…' : `Load full output · ${sizeLabel(resultRef.chars)}`}
          </Button>
          {failure && <span role="status">{failure}</span>}
        </div>
      )}
      {resultRef && gone && <div className="sdk-tool-note">The full output is no longer in the transcript.</div>}
      {whole?.truncated && <div className="sdk-tool-note">Stopped at the box&rsquo;s read limit.</div>}
    </>
  );
}

/**
 * A skill Claude loaded, as one closed row: "Used skill `termag-spaces`".
 * Its instructions (the SKILL.md Claude Code feeds it) open underneath.
 */
export function SkillCard({ name, text, state = 'done', resultRef }: { name: string | null; text: string | null; state?: 'running' | 'error' | 'done'; resultRef?: ToolResultRef }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="sdk-tool sdk-skill" data-state={state}>
      <button type="button" className="sdk-tool-head" onClick={() => setOpen(o => !o)} aria-expanded={open}>
        <span className="sdk-tool-mark" aria-hidden="true">{state === 'running' ? '◌' : state === 'error' ? '✗' : '✓'}</span>
        <span className="sdk-tool-title">{state === 'running' ? 'Loading skill' : state === 'error' ? 'Skill failed' : 'Used skill'}</span>
        {name && <code className="sdk-skill-name">{name}</code>}
        <span className="sdk-tool-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="sdk-tool-body">
          {text ? <ToolResult result={text} resultRef={resultRef} /> : <div className="sdk-tool-note">No instructions came back</div>}
        </div>
      )}
    </div>
  );
}

const BACKGROUND_LABEL: Record<NonNullable<ToolItem['background']>, { mark: string; text: string }> = {
  running: { mark: '◐', text: 'running in background' },
  done: { mark: '✓', text: 'finished in background' },
  failed: { mark: '✗', text: 'failed in background' },
  stopped: { mark: '–', text: 'ended with the turn' },
};

export function ToolCard({ item }: { item: ToolItem }) {
  const [open, setOpen] = useState(false);
  // With subagents on, an Agent call is its subagent's row (Subagents.tsx).
  const agents = useContext(SubagentsContext);
  // And a `termag ask` call is the row of the ask it sent (Asks.tsx).
  const asks = useContext(AsksContext);
  if (agents && isAgentRow(agents, item)) return <AgentCallRow item={item} ui={agents} />;
  if (asks && isAskRow(asks, item)) return <AskCallRow item={item} ui={asks} />;
  const { title, detail } = toolSummary(item.name, item.input);
  const state = !item.done ? 'running' : item.isError ? 'error' : 'done';
  if (item.name === 'Skill') return <SkillCard name={detail} text={item.skill ?? item.result} state={state} resultRef={item.skill ? undefined : item.resultRef} />;
  const command = item.name === 'Bash' && detail ? `$ ${detail}` : null;
  // The call's own description leads; the command or path it ran stays beside it.
  const intent = toolIntent(item);
  const secondary = detail === intent ? null : detail;
  // A background call's result only says it started: the card follows the task.
  const bg = state === 'done' && item.background ? BACKGROUND_LABEL[item.background] : null;
  return (
    <div className="sdk-tool" data-state={state} data-intent={intent ? true : undefined} data-background={item.background}>
      <button type="button" className="sdk-tool-head" onClick={() => setOpen(o => !o)} aria-expanded={open}>
        <span className="sdk-tool-mark" aria-hidden="true">{state === 'running' ? '◌' : state === 'error' ? '✗' : bg ? bg.mark : '✓'}</span>
        <span className="sdk-tool-title">{title}</span>
        {intent && <span className="sdk-tool-intent">{intent}</span>}
        {secondary && <span className="sdk-tool-detail" title={secondary}>{secondary}</span>}
        {bg && <span className="sdk-tool-bg">{bg.text}</span>}
        <ToolTime item={item} />
        <span className="sdk-tool-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="sdk-tool-body">
          {command ? <pre className="sdk-tool-input">{command}</pre>
            : <pre className="sdk-tool-input">{JSON.stringify(item.input, null, 2)}</pre>}
          {item.result != null && <ToolResult result={item.result} resultRef={item.resultRef} />}
          {item.result == null && item.done && <div className="sdk-tool-note">No result (the turn was stopped)</div>}
        </div>
      )}
    </div>
  );
}

/** How long a live run waits for the box's answer before it takes its fallback; the box gives up first (20 s). */
export const HEADING_WAIT_MS = 30_000;

/**
 * `leadIn`: the assistant text just before the run, its heading when Haiku's
 * has failed or is off.
 * `settled`: no more calls can join the run (something follows it, or the
 * turn is over). Until then the step going on shows on a muted line under
 * the heading, and only there: the call running now gets no card of its own
 * in the shut run (chat/toolRuns.ts, alwaysShown), so the run's height holds
 * while its calls come and go.
 * `live`: the run is in the turn running now. `asks`: the box is asking
 * Haiku for that turn's headings (its turn-start said so: never for an ask's
 * turn, a box from before them, or a sender with the flag off). Only a live
 * run of such a turn waits for its answer, on a placeholder, and the wait is
 * the run's (the store's clock, from the first time this page waited on it),
 * so it never lasts longer than HEADING_WAIT_MS however often the transcript
 * is redrawn, and it goes on past the turn's end, since the ask is already
 * out. Anything else takes the fallback at once.
 *
 * The heading line is written once: the first words it shows stay, kept in
 * the store for every later ToolRun of the run, and on a reload (the box keeps
 * its answer, and a failure with its calls, so the same words come back).
 */
export function ToolRun({ runKey, tools, leadIn = null, settled = true, live = false, asks = true }: {
  runKey: string; tools: ToolItem[]; leadIn?: string | null; settled?: boolean; live?: boolean; asks?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { store, headingsOn, answer } = useToolGroupAnswer(runKey);
  const at = Date.now();
  const unanswered = store != null && answer == null;
  const since = unanswered ? store.waitSince(runKey, live && asks ? at : undefined) : null;
  const left = since == null ? 0 : since + HEADING_WAIT_MS - at;
  const waiting = unanswered && left > 0;
  // Redraw once the wait is over, so its fallback shows.
  const [, wake] = useState(0);
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setTimeout(() => wake(n => n + 1), left);
    return () => clearTimeout(timer);
  }, [waiting, left > 0, since]);
  const summary = runSummary(tools);
  const now = runHeading(tools, { leadIn, headingsOn, answer, pending: waiting });
  // Kept from the first time it has words. Without Haiku's headings the lead-in
  // or labels follow the run as before; with them, nothing replaces them.
  const placeholderShown = useRef(false);
  if (now.text == null) placeholderShown.current = true;
  if (store && !store.chosen(runKey) && now.text != null) store.choose(runKey, { text: now.text, source: now.source });
  const line = store ? store.chosen(runKey) : (now.text != null ? { text: now.text, source: now.source } : null);
  // Words that replace the placeholder fade in, once; words there from the first render (a reload) just show.
  const fadeIn = line != null && placeholderShown.current;
  const stepShown = !settled || summary.running > 0;
  // A subagent's row shows with the run shut too: it is where its transcript opens.
  const agents = useContext(SubagentsContext);
  // A run's asks fold into one quiet line while it is shut, and are their own rows once it is open.
  const askUi = useContext(AsksContext);
  const askCalls = askUi && !open ? tools.filter(t => isAskRow(askUi, t)) : [];
  const pinned = alwaysShown(tools).filter(t => !askCalls.includes(t));
  const shown = open ? tools : agents ? tools.filter(t => isAgentRow(agents, t) || pinned.includes(t)) : pinned;
  return (
    <div className="sdk-run" data-state={summary.state} data-source={line?.source ?? 'pending'} data-open={open || undefined}>
      <button type="button" className="sdk-run-head" onClick={() => setOpen(o => !o)} aria-expanded={open}>
        <span className="sdk-tool-mark" aria-hidden="true">{summary.state === 'running' ? '◌' : summary.state === 'error' ? '✗' : '✓'}</span>
        <span className="sdk-run-text">
          {line
            ? <span className="sdk-run-title" data-swapped={fadeIn || undefined} title={line.text === summary.counts ? undefined : summary.counts}>{line.text}</span>
            : <span className="sdk-run-title sdk-run-placeholder" aria-label="Writing a heading" />}
          {stepShown && summary.step && <span className="sdk-run-step">{summary.step}</span>}
        </span>
        {summary.failed > 0 && (
          <span className="sdk-run-failed" title={summary.state === 'error' ? undefined : 'Later calls went on past these'}>
            {summary.failed} failed
          </span>
        )}
        <RunTime tools={tools} />
        <span className="sdk-tool-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
      </button>
      {(shown.length > 0 || askCalls.length > 0) && (
        <div className="sdk-run-body">
          {shown.map(t => <ToolCard key={t.key} item={t} />)}
          {askUi && askCalls.length > 0 && <AsksLine items={askCalls} ui={askUi} />}
        </div>
      )}
    </div>
  );
}
