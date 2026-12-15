// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  SETTINGS_GROUPS, SETTINGS_SECTIONS, availableSections, filterSections, sectionHref, settingsTarget, shellKey, stepSection,
} from './sections';

const all = availableSections();
const ids = (s: readonly { id: string }[]) => s.map(x => x.id);

describe('the rail', () => {
  it('lists the sections in group order, Projects only with projects', () => {
    expect(ids(all)).toEqual([
      'account', 'appearance', 'chat', 'notifications',
      'boxes', 'my-files',
      'linked-accounts', 'connectors', 'ssh-keys',
      'privacy', 'lab',
    ]);
    expect(ids(availableSections({ projects: true }))).toEqual([
      'account', 'appearance', 'chat', 'notifications',
      'projects', 'boxes', 'my-files',
      'linked-accounts', 'connectors', 'ssh-keys',
      'privacy', 'lab',
    ]);
    const groups = SETTINGS_SECTIONS.map(s => s.group);
    expect([...new Set(groups)]).toEqual(SETTINGS_GROUPS);
  });

  it('lists Usage, after Notifications, only with usage-pace on', () => {
    expect(ids(all)).not.toContain('usage');
    const withUsage = ids(availableSections({ usage: true }));
    expect(withUsage.indexOf('usage')).toBe(withUsage.indexOf('notifications') + 1);
  });

  it('gives every section a unique id, a description and an icon', () => {
    expect(new Set(ids(SETTINGS_SECTIONS)).size).toBe(SETTINGS_SECTIONS.length);
    for (const s of SETTINGS_SECTIONS) {
      expect(s.description.length, s.id).toBeGreaterThan(10);
      expect(s.icon, s.id).toMatch(/^[a-z-]+$/);
    }
  });
});

describe('search', () => {
  it('matches a section by name or by a setting it holds, ignoring case', () => {
    expect(ids(filterSections(all, 'ssh'))).toEqual(['ssh-keys']);
    expect(ids(filterSections(all, 'Briefing'))).toEqual(['notifications']);
    expect(ids(filterSections(all, 'github'))).toEqual(['linked-accounts']);
    expect(ids(filterSections(all, 'mcp'))).toEqual(['connectors']);
    expect(ids(filterSections(all, 'dotfiles'))).toEqual(['boxes']);
  });
  it('needs every word to match, and an empty search lists everything', () => {
    expect(ids(filterSections(all, 'theme dark'))).toEqual(['appearance']);
    // What moved to Lab is found in Lab, not Appearance.
    expect(ids(filterSections(all, 'starfield'))).toEqual(['lab']);
    expect(ids(filterSections(all, 'terminal font'))).toEqual(['lab']);
    expect(ids(filterSections(all, 'match my computer'))).toEqual(['appearance']);
    expect(filterSections(all, 'theme zebra')).toEqual([]);
    expect(filterSections(all, '   ')).toHaveLength(all.length);
  });
});

describe('j/k', () => {
  it('moves one section down or up and stops at the ends', () => {
    expect(stepSection(all, 'account', 1)).toBe('appearance');
    expect(stepSection(all, 'notifications', 1)).toBe('boxes');
    expect(stepSection(all, 'boxes', -1)).toBe('notifications');
    expect(stepSection(all, 'account', -1)).toBe('account');
    expect(stepSection(all, 'privacy', 1)).toBe('lab');
    expect(stepSection(all, 'lab', 1)).toBe('lab');
  });
  it('starts from the first section when the current one is not listed', () => {
    expect(stepSection(all, 'projects', 1)).toBe('account');
  });
});

describe('what a URL opens', () => {
  it('opens a section by its hash', () => {
    expect(settingsTarget('/settings', '#connectors', all)).toEqual({ section: 'connectors', anchor: null });
    expect(settingsTarget('/settings', '#SSH-Keys', all)).toEqual({ section: 'ssh-keys', anchor: null });
  });
  it('keeps the old deep links: the section they moved to, scrolled to the anchor', () => {
    expect(settingsTarget('/settings', '#briefing', all)).toEqual({ section: 'notifications', anchor: 'briefing' });
    expect(settingsTarget('/settings', '#box-notices', all)).toEqual({ section: 'notifications', anchor: 'box-notices' });
    expect(settingsTarget('/settings', '#where-new-sessions-run', all)).toEqual({ section: 'boxes', anchor: 'where-new-sessions-run' });
    expect(settingsTarget('/settings', '#notifications', all)).toEqual({ section: 'notifications', anchor: null });
    expect(settingsTarget('/settings', '#telemetry', all)).toEqual({ section: 'privacy', anchor: 'telemetry' });
    expect(settingsTarget('/settings', '#file-sharing', all)).toEqual({ section: 'my-files', anchor: 'file-sharing' });
    // A section titled by its heading scrolls to the heading.
    expect(settingsTarget('/settings', '#dotfiles', all)).toEqual({ section: 'boxes', anchor: 'dotfiles' });
    expect(settingsTarget('/settings', '#cli-devices', all)).toEqual({ section: 'account', anchor: 'cli-devices' });
    expect(settingsTarget('/settings', '#cli-sign-ins', all)).toEqual({ section: 'account', anchor: 'cli-devices' });
    expect(settingsTarget('/settings', '#credentials', all)).toEqual({ section: 'linked-accounts', anchor: 'credentials' });
    expect(settingsTarget('/settings', '#mcp', all)).toEqual({ section: 'connectors', anchor: 'mcp' });
  });
  it('opens Connectors from /settings/mcp, the broker\'s and the boxes\' link', () => {
    expect(settingsTarget('/settings/mcp', '', all)).toEqual({ section: 'connectors', anchor: null });
    expect(settingsTarget('/settings/mcp/', '', all)).toEqual({ section: 'connectors', anchor: null });
  });
  it('opens nothing for a bare /settings, an unknown hash, or a section the person lacks', () => {
    expect(settingsTarget('/settings', '', all)).toEqual({ section: null, anchor: null });
    expect(settingsTarget('/settings', '#nope', all)).toEqual({ section: null, anchor: null });
    expect(settingsTarget('/settings', '#%E0%A4%A', all)).toEqual({ section: null, anchor: null });
  });
});

