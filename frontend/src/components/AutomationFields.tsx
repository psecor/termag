import React, { useEffect, useMemo, useState } from 'react';
import { automationsApi, spacesApi, type SchedulePreview, type SpaceView } from '../services/api';
import { PRESETS, WEEKDAYS, occurrenceShort, type PresetInput } from '../utils/automationSchedule';
import { draftCron, type AutomationDraft, defaultNotesFor } from '../utils/automationDraft';
import { FLAGS, useFlag } from '../flags';
import { useAuth } from '../contexts/AuthContext';
import { nativeAutomationControls, type AutomationFieldControls } from './AutomationFieldControls';

/**
 * The fields that make a project an automation: the
 * schedule (a preset or a cron, in a timezone, with the next occurrences in
 * words from the server before Save), the prompt, and under Advanced the
 * tier, PR-on-change, wake-the-box with its estimate, time limit, runs to
 * keep and enabled. Shared by the New automation dialog (NewProjectForm in
 * automation mode), the automation page's edit form and New session's
 * schedule dialog (pages/chat/SchedulePicker.tsx), so they cannot drift. The
 * draft itself, and its bodies, are utils/automationDraft.ts.
 */

const TIMEZONES: string[] = (() => {
  try {
    const sv = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf;
    return sv ? sv('timeZone') : [];
  } catch { return []; }
})();

export const TIER_HELP: Record<'full' | 'read', string> = {
  full: 'The agent uses automatic tool review while nobody is watching. It can commit, push and open PRs with your GitHub access, on text nobody vetted.',
  read: 'Read-only: Claude can read the repository and report, nothing else.',
};

/** The server's reading of a draft's schedule: its next occurrences, or why it cannot run. */
export interface ScheduleCheck {
  preview: SchedulePreview | null;
  error: string | null;
  /** A preview came back and it is not too frequent: the schedule can be saved. */
  valid: boolean;
}

/**
 * Asks /preview about a draft's schedule, 300 ms after its last change. A
 * parent whose fields come and go (New session's schedule dialog) holds the
 * check itself, so it keeps up while the fields are closed; off, it asks
 * nothing and keeps its last answer.
 */
