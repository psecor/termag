// The redesigned Settings page's sections, behind
// settings-redesign-enabled: the rail's groups and order, what search matches,
// where j/k and Option+arrows go, and which section an old deep link opens.
// Pure, so the shell (SettingsShell.tsx) stays a thin view over it.

export type SettingsGroup = 'Personal' | 'Work' | 'Connections' | 'Other';

export type SettingsSectionId =
  | 'account' | 'appearance' | 'chat' | 'notifications' | 'usage'
  | 'projects' | 'boxes' | 'my-files' | 'spaces'
  | 'linked-accounts' | 'connectors' | 'ssh-keys'
  | 'privacy' | 'lab';

export interface SettingsSection {
  id: SettingsSectionId;
  group: SettingsGroup;
  name: string;
  /** One line under the section's heading. */
  description: string;
  /** A LaunchPad icon (@launchpad-ui/icons). */
  icon: string;
  /** Words search matches besides the name: the settings the section holds. */
  keywords: string;
}

/** Every section, in rail order. The shell shows those the person has (availableSections). */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  { id: 'account', group: 'Personal', name: 'Account', icon: 'person-outline',
    description: 'Who you are on termag, and where the termag CLI is signed in.',
    keywords: 'profile sign out cli sign-ins devices login laptop first-time setup welcome admin organization' },
  { id: 'appearance', group: 'Personal', name: 'Appearance', icon: 'theme-dark',
    description: 'How termag looks.',
    keywords: 'theme dark light palette match my computer system device theme of the day' },
  { id: 'chat', group: 'Personal', name: 'Chat', icon: 'chat-bubble-outline',
    description: 'Sending and sidebar layout.',
    keywords: 'steer queue send message enter sidebar view rows compact standard group sort older tabs' },
  { id: 'notifications', group: 'Personal', name: 'Notifications', icon: 'notifications-outline',
    description: 'Everything termag tells you about, and where.',
    keywords: 'browser push alerts daily briefing schedule slack dm box notices stopping stopped idle' },
  { id: 'usage', group: 'Personal', name: 'Usage', icon: 'speedometer',
    description: 'What you\'ve spent on agents this month, and whether you\'re on pace.',
    keywords: 'usage spend cost money dollars pace limit claude seat fireworks codex budget projection sidebar widget' },
  { id: 'projects', group: 'Work', name: 'Projects', icon: 'code',
    description: 'Each project\'s repositories, files, sharing and Slack channels.',
    keywords: 'repositories repos project files sharing share slack channels archive rename icon' },
  { id: 'boxes', group: 'Work', name: 'Boxes', icon: 'package-outline',
    description: 'The machines your sessions run on, and how new ones are set up.',
    keywords: 'box boxes start keep running stop placement where new sessions run fresh reuse dotfiles environments resize disk' },
  { id: 'my-files', group: 'Work', name: 'My files', icon: 'folders',
    description: 'Your own files, on every box, and what termag shares without asking.',
    keywords: 'space my files file sharing ask again share' },
  { id: 'spaces', group: 'Work', name: 'Spaces', icon: 'folders',
    description: 'Browse and manage the spaces you own or that are shared with you.',
    keywords: 'shared files members boxes grants roles invites create rename delete' },
  { id: 'linked-accounts', group: 'Connections', name: 'Linked accounts', icon: 'link',
    description: 'The accounts your boxes use: GitHub, Claude through the gateway, Fireworks.',
    keywords: 'credentials github token gh claude gateway fireworks api key org' },
  { id: 'connectors', group: 'Connections', name: 'Connectors', icon: 'plug-connect-outline',
    description: 'The MCP servers your agents can use.',
    keywords: 'mcp servers tools oauth sign in api key slack atlassian jira figma' },
  { id: 'ssh-keys', group: 'Connections', name: 'SSH keys', icon: 'key',
    description: 'The keys that can ssh into your boxes.',
    keywords: 'ssh public key fingerprint ed25519 authorized_keys' },
  { id: 'privacy', group: 'Other', name: 'Privacy', icon: 'shield-key-outline',
    description: 'What termag records about your work, for the people who run it.',
    keywords: 'telemetry chat titles recorded data' },
  { id: 'lab', group: 'Other', name: 'Lab', icon: 'flask',
    description: 'How Lab, termag\'s terminal workspace, looks and behaves.',
    keywords: 'lab terminal font maple jetbrains starfield background backdrop solid colour color metaterm ask boxes activity hyperspace turkeys reset' },
];

