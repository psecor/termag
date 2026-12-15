import { describe, expect, it, vi } from 'vitest';

vi.mock('./handoffCommand', () => ({
  isHandoffCommand: (text: string) => /^handoff(\s+(clear|compact|restart))?$/i.test(text.trim()),
}));

import { helpTopic, parseSlashCommand, slashCommandDetail, slashCommandNames, slashHelp } from './slashCommand';

const send = (text: string, literal = false) => ({ kind: 'send', text, literal });

describe('parseSlashCommand', () => {
  it('claims a command word only in the forms it takes', () => {
    expect(parseSlashCommand('projects')).toEqual({ kind: 'projects' });
    expect(parseSlashCommand('projects ls')).toEqual(send('projects ls'));
    expect(parseSlashCommand('ls')).toEqual({ kind: 'sessions' });
    expect(parseSlashCommand('sessions')).toEqual({ kind: 'sessions' });
    expect(parseSlashCommand('ls -la')).toEqual(send('ls -la'));
    expect(parseSlashCommand('switch web/fix-login')).toEqual({ kind: 'switch', target: 'web/fix-login' });
    expect(parseSlashCommand('switch to main and pull')).toEqual(send('switch to main and pull'));
    expect(parseSlashCommand('attach alice-web-agent')).toEqual({ kind: 'attach', session: 'alice-web-agent' });
    expect(parseSlashCommand('attach the logs to the PR')).toEqual(send('attach the logs to the PR'));
    expect(parseSlashCommand('create web2')).toEqual({ kind: 'create', name: 'web2' });
    expect(parseSlashCommand('create a test for the parser')).toEqual(send('create a test for the parser'));
  });

  it('answers a command word without its argument with that command\'s help', () => {
    expect(parseSlashCommand('switch')).toEqual({ kind: 'help', topic: 'switch' });
    expect(parseSlashCommand('attach')).toEqual({ kind: 'help', topic: 'attach' });
    expect(parseSlashCommand('create')).toEqual({ kind: 'help', topic: 'create' });
    expect(parseSlashCommand('local detach')).toEqual({ kind: 'help', topic: 'local' });
  });

  it('needs a whole word: ctrl and local are not prefixes', () => {
    expect(parseSlashCommand('ctrl')).toEqual({ kind: 'ctrl', text: '' });
    expect(parseSlashCommand('ctrl  git status')).toEqual({ kind: 'ctrl', text: 'git status' });
    expect(parseSlashCommand('ctrlz')).toEqual(send('ctrlz'));
    expect(parseSlashCommand('localize the strings')).toEqual(send('localize the strings'));
    expect(parseSlashCommand('local tests fail, fix them')).toEqual(send('local tests fail, fix them'));
  });

  it('parses the local forms', () => {
    expect(parseSlashCommand('local')).toEqual({ kind: 'local', local: { action: 'list' } });
    expect(parseSlashCommand('local ls')).toEqual({ kind: 'local', local: { action: 'list' } });
    expect(parseSlashCommand('local list')).toEqual({ kind: 'local', local: { action: 'list' } });
    expect(parseSlashCommand('local laptop')).toEqual({ kind: 'local', local: { action: 'register', name: 'laptop' } });
    expect(parseSlashCommand('local detach laptop')).toEqual({ kind: 'local', local: { action: 'detach', name: 'laptop' } });
  });

  it('parses help and its topics, and leaves other text after help to the agent', () => {
    expect(parseSlashCommand('help')).toEqual({ kind: 'help', topic: null });
    expect(parseSlashCommand('help switch')).toEqual({ kind: 'help', topic: 'switch' });
    expect(parseSlashCommand('help sessions')).toEqual({ kind: 'help', topic: 'ls' });
    expect(parseSlashCommand('help routing')).toEqual({ kind: 'help', topic: 'routing' });
    expect(parseSlashCommand('help me')).toEqual(send('help me'));
    expect(parseSlashCommand('help me fix the login test')).toEqual(send('help me fix the login test'));
  });

  it('leaves the handoff forms to isHandoffCommand', () => {
    expect(parseSlashCommand('handoff compact')).toEqual({ kind: 'handoff' });
    expect(parseSlashCommand('handoff please write the docs')).toEqual(send('handoff please write the docs'));
  });

  it('types the rest as written after -- (or the em dash iOS makes of it)', () => {
    expect(parseSlashCommand('-- help')).toEqual(send('help', true));
    expect(parseSlashCommand('-- !ls')).toEqual(send('!ls', true));
    expect(parseSlashCommand('— projects')).toEqual(send('projects', true));
    expect(parseSlashCommand('--')).toEqual(send('', true));
    expect(parseSlashCommand('--help')).toEqual(send('--help'));
  });

  it('matches command words in any casing and keeps the casing of their arguments', () => {
    expect(parseSlashCommand('Projects')).toEqual({ kind: 'projects' });
    expect(parseSlashCommand('Switch Web/Fix')).toEqual({ kind: 'switch', target: 'Web/Fix' });
    expect(parseSlashCommand('Ctrl Git status')).toEqual({ kind: 'ctrl', text: 'Git status' });
    expect(parseSlashCommand('Local LS')).toEqual({ kind: 'local', local: { action: 'list' } });
    expect(parseSlashCommand('local Detach Laptop')).toEqual({ kind: 'local', local: { action: 'detach', name: 'Laptop' } });
    expect(parseSlashCommand('Local Laptop')).toEqual({ kind: 'local', local: { action: 'register', name: 'Laptop' } });
    expect(parseSlashCommand('Handoff')).toEqual({ kind: 'handoff' });
    expect(parseSlashCommand('Help Ctrl')).toEqual({ kind: 'help', topic: 'ctrl' });
    expect(parseSlashCommand('Run the tests')).toEqual(send('Run the tests'));
  });

  it('sends everything else, including empty text and !keys', () => {
    expect(parseSlashCommand('')).toEqual(send(''));
    expect(parseSlashCommand('  !2 ')).toEqual(send('!2'));
    expect(parseSlashCommand('run the tests')).toEqual(send('run the tests'));
  });
});

