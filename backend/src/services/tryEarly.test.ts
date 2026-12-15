import { describe, it, expect } from 'vitest';
import { FLAG_REGISTRY, OPT_IN_FLAGS } from '../flags';
import { applyToggle, rowState, tryEarlyRows, unmetSwitch, withRequiredBy, withRequires, type Served } from './tryEarly';

// No flag requires another today, so these tests make one: automations needs chat notifications.
(FLAG_REGISTRY['simple-ui-automations-enabled'].optIn as { requires?: readonly string[] }).requires = ['chat-turn-notifications-enabled'];

const on = (reason = 'RULE_MATCH'): Served => ({ value: true, reason });
const off = (reason = 'FALLTHROUGH'): Served => ({ value: false, reason });

describe('rowState', () => {
  it('is off when nobody gives it to them, and on once their opt-in does', () => {
    expect(rowState(off(), off(), false, false)).toBe('off');
    expect(rowState(off(), on(), true, false)).toBe('on');
  });

  it('is the team\'s when a team rule or target gives it to them, and opted out once they switch it off', () => {
    expect(rowState(on('RULE_MATCH'), on('RULE_MATCH'), false, false)).toBe('team');
    expect(rowState(on('TARGET_MATCH'), on('TARGET_MATCH'), false, false)).toBe('team');
    expect(rowState(on(), off('RULE_MATCH'), false, true)).toBe('opted-out');
  });

  it('is paused for someone who chose it when the team turns the flag off, and gone for everyone else', () => {
    expect(rowState(off('OFF'), off('OFF'), true, false)).toBe('paused');
    expect(rowState(off('OFF'), off('OFF'), false, false)).toBeNull();
    expect(rowState(off('OFF'), off('OFF'), false, true)).toBeNull();
  });

  it('is gone once the default rule gives it to everyone, except for someone who switched it off', () => {
    expect(rowState(on('FALLTHROUGH'), on('FALLTHROUGH'), false, false)).toBeNull();
    expect(rowState(on('FALLTHROUGH'), on('FALLTHROUGH'), true, false)).toBeNull();
    expect(rowState(on('FALLTHROUGH'), off('RULE_MATCH'), false, true)).toBe('opted-out');
  });

  it('is gone when the flag source could not answer', () => {
    expect(rowState(undefined, undefined, true, false)).toBeNull();
    expect(rowState({ value: false, reason: 'ERROR' }, off(), false, false)).toBeNull();
    expect(rowState(off(), { value: false, reason: 'ERROR' }, false, false)).toBeNull();
  });

  it('stays off for someone whose opt-in the flag has no rule for yet', () => {
    expect(rowState(off(), off(), true, false)).toBe('off');
  });
});

describe('requires', () => {
  it('follows a flag to what it requires, and back', () => {
    expect(withRequires('simple-ui-automations-enabled')).toEqual(['simple-ui-automations-enabled', 'chat-turn-notifications-enabled']);
    expect(withRequires('chat-turn-notifications-enabled')).toEqual(['chat-turn-notifications-enabled']);
    expect(withRequiredBy('chat-turn-notifications-enabled')).toEqual(['chat-turn-notifications-enabled', 'simple-ui-automations-enabled']);
    expect(withRequiredBy('simple-ui-automations-enabled')).toEqual(['simple-ui-automations-enabled']);
  });
});

describe('tryEarlyRows', () => {
  it('gives a row per opt-in flag this person has one for, in registry order, with its copy', () => {
    const team = new Map(OPT_IN_FLAGS.map(k => [k, off()]));
    team.set('light-mode-enabled', off('OFF'));
    team.set('terminal-tabs-enabled', on('FALLTHROUGH'));
    const mine = new Map(team);
    mine.set('chat-turn-notifications-enabled', on());
    const rows = tryEarlyRows({ earlyAccess: ['chat-turn-notifications-enabled'], earlyAccessOff: [] }, team, mine);
    expect(rows.map(r => r.flag)).toEqual(OPT_IN_FLAGS.filter(k => k !== 'light-mode-enabled' && k !== 'terminal-tabs-enabled'));
    expect(rows.find(r => r.flag === 'chat-turn-notifications-enabled')).toEqual({
      flag: 'chat-turn-notifications-enabled', title: 'Notify me when a chat is ready', line: expect.any(String), entry: 'chat-turn-notifications',
      requires: [], requiredBy: ['simple-ui-automations-enabled'], state: 'on',
    });
    expect(rows.find(r => r.flag === 'simple-ui-automations-enabled')).toMatchObject({ requires: ['chat-turn-notifications-enabled'], requiredBy: [], state: 'off' });
  });

  it('has no rows without a flag source', () => {
    expect(tryEarlyRows({ earlyAccess: ['chat-turn-notifications-enabled'], earlyAccessOff: [] }, new Map(), new Map())).toEqual([]);
  });
});