export const SETTINGS_GROUPS: readonly SettingsGroup[] = ['Personal', 'Work', 'Connections', 'Other'];

/** What decides whether a section shows: Usage needs usage-pace-enabled, Projects needs projects (user-projects-enabled). */
export interface SectionAvailability {
  usage: boolean;
  projects: boolean;
  spaces: boolean;
  demoVoice: boolean;
  /** Chat has the Idle compaction switch (the account carries idleCompaction): search finds it by its words. */
  idleCompaction: boolean;
  /** Lab has the Start in Lab switch (the account carries startInLab): search finds it by its words. */
  startInLab: boolean;
}

/** What finds Chat's Idle compaction switch, only while it's there, so `idle` still finds Notifications' box notices first. */
const IDLE_COMPACTION_KEYWORDS = 'idle compaction cache context';
/** What finds Lab's Start in Lab switch, only while it's there. */
const START_IN_LAB_KEYWORDS = 'start open opens default landing home page okta';

export function availableSections(a: Partial<SectionAvailability> = {}): SettingsSection[] {
  return SETTINGS_SECTIONS
    .filter(s => (s.id !== 'usage' || a.usage) && (s.id !== 'projects' || a.projects) && (s.id !== 'spaces' || a.spaces))
    .map(s => (s.id === 'chat' && a.demoVoice ? {
      ...s, description: 'Sending, sidebar layout, and demo narration.',
      keywords: `${s.keywords} demo voice narration microphone recording`,
    } : s))
    .map(s => (s.id === 'chat' && a.idleCompaction ? { ...s, keywords: `${s.keywords} ${IDLE_COMPACTION_KEYWORDS}` } : s))
    .map(s => (s.id === 'lab' && a.startInLab ? { ...s, keywords: `${s.keywords} ${START_IN_LAB_KEYWORDS}` } : s));
}

/** The sections a search matches, by name or keyword; every word must match. */
export function filterSections(sections: readonly SettingsSection[], query: string): SettingsSection[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...sections];
  return sections.filter(s => {
    const hay = `${s.name} ${s.group} ${s.keywords}`.toLowerCase();
    return words.every(w => hay.includes(w));
  });
}

/** The section j/k (or Option+↓/↑) moves to: the next or previous one, stopping at the ends. */
export function stepSection(sections: readonly SettingsSection[], current: SettingsSectionId, delta: 1 | -1): SettingsSectionId {
  const i = sections.findIndex(s => s.id === current);
  if (i < 0) return sections[0]?.id ?? current;
  const next = Math.min(sections.length - 1, Math.max(0, i + delta));
  return sections[next].id;
}

/**
 * Deep links from before the redesign, kept working: an anchor on today's
 * page opens the section it moved to and scrolls to the element it names
 * there. The hashes are the ids today's sections carry
 * (pages/settings/*Section.tsx) plus the docs anchors (settingsDocs.ts)
 * people may have copied; `at` is the id of the element to scroll to, which
 * for a section titled by its heading is that heading's id.
 */
const LEGACY_ANCHORS: Readonly<Record<string, { section: SettingsSectionId; at: string }>> = {
  'briefing': { section: 'notifications', at: 'briefing' },
  'box-notices': { section: 'notifications', at: 'box-notices' },
  'demo-voice': { section: 'chat', at: 'demo-voice' },
  'chat-send': { section: 'chat', at: 'chat-send' },
  'idle-compaction': { section: 'chat', at: 'idle-compaction' },
  'where-new-sessions-run': { section: 'boxes', at: 'where-new-sessions-run' },
  'dotfiles': { section: 'boxes', at: 'dotfiles' },
  'file-sharing': { section: 'my-files', at: 'file-sharing' },
  'credentials': { section: 'linked-accounts', at: 'credentials' },
  'credentials-on-your-boxes': { section: 'linked-accounts', at: 'credentials' },
  'mcp': { section: 'connectors', at: 'mcp' },
  'mcp-servers': { section: 'connectors', at: 'mcp' },
  'cli-devices': { section: 'account', at: 'cli-devices' },
  'cli-sign-ins': { section: 'account', at: 'cli-devices' },
  'telemetry': { section: 'privacy', at: 'telemetry' },
};