describe('parseSlashCommand: the project words (tech spec §4.3, §18.1)', () => {
  it('claims link, unlink and project only in their exact forms', () => {
    expect(parseSlashCommand('link payments')).toEqual({ kind: 'link', target: 'payments' });
    expect(parseSlashCommand('link ana/payments')).toEqual({ kind: 'link', target: 'ana/payments' });
    expect(parseSlashCommand('unlink')).toEqual({ kind: 'unlink' });
    expect(parseSlashCommand('project')).toEqual({ kind: 'project' });
    expect(parseSlashCommand('project link payments')).toEqual({ kind: 'link', target: 'payments' });
    expect(parseSlashCommand('project unlink')).toEqual({ kind: 'unlink' });
  });

  it('types every other form into the agent, /t space included (it never shipped)', () => {
    for (const text of [
      'link', 'link the PR to the issue', 'unlink the old remote', 'unlink payments',
      'project it out a bit', 'project link', 'project link a b', 'project unlink now', 'project status', 'linked payments',
      'space', 'space link payments', 'space unlink', 'spaces',
    ]) {
      expect(parseSlashCommand(text)).toEqual(send(text));
    }
  });

  it('matches the words in any casing, and keeps the name as typed (it resolves case-insensitively)', () => {
    expect(parseSlashCommand('Link Payments')).toEqual({ kind: 'link', target: 'Payments' });
    expect(parseSlashCommand('Project Unlink')).toEqual({ kind: 'unlink' });
    expect(parseSlashCommand('PROJECT')).toEqual({ kind: 'project' });
  });

  it('still types them literally after --', () => {
    expect(parseSlashCommand('-- link payments')).toEqual(send('link payments', true));
    expect(parseSlashCommand('-- project')).toEqual(send('project', true));
  });

  it('leaves every existing word as it was, /t projects (plural) included', () => {
    const before: Array<[string, unknown]> = [
      ['help', { kind: 'help', topic: null }], ['projects', { kind: 'projects' }], ['ls', { kind: 'sessions' }],
      ['sessions', { kind: 'sessions' }], ['switch web', { kind: 'switch', target: 'web' }], ['attach a-b-agent', { kind: 'attach', session: 'a-b-agent' }],
      ['create web2', { kind: 'create', name: 'web2' }], ['ctrl ls', { kind: 'ctrl', text: 'ls' }], ['handoff', { kind: 'handoff' }],
      ['local', { kind: 'local', local: { action: 'list' } }], ['local laptop', { kind: 'local', local: { action: 'register', name: 'laptop' } }],
      ['-- help', send('help', true)], ['!2', send('!2')], ['', send('')], ['fix the link in the README', send('fix the link in the README')],
    ];
    for (const [text, parsed] of before) expect(parseSlashCommand(text)).toEqual(parsed);
  });

  it('gives a help topic for each, apart from projects, and their detail carries no project name', () => {
    expect(parseSlashCommand('help link')).toEqual({ kind: 'help', topic: 'link' });
    expect(parseSlashCommand('help project')).toEqual({ kind: 'help', topic: 'project' });
    expect(parseSlashCommand('help projects')).toEqual({ kind: 'help', topic: 'projects' });
    expect(slashCommandDetail(parseSlashCommand('link acme-merger'))).toEqual({ command: 'link' });
  });
});