describe('unmetSwitch', () => {
  const servedAs = (values: Record<string, Served>) => new Map(Object.entries(values));

  it('is null when the switch moves the flag and what it needs, or what needs it', () => {
    expect(unmetSwitch('simple-ui-automations-enabled', true, servedAs({ 'simple-ui-automations-enabled': on(), 'chat-turn-notifications-enabled': on('FALLTHROUGH') }))).toBeNull();
    expect(unmetSwitch('chat-turn-notifications-enabled', false, servedAs({ 'chat-turn-notifications-enabled': off('RULE_MATCH'), 'simple-ui-automations-enabled': off('OFF') }))).toBeNull();
  });

  it('names the flag a switch on would leave off: paused, a team rule ahead of the opt-in, or no rule yet', () => {
    expect(unmetSwitch('simple-ui-automations-enabled', true, servedAs({ 'simple-ui-automations-enabled': on(), 'chat-turn-notifications-enabled': off('OFF') }))).toBe('chat-turn-notifications-enabled');
    expect(unmetSwitch('terminal-tabs-enabled', true, servedAs({ 'terminal-tabs-enabled': off('RULE_MATCH') }))).toBe('terminal-tabs-enabled');
    expect(unmetSwitch('terminal-tabs-enabled', true, servedAs({ 'terminal-tabs-enabled': off('FALLTHROUGH') }))).toBe('terminal-tabs-enabled');
  });

  it('names the flag a switch off would leave on: a target serving true ahead of the opt-out, or no rule yet', () => {
    expect(unmetSwitch('light-mode-enabled', false, servedAs({ 'light-mode-enabled': on('TARGET_MATCH') }))).toBe('light-mode-enabled');
    expect(unmetSwitch('chat-turn-notifications-enabled', false, servedAs({ 'chat-turn-notifications-enabled': off('RULE_MATCH'), 'simple-ui-automations-enabled': on() }))).toBe('simple-ui-automations-enabled');
  });

  it('never trusts a flag the flag source did not answer for', () => {
    expect(unmetSwitch('terminal-tabs-enabled', true, new Map())).toBe('terminal-tabs-enabled');
    expect(unmetSwitch('terminal-tabs-enabled', false, servedAs({ 'terminal-tabs-enabled': { value: false, reason: 'ERROR' } }))).toBe('terminal-tabs-enabled');
  });
});

describe('applyToggle', () => {
  const none = { earlyAccess: [], earlyAccessOff: [] };
  const teamGives = (...keys: string[]) => (k: string) => keys.includes(k);

  it('switches on what the team does not give them, with what it requires', () => {
    expect(applyToggle('simple-ui-automations-enabled', true, none, teamGives())).toEqual({ earlyAccess: ['chat-turn-notifications-enabled', 'simple-ui-automations-enabled'], earlyAccessOff: [] });
    expect(applyToggle('simple-ui-automations-enabled', true, none, teamGives('chat-turn-notifications-enabled'))).toEqual({ earlyAccess: ['simple-ui-automations-enabled'], earlyAccessOff: [] });
  });

  it('switching on takes a flag and its requirements out of their switched-off list', () => {
    expect(applyToggle('simple-ui-automations-enabled', true, { earlyAccess: [], earlyAccessOff: ['chat-turn-notifications-enabled', 'light-mode-enabled'] }, teamGives('chat-turn-notifications-enabled')))
      .toEqual({ earlyAccess: ['simple-ui-automations-enabled'], earlyAccessOff: ['light-mode-enabled'] });
  });

  it('switches off what needs it too: an opt-in is dropped, and what the team gives is switched off', () => {
    expect(applyToggle('chat-turn-notifications-enabled', false, { earlyAccess: ['simple-ui-automations-enabled', 'chat-turn-notifications-enabled'], earlyAccessOff: [] }, teamGives()))
      .toEqual(none);
    expect(applyToggle('chat-turn-notifications-enabled', false, none, teamGives('chat-turn-notifications-enabled', 'simple-ui-automations-enabled')))
      .toEqual({ earlyAccess: [], earlyAccessOff: ['chat-turn-notifications-enabled', 'simple-ui-automations-enabled'] });
    expect(applyToggle('simple-ui-automations-enabled', false, { earlyAccess: ['simple-ui-automations-enabled', 'chat-turn-notifications-enabled'], earlyAccessOff: [] }, teamGives()))
      .toEqual({ earlyAccess: ['chat-turn-notifications-enabled'], earlyAccessOff: [] });
  });

  it('never keeps a flag that is not an opt-in, and keeps the registry\'s order', () => {
    expect(applyToggle('terminal-tabs-enabled', true, { earlyAccess: ['box-sharing-enabled', 'chat-turn-notifications-enabled'], earlyAccessOff: ['whats-new-enabled'] }, teamGives()))
      .toEqual({ earlyAccess: ['chat-turn-notifications-enabled', 'terminal-tabs-enabled'], earlyAccessOff: [] });
  });

  it('changes nothing when switching on what the team already gives, or off what they never had', () => {
    expect(applyToggle('light-mode-enabled', true, none, teamGives('light-mode-enabled'))).toEqual(none);
    expect(applyToggle('light-mode-enabled', false, none, teamGives())).toEqual(none);
  });
});
