/**
 * `/t` parsing and help (deploy/setup.md §7, "Slack commands"). The parse is
 * pure; events.ts runs what it returns.
 *
 * A command word claims the text only in the forms it takes. Anything else is
 * an instruction like any other and is typed into the agent: `/t projects`
 * lists projects, `/t projects ls` types `projects ls`. A command word without
 * the argument it needs (`/t switch`) shows that command's help rather than
 * typing the word. `/t -- <text>` types the rest exactly as written.
 *
 * Command words match in any casing, since phones capitalise the first word
 * (`/t Projects`); their arguments (names) keep theirs.
 */
import { isHandoffCommand } from './handoffCommand';

export type LocalAction =
  | { action: 'list' }
  | { action: 'detach'; name: string }
  | { action: 'register'; name: string };

export type SlashCommand =
  /** `topic` null is the overview. */
  | { kind: 'help'; topic: HelpTopic | null }
  | { kind: 'local'; local: LocalAction }
  | { kind: 'create'; name: string }
  | { kind: 'projects' }
  /** `target` is `<project>[/<workstream>]`, split by the handler. */
  | { kind: 'switch'; target: string }
  | { kind: 'sessions' }
  | { kind: 'attach'; session: string }
  | { kind: 'handoff' }
  | { kind: 'ctrl'; text: string }
  /**
   * Projects in Slack (slack/linking.ts): link this channel to a project (`target`: your
   * project's name, `owner/project`, or a space's name), unlink it, or say what it is linked to.
   */
  | { kind: 'link'; target: string }
  | { kind: 'unlink' }
  | { kind: 'project' }
  /**
   * Type `text` into the target. `literal` (`/t -- …`) types it as written:
   * a leading `!` is kept and a first word naming a local session is text.
   */
  | { kind: 'send'; text: string; literal: boolean };

/**
 * The slash commands termag answers: `/t` and its alias `/termag`, renamed for
 * a dev app installed beside the production one by SLACK_COMMAND and
 * SLACK_COMMAND_ALIAS. Both go to the same handler.
 */
export function slashCommandNames(env: { SLACK_COMMAND?: string; SLACK_COMMAND_ALIAS?: string }): string[] {
  const names = [env.SLACK_COMMAND?.trim() || '/t', env.SLACK_COMMAND_ALIAS?.trim() || '/termag'];
  return [...new Set(names)];
}

// iOS Smart Punctuation (on by default) turns a typed `--` into an em dash.
const LITERAL_MARKERS = ['--', '—'];

export function parseSlashCommand(raw: string): SlashCommand {
  const text = raw.trim();
  const words = text.split(/\s+/).filter(Boolean);
  const first = words[0]?.toLowerCase();
  const sub = words[1]?.toLowerCase();
  const rest = first ? text.slice(first.length).trim() : '';
  const send: SlashCommand = { kind: 'send', text, literal: false };

  if (first && LITERAL_MARKERS.includes(first)) return { kind: 'send', text: rest, literal: true };

  switch (first) {
    case 'help':
      if (words.length === 1) return { kind: 'help', topic: null };
      if (words.length === 2 && helpTopic(sub)) return { kind: 'help', topic: helpTopic(sub) };
      return send;
    case 'local':
      if (words.length === 1 || (words.length === 2 && (sub === 'ls' || sub === 'list'))) {
        return { kind: 'local', local: { action: 'list' } };
      }
      if (sub === 'detach') {
        if (words.length === 3) return { kind: 'local', local: { action: 'detach', name: words[2] } };
        if (words.length === 2) return { kind: 'help', topic: 'local' };
        return send;
      }
      return words.length === 2 ? { kind: 'local', local: { action: 'register', name: words[1] } } : send;
    case 'create':
      return oneArgument(words, 'create', name => ({ kind: 'create', name })) ?? send;
    case 'switch':
      return oneArgument(words, 'switch', target => ({ kind: 'switch', target })) ?? send;
    case 'attach':
      return oneArgument(words, 'attach', session => ({ kind: 'attach', session })) ?? send;
    case 'projects':
      return words.length === 1 ? { kind: 'projects' } : send;
    case 'ls':
    case 'sessions':
      return words.length === 1 ? { kind: 'sessions' } : send;
    case 'ctrl':
      return { kind: 'ctrl', text: rest };
    case 'handoff':
      return isHandoffCommand(text) ? { kind: 'handoff' } : send;
    // Projects in Slack. Each claims
    // only its exact forms; `/t link the PR` or `/t project it out` is typed
    // into the agent, and `/t projects` (plural) is the list above. Names
    // resolve case-insensitively (target.ts), so they're kept as typed.
    case 'link':
      return words.length === 2 ? { kind: 'link', target: words[1] } : send;
    case 'unlink':
      return words.length === 1 ? { kind: 'unlink' } : send;
    case 'project':
      if (words.length === 1) return { kind: 'project' };
      if (words.length === 3 && sub === 'link') return { kind: 'link', target: words[2] };
      if (words.length === 2 && sub === 'unlink') return { kind: 'unlink' };
      return send;
    default:
      return send;
  }
}