describe('slashCommandNames', () => {
  it('is /t and /termag, renamed for a dev app by SLACK_COMMAND and SLACK_COMMAND_ALIAS', () => {
    expect(slashCommandNames({})).toEqual(['/t', '/termag']);
    expect(slashCommandNames({ SLACK_COMMAND: '/tdev', SLACK_COMMAND_ALIAS: ' /termagdev ' })).toEqual(['/tdev', '/termagdev']);
    expect(slashCommandNames({ SLACK_COMMAND: '/x', SLACK_COMMAND_ALIAS: '/x' })).toEqual(['/x']);
  });
});

describe('slashHelp', () => {
  it('lists the project words only where space channels are on, project and projects on separate lines, and names /termag', () => {
    expect(slashHelp(null, { unscoped: false })).not.toContain('/t link');
    const on = slashHelp(null, { unscoped: false, spaceChannels: true });
    for (const word of ['link <project>', 'unlink', 'project`', 'projects`']) expect(on).toContain(`\`/t ${word}`);
    expect(on.split('\n').filter(l => /`\/t projects?`/.test(l))).toHaveLength(2);
    // Slack says project: no line of the help names a space, nor a role.
    for (const line of on.split('\n').filter(l => /\/t (link|unlink|project)\b/.test(l))) expect(line.replace(/`owner\/project`/g, '')).not.toMatch(/\bspace\b|owner|editor/i);
    expect(on).toContain('`/termag` is the same command');
    expect(slashHelp('link', { unscoped: false })).toContain('`termag space link` is something else');
    expect(slashHelp('link', { unscoped: false })).toContain('a project whose name has a space in it is reached through that list, or by its files\' space name');
  });

  it('lists every command, the operators\' only for them', () => {
    const scoped = slashHelp(null, { unscoped: false });
    for (const word of ['ctrl', 'handoff', 'projects', 'switch', 'attach', 'ls', 'create', 'help']) {
      expect(scoped).toContain(`\`/t ${word}`);
    }
    expect(scoped).not.toContain('/t local');
    expect(slashHelp(null, { unscoped: true })).toContain('`/t local');
  });

  it('explains one command', () => {
    expect(slashHelp('switch', { unscoped: false })).toMatch(/^\*`\/t switch <project>\[\/<workstream>\]`\*/);
    expect(slashHelp('type', { unscoped: false })).toContain('`/t -- <text>`');
  });

  it('names a topic by command word or alias, in any casing', () => {
    expect(helpTopic('CTRL')).toBe('ctrl');
    expect(helpTopic('--')).toBe('type');
    expect(helpTopic('sessions')).toBe('ls');
    expect(helpTopic('constructor')).toBeNull();
    expect(helpTopic(undefined)).toBeNull();
  });
});

describe('slashCommandDetail', () => {
  const detail = (text: string) => slashCommandDetail(parseSlashCommand(text));

  it('names the form that ran', () => {
    expect(detail('projects')).toEqual({ command: 'projects' });
    expect(detail('help switch')).toEqual({ command: 'help', topic: 'switch' });
    expect(detail('local ls')).toEqual({ command: 'local', action: 'list' });
    expect(detail('')).toEqual({ command: 'send', literal: false, showPane: true, keys: false });
    expect(detail('!2')).toEqual({ command: 'send', literal: false, showPane: false, keys: true });
    expect(detail('-- !ls')).toEqual({ command: 'send', literal: true, showPane: false, keys: false });
  });

  it('never carries a name or the text typed', () => {
    for (const text of ['switch secret-project/ws', 'create acme-merger', 'attach alice-x-agent', 'please rotate the key sk-123', 'ctrl cat ~/.env', 'local detach mine']) {
      const values = Object.values(detail(text)).filter(v => typeof v === 'string') as string[];
      expect(values.join(' ')).not.toMatch(/secret|acme|alice|rotate|env|mine/);
    }
  });
});