export function useScheduleCheck(draft: AutomationDraft, on = true): ScheduleCheck {
  const cron = draftCron(draft);
  const [preview, setPreview] = useState<SchedulePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewKey = `${cron}|${draft.timezone}|${draft.wakeBox}|${draft.maxRunMinutes}`;
  useEffect(() => {
    if (!on) return;
    if (!cron || !draft.timezone) { setPreview(null); setPreviewError(cron ? null : 'Fill in the time'); return; }
    let cancelled = false;
    const t = setTimeout(() => {
      automationsApi.preview({ schedule: cron, timezone: draft.timezone, wakeBox: draft.wakeBox, maxRunMinutes: draft.maxRunMinutes })
        .then(p => { if (!cancelled) { setPreview(p); setPreviewError(null); } })
        .catch(err => {
          if (cancelled) return;
          setPreview(null);
          setPreviewError((err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? 'Could not read that schedule');
        });
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey, on]);
  return { preview, error: previewError, valid: !!preview && !previewError && preview.tooFrequent === null };
}

/** "about 1 h" or "about 25 min": how long a day the schedule keeps the box up. */
export function boxUpWords(minutes: number): string {
  return minutes >= 60 ? `${Math.round(minutes / 60)} h` : `${minutes} min`;
}

/**
 * What the Box section says under its switch (the approved mock). On, what it costs: the box starts on
 * schedule and each run keeps it up, with the schedule's runs at their time limit as the daily figure (the preview's
 * keepsBoxUpMinutesPerDay: run time, not a projection of uptime, so it says the box can stay up after a run and is
 * capped at a day; Devin, #2312), and a running box costs money. Off, what that means: runs due while it sleeps are
 * skipped, and Run now still wakes it (backend scheduler.ts wakesBox).
 */
export function wakeWords(i: { wake: boolean; box: string | null; minutesPerDay: number | null }): string {
  const box = i.box || 'the box';
  if (!i.wake) return `Runs due while ${box} sleeps are skipped, and the run list says so. Run now still wakes it.`;
  const start = i.box ? `This starts ${i.box} on schedule.` : 'This starts the box on schedule.';
  const wakes = `${start} Each run wakes it if it's asleep and keeps it up until the run ends`;
  if (i.minutesPerDay === null || i.minutesPerDay <= 0) return `${wakes}. The box costs money while it runs.`;
  const runs = i.minutesPerDay >= 24 * 60 ? 'all day' : `about ${boxUpWords(i.minutesPerDay)} a day`;
  return `${wakes}: runs at their time limit come to ${runs} on this schedule, and the box can stay up a while after each. The box costs money while it runs.`;
}

/** What Where it lives says of the notes choice (the approved mock). */
export function notesWords(notes: AutomationDraft['notes']): string {
  if (notes === 'box') return 'Each run is a session in termag, under its Automations group. The notes the runs share stay on the box, and go if the box does.';
  if (notes === 'space') return 'The notes the runs share are kept in the space picked for them, read before each run and saved after it.';
  const where = notes === 'project' ? 'Project files' : 'My files';
  return `Each run is a session in termag, under its Automations group. The notes the runs share are kept in ${where}, read before each run and saved after it, so they outlive the box.`;
}

export function AutomationFields({
  draft, onChange, showEnabled = true, idPrefix = 'af', onValidity, onFullTierTick, check, showPrompt = true,
  tierElsewhere = false, webhookHost = null, triggersFixed = null, t3Task = false, fullOnly = false,
  controls = nativeAutomationControls, boxName = null, projectName,
}: {
  draft: AutomationDraft;
  /**
   * An automation whose triggers are not one schedule (several, or an
   * incoming webhook), in words: shown in place of the schedule fields, which
   * can't say them; the page's Save leaves them out.
   */
  triggersFixed?: string | null;
  /** The automation's webhook host, on its page: said beside the alerts, since the webhook is set from the CLI. */
  webhookHost?: string | null;
  onChange: (next: AutomationDraft) => void;
  /** The create form has no "enabled" switch beside the create button; the page does. */
  showEnabled?: boolean;
  idPrefix?: string;
  /** Whether the schedule as previewed can be saved: a preview came back and it is not too frequent. Lets a parent's submit wait for it. */
  onValidity?: (ok: boolean) => void;
  /**
   * A create form passes this: the full tier is the owner's trust tick (it
   * sets the project's chatTrustedAt), so it is an explicit checkbox in the
   * default view, and Create waits for it. Reports the box's state; false
   * again when the tier changes.
   */
  onFullTierTick?: (ticked: boolean) => void;
  /** The parent's useScheduleCheck for this draft, when it holds one; else the fields ask themselves. */
  check?: ScheduleCheck;
  /** New session types the prompt as its message. */
  showPrompt?: boolean;
  /**
   * The tier is picked outside these fields (New session's permission pill),
   * and the draft carries that pick: its warning stays in view, its select goes.
   */
  tierElsewhere?: boolean;
  /** The desktop task owns the prompt, permissions and run settings for T3. */
  t3Task?: boolean;
  /** A Codex automation requires full permissions. */
  fullOnly?: boolean;
  controls?: AutomationFieldControls;
  /** The box its runs land on, for the Box section's words; "the box" when unknown. */
  boxName?: string | null;
  /**
   * The project it belongs to, for Where it lives: its name, null for none. Absent: the section isn't
   * drawn (a form that can't say), and the old space mirror stays.
   */
  projectName?: string | null;
}) {
  const { Select, Entry, Check, Switch, Settings } = controls;
  // The automations rework: waking the box is its own section, out of Run settings, and says what it costs.
  const rework = useFlag(FLAGS.automationsRework, false);
  // My files is offered only while the person has it on their boxes: the notes mirror grants it to the box.
  const myFilesOk = useAuth().user?.myFilesOnBoxes !== false;
  const defaultNotes = defaultNotesFor(!!projectName, myFilesOk);
  const [fullTick, setFullTick] = useState(false);
  useEffect(() => { setFullTick(false); }, [draft.tier]);
  useEffect(() => { onFullTierTick?.(draft.tier === 'full' && fullTick); }, [draft.tier, fullTick, onFullTierTick]);
  const set = <K extends keyof AutomationDraft>(k: K, v: AutomationDraft[K]) => onChange({ ...draft, [k]: v });
  const setSchedule = (patch: Partial<PresetInput>) => onChange({ ...draft, schedule: { ...draft.schedule, ...patch } });
  const cron = draftCron(draft);
  const ownCheck = useScheduleCheck(draft, !check && triggersFixed === null);
  const { preview, error: previewError, valid: checked } = check ?? ownCheck;
  const scheduleValid = triggersFixed !== null || checked;
  useEffect(() => { onValidity?.(scheduleValid); }, [scheduleValid, onValidity]);
  const tzOptions = useMemo(() => (TIMEZONES.length && !TIMEZONES.includes(draft.timezone) ? [draft.timezone, ...TIMEZONES] : TIMEZONES), [draft.timezone]);
  // The spaces the owner can write to, for mirroring the notes file.
  const [spaces, setSpaces] = useState<SpaceView[] | null>(null);
  useEffect(() => {
    if (t3Task) return;
    let cancelled = false;
    spacesApi.list().then(r => { if (!cancelled) setSpaces(r.spaces.filter(s => (s.role === 'owner' || s.role === 'editor') && !s.readOnly)); }).catch(() => { if (!cancelled) setSpaces([]); });
    return () => { cancelled = true; };
  }, [t3Task]);
  const spaceOptions = [
    { value: '', label: 'the box only' },
    ...(draft.spaceName && !spaces?.some(s => s.name === draft.spaceName) ? [{ value: draft.spaceName, label: draft.spaceName }] : []),
    ...(spaces ?? []).map(s => ({ value: s.name, label: s.name })),
  ];
  const id = (s: string) => `${idPrefix}-${s}`;
  // Alerts and the webhook: the server refuses them with the flag off too.
  const alertsOn = useFlag(FLAGS.automationAlerts, false);
  const targetKind = draft.alertTarget === 'dm' || draft.alertTarget === 'project' ? draft.alertTarget : 'channel';

  return (
    <>
      {triggersFixed !== null ? (
        <fieldset className="npf-fieldset af-schedule">
          <legend>Triggers</legend>
          <p className="usage-dim">{triggersFixed}. This form edits a single schedule, so Save leaves these triggers as they are.</p>
        </fieldset>
      ) : (
      <fieldset className="npf-fieldset af-schedule">
        <legend>Schedule</legend>
        <Select id={id('preset')} label="Runs" value={draft.schedule.preset}
          onChange={value => setSchedule({ preset: value as PresetInput['preset'] })}
          options={PRESETS.map(p => ({ value: p.id, label: p.label }))} />
        {draft.schedule.preset === 'weekly' && (
          <Select id={id('weekday')} label="On" value={String(draft.schedule.weekday)}
            onChange={value => setSchedule({ weekday: Number(value) })}
            options={WEEKDAYS.map((label, i) => ({ value: String(i), label }))} />
        )}
        {(draft.schedule.preset === 'daily' || draft.schedule.preset === 'weekdays' || draft.schedule.preset === 'weekly') && (
          <Entry id={id('time')} label="At" type="time" value={draft.schedule.time} onChange={time => setSchedule({ time })} />
        )}
        {draft.schedule.preset === 'custom' && (
          <Entry id={id('cron')} label="Cron" value={draft.schedule.cron} onChange={cron => setSchedule({ cron })}
            placeholder="minute hour day month weekday, e.g. 0 9 * * 1-5" spellCheck={false} />
        )}
        {tzOptions.length ? (
          <Select id={id('tz')} label="Timezone" value={draft.timezone} onChange={value => set('timezone', value)}
            options={tzOptions.map(z => ({ value: z, label: z }))} />
        ) : (
          <Entry id={id('tz')} label="Timezone" value={draft.timezone} onChange={value => set('timezone', value)} placeholder="America/New_York" />
        )}
        <div className="af-preview usage-dim" aria-live="polite">
          {previewError ? <span className="error-text">{previewError}</span>
            : preview ? (
              <>
                {preview.tooFrequent !== null && <span className="error-text">Runs every {preview.minGapMinutes} minutes; the minimum is {preview.tooFrequent}. </span>}
                Next: {preview.next.slice(0, 3).map(n => occurrenceShort(n, draft.timezone)).join(', ')}
                {!rework && !t3Task && preview.keepsBoxUpMinutesPerDay !== null && <> · would keep the box up about {boxUpWords(preview.keepsBoxUpMinutesPerDay)} a day</>}
              </>
            ) : cron ? 'Checking the schedule…' : null}
        </div>
      </fieldset>
      )}
      {rework && draft.runBox !== 'auto' && (
        <fieldset className="npf-fieldset af-box">
          <legend>Box</legend>
          <Switch checked={draft.wakeBox} onChange={value => set('wakeBox', value)}>Wake the box for each run</Switch>
          <div className={`npf-note ${draft.wakeBox ? 'af-warn' : 'usage-dim'}`} aria-live="polite">
            {wakeWords({ wake: draft.wakeBox, box: boxName, minutesPerDay: t3Task ? null : preview?.keepsBoxUpMinutesPerDay ?? null })}
          </div>
        </fieldset>
      )}
      {rework && projectName !== undefined && !t3Task && (
        <fieldset className="npf-fieldset af-where">
          <legend>Where it lives</legend>
          <div className="npf-note"><strong>Project</strong> {projectName ?? 'No project'}</div>
          <Select id={id('notes')} label="Notes" value={draft.notes ?? defaultNotes}
            onChange={value => set('notes', value as AutomationDraft['notes'])}
            options={[
              ...(projectName ? [{ value: 'project', label: 'Project files' }] : []),
              ...(myFilesOk || draft.notes === 'mine' ? [{ value: 'mine', label: 'My files' }] : []),
              { value: 'box', label: 'Only on the box' },
              ...(draft.notes === 'space' && draft.spaceName ? [{ value: 'space', label: `The space ${draft.spaceName}` }] : []),
            ]}>
            <span className="npf-note usage-dim">{notesWords(draft.notes ?? defaultNotes)}</span>
          </Select>
        </fieldset>
      )}
      {!t3Task && (
        <>
          {showPrompt && <Entry id={id('prompt')} label="Prompt" value={draft.prompt} onChange={value => set('prompt', value)} rows={6}
            placeholder="What each run should do. It starts on a fresh branch from the default branch, with notes from earlier runs." />}
          {/* Keep the permission choice and warning in view, above Run settings. */}
          {!tierElsewhere && (
            <Select id={id('tier')} label="Permissions" value={draft.tier} onChange={value => set('tier', value as 'full' | 'read')}
              options={[
                { value: 'full', label: 'Full with automatic review' },
                { value: 'read', label: 'Read-only', disabled: fullOnly },
              ]}>
              {fullOnly && <span className="npf-note usage-dim">Choose a Claude model before switching to read-only.</span>}
            </Select>
          )}
          <div className={`npf-note ${draft.tier === 'full' ? 'af-warn' : 'usage-dim'}`}>{TIER_HELP[draft.tier]}</div>
          {draft.tier === 'full' && onFullTierTick && (
            <Check checked={fullTick} onChange={setFullTick} className="af-warn"><strong>I trust this repository.</strong> Runs get the full tier with nobody watching; this is the project's trust tick.</Check>
          )}
          {draft.tier === 'full' && (
            <Check checked={draft.prOnChange} onChange={value => set('prOnChange', value)}>Push the branch and open a draft PR when a run committed</Check>
          )}
        </>
      )}
      <Settings>
        {!rework && draft.runBox !== 'auto' && <Check checked={draft.wakeBox} onChange={value => set('wakeBox', value)}>Start the box for a run when it is stopped or hibernated</Check>}
        <Check checked={draft.notifySlack} onChange={value => set('notifySlack', value)}>Post each run's result to the project's Slack channel</Check>
        {!t3Task && (
          <>
            <Entry id={id('max')} label="Time limit (minutes)" type="number" min={1} max={240} value={String(draft.maxRunMinutes)}
              onChange={value => set('maxRunMinutes', Math.max(1, Number(value) || 1))} />
            <Entry id={id('keep')} label="Runs to keep" type="number" min={1} max={50} value={String(draft.keepRuns)}
              onChange={value => set('keepRuns', Math.max(1, Number(value) || 1))} />
            {!(rework && projectName !== undefined) && <Select id={id('space')} label="Mirror notes to a space" value={draft.spaceName ?? ''}
              onChange={value => set('spaceName', value || null)} options={spaceOptions}>
              <span className="npf-note usage-dim">The notes file is pulled from the space before each run and pushed after it, so it outlives the box.</span>
            </Select>}
          </>
        )}
        {alertsOn && (
          <fieldset className="npf-fieldset af-alerts">
            <legend>Alerts</legend>
            <span className="npf-note usage-dim">Sent by termag itself, so they arrive whether or not your computer is on.</span>
            <Entry id={id('alert-prefix')} label="When a run's result starts with" value={draft.alertPrefix}
              onChange={value => set('alertPrefix', value)} placeholder="BLOCKER:" spellCheck={false} maxLength={200} />
            <Entry id={id('alert-regex')} label="or matches the pattern" value={draft.alertRegex}
              onChange={value => set('alertRegex', value)} placeholder="/fail(ed|ure)/i" spellCheck={false} maxLength={200} />
            <Check checked={draft.healthAlerts} onChange={value => set('healthAlerts', value)}>Tell me when it pauses (and why) or its box is unavailable</Check>
            <Select id={id('alert-target')} label="Send alerts to" value={targetKind}
              onChange={value => set('alertTarget', value === 'channel' ? '' : value)}
              options={[
                { value: 'dm', label: 'my Slack DMs' },
                { value: 'project', label: "the project's Slack channel" },
                { value: 'channel', label: 'another Slack channel…' },
              ]}>
              {targetKind === 'channel' && (
                <Entry id={id('alert-channel')} label="Slack channel id" hideLabel value={draft.alertTarget}
                  onChange={value => set('alertTarget', value.trim().toUpperCase())} placeholder="C0123ABCD45 (at the bottom of the channel's details)" spellCheck={false} />
              )}
            </Select>
            {webhookHost && <span className="npf-note usage-dim">Webhook: run events go to {webhookHost}. Change it with <code>termag automation edit --webhook</code>.</span>}
          </fieldset>
        )}
        {showEnabled && <Check checked={draft.enabled} onChange={value => set('enabled', value)}>Enabled</Check>}
      </Settings>
    </>
  );
}