/**
 * The slack.command product event's detail: which
 * form of `/t` ran, never a name or the text typed. `/t` alone is `send` with
 * `showPane`; `/t !<keys>` is `send` with `keys`. Pure.
 */
export function slashCommandDetail(cmd: SlashCommand): Record<string, string | boolean | undefined> {
  switch (cmd.kind) {
    case 'help': return { command: 'help', topic: cmd.topic ?? undefined };
    case 'local': return { command: 'local', action: cmd.local.action };
    case 'send': return { command: 'send', literal: cmd.literal, showPane: cmd.text === '', keys: !cmd.literal && cmd.text.startsWith('!') };
    case 'ctrl': return { command: 'ctrl', showPane: cmd.text === '' };
    default: return { command: cmd.kind };
  }
}

/** `<word> <one argument>`; the word alone is its help; more words are not this command (undefined). */
function oneArgument(words: string[], topic: HelpTopic, command: (arg: string) => SlashCommand): SlashCommand | undefined {
  if (words.length === 1) return { kind: 'help', topic };
  if (words.length === 2) return command(words[1]);
  return undefined;
}

// ── Help ──────────────────────────────────────────────────────

interface HelpEntry {
  /** One line in the overview. */
  line: string;
  /** `/t help <topic>`. */
  details: string;
  /** Listed only for the ids in ALLOWED_SLACK_USERS (access.ts). */
  operatorsOnly?: true;
  /** Listed only where space-channels-enabled is on for the person (the project words). */
  spaceChannelsOnly?: true;
}

