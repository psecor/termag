import { browserTimezone, cronToPreset, presetToCron, type PresetInput } from './automationSchedule';

/**
 * An automation's editable settings as a form holds them,
 * and the bodies the create and PATCH routes take for one. Both the Lab and
 * chat forms use the same draft and serialization.
 */
export interface AutomationDraft {
  schedule: PresetInput;
  timezone: string;
  prompt: string;
  tier: 'full' | 'read';
  prOnChange: boolean;
  wakeBox: boolean;
  runBox?: string;
  maxRunMinutes: number;
  keepRuns: number;
  enabled: boolean;
  /** A space the notes file is mirrored to between runs (decision 13); null = the box only. */
  spaceName: string | null;
  /** Post each finished run's report to the project's Slack channel. */
  notifySlack: boolean;
  /** Keyword alert: a run whose summary starts with this text, or matches the regex, pings alertTarget; empty is off. */
  alertPrefix: string;
  alertRegex: string;
  /** dm, project, or a Slack channel id. */
  alertTarget: string;
  /** Pauses, with their cause, and box trouble go to alertTarget. */
  healthAlerts: boolean;
  /**
   * Where the notes its runs share are kept, as a choice (under automations-rework-enabled; backend
   * services/automations/projectPlace.ts): its project's Project files, My files, or only on the box. 'space' is a
   * space picked before the rework, kept as it is. Absent: the form doesn't offer the choice.
   */
  notes?: NotesChoice | null;
}

export type NotesChoice = 'project' | 'mine' | 'box' | 'space';

/**
 * Where a new automation's notes go when the person hasn't said: its project's files, else My files while
 * that's on their boxes (the server refuses it otherwise, projectPlace.ts), else only on the box. The form shows it and
 * New session sends it, so the two always agree (Bugbot, #2353).
 */
export function defaultNotesFor(hasProject: boolean, myFilesOnBoxes: boolean): NotesChoice {
  return hasProject ? 'project' : myFilesOnBoxes ? 'mine' : 'box';
}

/** What a draft is read from: an AutomationView, or anything shaped like one. */
export interface AutomationDraftSource {
  /** Null for an automation with no schedule: the draft starts from emptyDraft's. */
  schedule: string | null; timezone: string | null; prompt: string; tier: string; prOnChange: boolean; wakeBox: boolean;
  runBox?: string | null; instanceId?: string | null;
  maxRunMinutes: number; keepRuns: number; enabled: boolean; spaceName?: string | null; notifySlack?: boolean;
  alertPrefix?: string | null; alertRegex?: string | null; alertTarget?: string; healthAlerts?: boolean;
  notes?: NotesChoice | null;
}

/**
 * A new automation's fields. `wakeBox`: whether it wakes its box for each run; true under automations-rework-enabled
 * (new automations wake by default, an existing one keeps its saved setting through draftFrom).
 */
export function emptyDraft(opts: { wakeBox?: boolean } = {}): AutomationDraft {
  return {
    schedule: { preset: 'weekdays', time: '09:00', weekday: 1, cron: '' },
    timezone: browserTimezone(), prompt: '', tier: 'full', prOnChange: true, wakeBox: opts.wakeBox ?? false, maxRunMinutes: 60, keepRuns: 20, enabled: true, spaceName: null, notifySlack: false,
    alertPrefix: '', alertRegex: '', alertTarget: 'dm', healthAlerts: true,
  };
}

/**
 * A draft from a saved automation. `notes`: read its notes choice too, for an editor that offers it (the simple UI's
 * Edit dialog). Lab edits the space by name, so its draft carries no choice and its save never sends one, which the
 * server would otherwise resolve over the space it just picked (Bugbot, Devin, #2353).
 */
export function draftFrom(a: AutomationDraftSource, opts: { notes?: boolean } = {}): AutomationDraft {
  return {
    schedule: a.schedule ? cronToPreset(a.schedule) : emptyDraft().schedule, timezone: a.timezone ?? emptyDraft().timezone, prompt: a.prompt, tier: a.tier === 'read' ? 'read' : 'full',
    prOnChange: a.prOnChange, wakeBox: a.wakeBox, maxRunMinutes: a.maxRunMinutes, keepRuns: a.keepRuns, enabled: a.enabled, spaceName: a.spaceName ?? null, notifySlack: a.notifySlack ?? false,
    runBox: a.runBox ?? a.instanceId ?? undefined,
    alertPrefix: a.alertPrefix ?? '', alertRegex: a.alertRegex ?? '', alertTarget: a.alertTarget ?? 'dm', healthAlerts: a.healthAlerts ?? true,
    ...(opts.notes && a.notes ? { notes: a.notes } : {}),
  };
}

/** The cron a draft means, or null while its schedule fields are incomplete. */
export function draftCron(d: AutomationDraft): string | null {
  return presetToCron(d.schedule);
}

/** What the create and PATCH bodies carry for a draft. */
export function draftBody(d: AutomationDraft) {
  return {
    schedule: draftCron(d) ?? '', timezone: d.timezone, prompt: d.prompt, tier: d.tier, prOnChange: d.prOnChange,
    wakeBox: d.wakeBox, maxRunMinutes: d.maxRunMinutes, keepRuns: d.keepRuns, enabled: d.enabled, spaceName: d.spaceName, notifySlack: d.notifySlack,
    ...(d.runBox ? { runBox: d.runBox } : {}),
    alertPrefix: d.alertPrefix.trim() || null, alertRegex: d.alertRegex.trim() || null, alertTarget: d.alertTarget, healthAlerts: d.healthAlerts,
    // The notes choice, which the server makes into the space it means; a space picked before the rework stays.
    ...(d.notes && d.notes !== 'space' ? { notes: d.notes } : {}),
  };
}

/** Send only the fields the editor changed so a save preserves other updates made while it was open. */
export function draftChanges(original: AutomationDraft, draft: AutomationDraft): Partial<ReturnType<typeof draftBody>> {
  const before = draftBody(original);
  const after = draftBody(draft);
  return Object.fromEntries(
    (Object.keys(after) as (keyof typeof after)[])
      .filter(key => before[key] !== after[key])
      .map(key => [key, after[key]]),
  );
}