export interface SettingsTarget {
  /** The section to show, or null for none (a phone then shows the rail). */
  section: SettingsSectionId | null;
  /** The id of an element in the section to scroll to, for an old anchor. */
  anchor: string | null;
}

/**
 * What a URL opens. /settings#<section> is a section; an old anchor
 * (#briefing) opens the section it is in and scrolls to it; /settings/mcp is
 * Connectors (the broker's and the boxes' links). A
 * section the person doesn't have, or an unknown hash, falls back to none.
 */
export function settingsTarget(pathname: string, hash: string, sections: readonly SettingsSection[], demoVoice = false): SettingsTarget {
  const id = decodeHash(hash);
  if (id === 'demo-voice' && !demoVoice) return { section: null, anchor: null };
  const has = (s: SettingsSectionId) => sections.some(x => x.id === s);
  if (id && has(id as SettingsSectionId)) return { section: id as SettingsSectionId, anchor: null };
  const moved = id ? LEGACY_ANCHORS[id] : undefined;
  if (moved && has(moved.section)) return { section: moved.section, anchor: moved.at };
  if (/\/settings\/mcp\/?$/.test(pathname) && has('connectors')) return { section: 'connectors', anchor: null };
  return { section: null, anchor: null };
}

function decodeHash(hash: string): string {
  const raw = hash.replace(/^#/, '');
  try { return decodeURIComponent(raw).toLowerCase(); } catch { return raw.toLowerCase(); }
}

/** A section's URL, keeping only Lab's ?from=labs (Back's target) from the current search. */
export function sectionHref(search: string, id: SettingsSectionId | null): string {
  const kept = new URLSearchParams(search).get('from') === 'labs' ? '?from=labs' : '';
  return `/settings${kept}${id ? `#${id}` : ''}`;
}

/** Whether a key event is aimed at something that takes typing, where j/k and Esc are the field's. */
export function isTypingTarget(el: EventTarget | null): boolean {
  if (!el || typeof (el as Element).closest !== 'function') return false;
  const e = el as HTMLElement;
  if (e.isContentEditable) return true;
  return !!e.closest(`${TEXT_INPUT}, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [role="combobox"]`);
}

/** An input that takes typing: not a switch, checkbox or radio (LaunchPad's Switch focuses its hidden checkbox). */
const TEXT_INPUT = 'input' + ['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file']
  .map(t => `:not([type="${t}"])`).join('');

export type ShellKey = { kind: 'step'; delta: 1 | -1 } | { kind: 'back' } | { kind: 'search' } | null;

/** What a keydown on the page means to the shell, or null when it's someone else's. */
export function shellKey(e: Pick<KeyboardEvent, 'key' | 'altKey' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'defaultPrevented' | 'target' | 'isComposing'>): ShellKey {
  if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey) return null;
  if (isTypingTarget(e.target)) return null;
  if (e.key === 'Escape' && !e.altKey && !e.shiftKey) return { kind: 'back' };
  if (e.altKey && e.key === 'ArrowDown') return { kind: 'step', delta: 1 };
  if (e.altKey && e.key === 'ArrowUp') return { kind: 'step', delta: -1 };
  if (e.altKey || e.shiftKey) return null;
  // In a list (Settings › Projects'), letters are its typeahead; Esc and Option+arrows still act.
  if (e.target && typeof (e.target as Element).closest === 'function' && (e.target as Element).closest('[role="listbox"]')) return null;
  if (e.key === 'j') return { kind: 'step', delta: 1 };
  if (e.key === 'k') return { kind: 'step', delta: -1 };
  if (e.key === '/') return { kind: 'search' };
  return null;
}