const HELP = {
  type: {
    line: '`/t <text>` types into the agent and presses Enter; `/t` alone shows its pane',
    details: [
      '*Typing into the agent*',
      '• `/t` shows the agent\'s pane.',
      '• `/t <text>` types the text into the agent, presses Enter, then posts the pane and updates it until the output settles.',
      '• `/t !<keys>` types without pressing Enter, for menus: `/t !2` picks option 2.',
      '• `/t -- <text>` types the text exactly as written and presses Enter, for text that starts with a command word (`/t -- help`) or with `!` (`/t -- !ls` runs `ls` in Claude Code\'s bash mode). It goes wherever `/t <text>` goes.',
      '',
      'A command word counts only in the form `/t help` lists. Anything else is typed into the agent: `/t projects` lists projects, `/t projects ls` types `projects ls`.',
      'React to a posted pane to answer it: :one:–:five: press that number, :white_check_mark: types `y`, :x: types `n`, :leftwards_arrow_with_hook: presses Enter and :arrows_counterclockwise: refreshes. Only the person who ran the `/t` can.',
    ].join('\n'),
  },
  ctrl: {
    line: '`/t ctrl [<text>]` does the same in the ctrl pane',
    details: [
      '*`/t ctrl [<text>]`*',
      'The ctrl pane is the shell beside the agent. `/t ctrl` shows it; `/t ctrl <text>` types the text and presses Enter; `/t ctrl !<keys>` types without Enter.',
      'Everything after `ctrl` is typed as it is: `/t ctrl help` runs the shell\'s `help`.',
    ].join('\n'),
  },
  handoff: {
    line: '`/t handoff [clear|compact|restart] [agent]` has the agent write a handoff, then start fresh on it',
    details: [
      '*`/t handoff [clear|compact|restart] [agent]`*',
      'When its turn ends the agent writes a handoff. Then its context is cleared (the default) or compacted, or its pane restarts. Naming an agent restarts the pane on it: `/t handoff restart cursor`.',
      'Only the project\'s owner can hand it off. Any other text after `handoff` is typed into the agent.',
    ].join('\n'),
  },
  projects: {
    line: '`/t projects` lists your projects and workstreams',
    details: [
      '*`/t projects`*',
      'Lists the projects you own or were shared, with their workstreams. ✅ marks what `/t` drives outside a project channel.',
      'Anything after `projects` is typed into the agent: `/t projects ls` types `projects ls`.',
    ].join('\n'),
  },
  switch: {
    line: '`/t switch <project>[/<workstream>]` picks what `/t` drives outside a project channel',
    details: [
      '*`/t switch <project>[/<workstream>]`*',
      'Sets the project and workstream `/t` drives in DMs and other channels, then posts its agent\'s pane. It is remembered across termag restarts. A project channel always drives its own project, whatever you switched to.',
      'Examples: `/t switch web`, `/t switch web/fix-login`. More than one word after `switch` is typed into the agent.',
    ].join('\n'),
  },
  attach: {
    line: '`/t attach <session>` shows a tmux session by name and switches to its project',
    details: [
      '*`/t attach <session>`*',
      'Posts the pane of a tmux session by its name (`<user>-<project>-agent`, `<user>-<project>-<workstream>-ctrl`, …) and switches `/t` to its project and workstream.',
    ].join('\n'),
  },
  ls: {
    line: '`/t ls` lists the tmux sessions on your boxes',
    details: [
      '*`/t ls`* (or `/t sessions`)',
      'Lists the tmux sessions on each of your boxes that is up, by box, and on your per-user agent if you run one. Projects shared with you are on their owner\'s box: use `/t projects` for those.',
      'Anything after `ls` is typed into the agent: `/t ls -la` types `ls -la`.',
    ].join('\n'),
  },
  create: {
    line: '`/t create <name>` creates a project on the termag server (admins only)',
    details: [
      '*`/t create <name>`*',
      'Creates a project on the termag server, with its tmux sessions and a `#proj-<user>-<name>` channel, and switches to it. Only admins can: projects on a box are created in the termag web UI.',
      'The name is letters, digits, `-` and `_`. More than one word after `create` is typed into the agent.',
    ].join('\n'),
  },
  local: {
    line: '`/t local [ls|<name>|detach <name>]` relays a session from your Mac',
    details: [
      '*`/t local`*',
      '• `/t local` or `/t local ls` lists the local sessions.',
      '• `/t local <name>` registers one; the Mac daemon fills it in.',
      '• `/t local detach <name>` removes one.',
      '• `/t <name> <text>` types into a local session, and while one is active `/t <text>` (and `/t -- <text>`) goes to it until you `/t switch` or `/t attach`.',
      'Only the Slack ids in `ALLOWED_SLACK_USERS` can use local sessions.',
    ].join('\n'),
    operatorsOnly: true,
  },
  link: {
    line: '`/t link <project>` links this channel to a project: yours by name, someone else\'s as `owner/project`',
    details: [
      '*`/t link <project>`* (or `/t project link <project>`)',
      'Links this channel to a termag project, after a preview only you see: how many people here can\'t use its files, and on its first channel which box its orchestrator runs on. Your own project is its name; another person\'s is `owner/project`; a team space is its name. A name termag can\'t find gets a list to pick from.',
      '`<project>` is one word: a project whose name has a space in it is reached through that list, or by its files\' space name (`/t link ana-big-ledger`).',
      'You need to be in the channel. A private channel needs termag in it first: `/invite @termag`. A channel links to one project. Not DMs, session channels (`#proj-…`) or channels shared with another organisation.',
      'Anything else after `link` is typed into the agent: `/t link the PR` types `link the PR`. The CLI\'s `termag space link` is something else (an alias of `termag space url`); linking from the CLI is `termag space slack link`.',
    ].join('\n'),
    spaceChannelsOnly: true,
  },
  unlink: {
    line: '`/t unlink` unlinks this channel from its project',
    details: [
      '*`/t unlink`* (or `/t project unlink`)',
      'Unlinks this channel from its project, after a preview of what stops answering. A channel termag created can be archived too.',
      'Whoever can link channels to the project can unlink them, from inside the channel. Any text after `unlink` is typed into the agent.',
    ].join('\n'),
    spaceChannelsOnly: true,
  },
  project: {
    line: '`/t project` says which project this channel is linked to',
    details: [
      '*`/t project`*',
      'Says which project this channel is linked to, who can use termag here, who linked it and when, who its orchestrator runs as, and whether it is paused. Anyone in the channel can run it.',
      '`/t project link <project>` and `/t project unlink` are the long forms of `/t link` and `/t unlink`. Any other text after `project` is typed into the agent. `/t projects` (plural) lists your projects.',
    ].join('\n'),
    spaceChannelsOnly: true,
  },
  routing: {
    line: '',
    details: [
      '*Which project `/t` drives*',
      '1. In a project channel (`#proj-<user>-<project>`, or `#proj-<user>-<project>-<workstream>` for a workstream), that project.',
      '2. Anywhere else, the one you picked with `/t switch` or `/t attach`.',
      '3. With neither, your first project with an agent: your own, else one shared with you.',
      'You can drive the projects you own and the ones shared with you.',
    ].join('\n'),
  },
  help: {
    line: '`/t help [<command>]` shows this, or one command in detail',
    details: [
      '*`/t help [<command>]`*',
      '`/t help` lists the commands; `/t help <command>` explains one. `/t help routing` explains which project `/t` drives.',
      'Any other text after `help` is typed into the agent: `/t help me fix the login test` goes to the agent.',
    ].join('\n'),
  },
} satisfies Record<string, HelpEntry>;