describe('keys', () => {
  const base = { key: '', altKey: false, metaKey: false, ctrlKey: false, shiftKey: false, defaultPrevented: false, isComposing: false, target: null as EventTarget | null };
  const press = (o: Partial<typeof base>) => shellKey({ ...base, ...o });

  it('j/k and Option+↓/↑ flip sections; Esc goes back; / searches', () => {
    expect(press({ key: 'j' })).toEqual({ kind: 'step', delta: 1 });
    expect(press({ key: 'k' })).toEqual({ kind: 'step', delta: -1 });
    expect(press({ key: 'ArrowDown', altKey: true })).toEqual({ kind: 'step', delta: 1 });
    expect(press({ key: 'ArrowUp', altKey: true })).toEqual({ kind: 'step', delta: -1 });
    expect(press({ key: 'Escape' })).toEqual({ kind: 'back' });
    expect(press({ key: '/' })).toEqual({ kind: 'search' });
  });
  it('leaves plain arrows, modified keys and handled events alone', () => {
    expect(press({ key: 'ArrowDown' })).toBeNull();
    expect(press({ key: 'j', metaKey: true })).toBeNull();
    expect(press({ key: 'J', shiftKey: true })).toBeNull();
    expect(press({ key: 'Escape', defaultPrevented: true })).toBeNull();
    expect(press({ key: 'j', isComposing: true })).toBeNull();
  });
  it('still flips sections from a switch or checkbox, but not from a text field (in a real DOM)', () => {
    const doc = document;
    doc.body.innerHTML = '<input id="t"><input id="c" type="checkbox"><textarea id="a"></textarea><button id="b"></button>';
    expect(press({ key: 'j', target: doc.getElementById('t') })).toBeNull();
    expect(press({ key: 'j', target: doc.getElementById('a') })).toBeNull();
    expect(press({ key: 'j', target: doc.getElementById('c') })).toEqual({ kind: 'step', delta: 1 });
    expect(press({ key: 'Escape', target: doc.getElementById('b') })).toEqual({ kind: 'back' });
  });
  it('leaves keys typed into a field to the field', () => {
    const field = { closest: (sel: string) => (sel.includes('input') ? {} : null), isContentEditable: false } as unknown as EventTarget;
    expect(press({ key: 'j', target: field })).toBeNull();
    expect(press({ key: 'Escape', target: field })).toBeNull();
    const button = { closest: () => null, isContentEditable: false } as unknown as EventTarget;
    expect(press({ key: 'j', target: button })).toEqual({ kind: 'step', delta: 1 });
  });
});

describe('sectionHref', () => {
  it('keeps only Lab\'s ?from=labs', () => {
    expect(sectionHref('?from=labs&server=x', 'privacy')).toBe('/settings?from=labs#privacy');
    expect(sectionHref('?server=x', 'connectors')).toBe('/settings#connectors');
    expect(sectionHref('', null)).toBe('/settings');
  });
});

describe('Idle compaction in search', () => {
  it('finds Chat by its words only while the switch is there, so idle still finds box notices first', () => {
    expect(filterSections(availableSections(), 'idle')[0].id).toBe('notifications');
    expect(filterSections(availableSections(), 'idle compaction')).toEqual([]);
    expect(filterSections(availableSections({ idleCompaction: true }), 'idle compaction').map(s => s.id)).toEqual(['chat']);
  });
});

describe('Start in Lab in search', () => {
  it('finds Lab by its words only while the switch is there', () => {
    expect(filterSections(availableSections(), 'start in lab').map(s => s.id)).toEqual([]);
    expect(filterSections(availableSections({ startInLab: true }), 'start in lab').map(s => s.id)).toEqual(['lab']);
    expect(filterSections(availableSections({ startInLab: true }), 'default landing').map(s => s.id)).toEqual(['lab']);
  });
});


it('indexes demo voice search terms only for accounts with access', () => {
  expect(filterSections(availableSections(), 'demo voice')).toEqual([]);
  expect(filterSections(availableSections({ demoVoice: true }), 'demo voice').map(section => section.id)).toEqual(['chat']);
});