export type HelpTopic = keyof typeof HELP;

const TOPICS = new Map<string, HelpTopic>([
  ...(Object.keys(HELP) as HelpTopic[]).map(t => [t, t] as const),
  ['sessions', 'ls'], ['send', 'type'], ['--', 'type'], ['!', 'type'],
]);

/** The help topic a word names: a command, `routing`, `type`, or an alias. */
export function helpTopic(word: string | undefined): HelpTopic | null {
  return (word && TOPICS.get(word.toLowerCase())) || null;
}

/**
 * `/t help [topic]`. `unscoped` (ALLOWED_SLACK_USERS) also lists the operators'
 * commands; `spaceChannels` (space-channels-enabled) the space words.
 */
export function slashHelp(topic: HelpTopic | null, opts: { unscoped: boolean; spaceChannels?: boolean }): string {
  if (topic) return HELP[topic].details;
  const entries = (Object.values(HELP) as HelpEntry[])
    .filter(e => e.line && (opts.unscoped || !e.operatorsOnly) && (opts.spaceChannels || !e.spaceChannelsOnly));
  return [
    '*termag `/t`* types into a project\'s agent and posts its pane back. `/termag` is the same command.',
    ...entries.map(e => `• ${e.line}`),
    '',
    'A command word counts only in the form above: `/t projects ls` types `projects ls` into the agent. `/t -- <text>` types the text as written.',
    '`/t help <command>` explains one. `/t help type` covers typing and reactions, `/t help routing` which project `/t` drives.',
  ].join('\n');
}
