import { parseArgs, type ParseArgsConfig } from 'node:util';
import { CONNECT_COMMANDS } from './connect/specs.js';
import { usage } from './errors.js';
import { LIFECYCLE_ALIASES, LIFECYCLE_COMMANDS } from './lifecycle.js';
import { ASK_COMMANDS } from './ask.js';
import { SEND_COMMANDS } from './send.js';
import { SPACE_ALIASES, SPACE_COMMANDS } from './space.js';
import { COMMENT_ALIASES, COMMENT_COMMANDS } from './comment.js';
import { MEMORY_COMMANDS } from './spaceMemory.js';
import { SYNC_COMMANDS } from './spaceSync.js';
import { HANDOFF_COMMANDS } from './handoff.js';
import { FORWARD_COMMANDS } from './forward/command.js';
import { PREVIEW_COMMANDS } from './preview/command.js';
import { AUTOMATION_ALIASES, AUTOMATION_COMMANDS } from './automation.js';
import { BUG_COMMANDS } from './bug.js';
import { FEEDBACK_COMMANDS } from './feedback.js';
import { CHAT_READ_COMMAND } from './chatRead.js';
import { MODELS_COMMANDS } from './models.js';
import { ATTACH_COMMANDS } from './attach.js';
import { ENVIRONMENT_ALIASES, ENVIRONMENT_COMMANDS } from './environment.js';
import { EVENTS_COMMANDS } from './events/command.js';

type OptionSpec = NonNullable<ParseArgsConfig['options']>;

export interface CommandSpec {
  summary: string;
  usage: string;
  options?: OptionSpec;
  maxArgs: number;
  /** Notes printed under Usage in `--help`: what an option means, an example. */
  details?: string;
  /** Everything after the command's first argument is left unparsed, in `ParsedArgs.passthrough` (ssh options). */
  passthrough?: boolean;
}

export const GLOBAL_OPTIONS: OptionSpec = {
  json: { type: 'boolean' },
  yes: { type: 'boolean' },
  host: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
};

export const COMMANDS: Record<string, CommandSpec> = {
  'demo-voice eligibility': { summary: 'Check demo voice access', usage: 'termag demo-voice eligibility [--language <code>] [--json]', options: { language: { type: 'string' } }, maxArgs: 0 },
  'demo-voice narrate': {
    summary: 'Record a scene in your enrolled demo voice',
    usage: 'termag demo-voice narrate --text-file <utf8-script> --output <wav> [--direct] [--language <code>]',
    options: { language: { type: 'string' }, 'text-file': { type: 'string' }, output: { type: 'string' }, direct: { type: 'boolean' } },
    maxArgs: 0,
  },
  login: {
    summary: 'Sign this device in through the browser',
    usage: 'termag login [--device <name>]',
    options: { device: { type: 'string' } },
    maxArgs: 0,
  },
  logout: { summary: 'Sign this device out and revoke its token', usage: 'termag logout', maxArgs: 0 },
  whoami: { summary: 'Show the signed-in user and the orchestrator', usage: 'termag whoami', maxArgs: 0 },
  doctor: {
    summary: 'Check this machine\'s termag setup and offer to fix what is missing; --connect runs one command over the real path to a box',
    usage: 'termag doctor [--connect [<box>]] [--yes]',
    options: { connect: { type: 'boolean' } },
    maxArgs: 1,
  },
  'box list': { summary: 'List your boxes', usage: 'termag box list', maxArgs: 0 },
  'project list': { summary: 'List your projects as <box>/<project>', usage: 'termag project list', maxArgs: 0 },
  ...LIFECYCLE_COMMANDS,
  ...CONNECT_COMMANDS,
  ...FORWARD_COMMANDS,
  ...PREVIEW_COMMANDS,
  ...ASK_COMMANDS,
  'chat read': CHAT_READ_COMMAND,
  ...SEND_COMMANDS,
  // Run by the Go CLI only (cli-go/internal/cli/launch.go): declared here for its help and the generated spec.
  launch: {
    summary: 'Start a new session of your own from the one this runs in, with a title and a first prompt',
    usage: 'termag launch --title <title> (<prompt> | -)',
    options: { title: { type: 'string' } },
    maxArgs: 1,
    details: `Starts a real new session, as New session in the web app would: a new checkout of the project this
session is in, on the box Runs on: Auto picks (your own box when Auto would make a new one), on this
session's model where it has one (else the default), titled --title as if you had renamed it. The prompt
is its first message, sent as yours once the session is up.

It answers at once, before the box wakes or the clone finishes, and prints the new session's address,
ws:<workstream id>, which termag send takes. With --json it prints an object with the address,
workstreamId, projectId, projectName and workstream, and where and on what model it started.

The new session is yours, not this one's agent: it reports nothing back, is not listed under this
session, and goes on if this one ends. To hear from it, termag send it a message that asks for a reply.

It starts read-only, whatever this session's access, and on a Claude model when this session runs Codex
(which termag runs only with Full access). To give it Full access, open it in termag and trust it there.

Run it from a chat turn or an agent pane on your box. The prompt is one argument, or \`-\` to read it
from stdin. A prompt that starts with a dash goes after \`--\`.

Example:
  termag launch --title "Fix the flaky login test" "The e2e login test fails one run in five; find out why"`,
  },
  ...SPACE_COMMANDS,
  ...COMMENT_COMMANDS,
  ...MEMORY_COMMANDS,
  ...SYNC_COMMANDS,
  ...HANDOFF_COMMANDS,
  ...AUTOMATION_COMMANDS,
  ...BUG_COMMANDS,
  ...FEEDBACK_COMMANDS,
  ...MODELS_COMMANDS,
  ...ATTACH_COMMANDS,
  ...ENVIRONMENT_COMMANDS,
  ...EVENTS_COMMANDS,
  update: {
    summary: 'Pull the termag checkout this CLI was installed from and reinstall it',
    usage: 'termag update [--no-pull]',
    options: { 'no-pull': { type: 'boolean' } },
    maxArgs: 0,
  },
};

const ALIASES: Record<string, string> = {
  'box ls': 'box list',
  'project ls': 'project list',
  'preview ls': 'preview list',
  ...LIFECYCLE_ALIASES,
  ...SPACE_ALIASES,
  ...COMMENT_ALIASES,
  ...AUTOMATION_ALIASES,
  ...ENVIRONMENT_ALIASES,
};

const GROUPS = new Set(['demo-voice', 'box', 'chat', 'project', 'space', 'comment', 'automation', 'bug', 'environment', 'env', 'preview', 'pr']);

export interface ParsedArgs {
  command: string | null;
  args: string[];
  json: boolean;
  yes: boolean;
  host?: string;
  help: boolean;
  version: boolean;
  options: Record<string, string | boolean | undefined>;
  /**
   * Every value of an option its command takes more than once (`multiple:
   * true` in its spec, e.g. `ask --from`), in order; `options` holds the last.
   */
  lists: Record<string, string[]>;
  passthrough?: string[];
}

/**
 * Every command's options, for one parse of the whole line. Commands share
 * option names, so an option any command takes more than once is parsed as a
 * list for all of them; parseCommandLine refuses a repeat where the command
 * itself takes one value.
 */
function allOptions(): OptionSpec {
  const out: OptionSpec = { ...GLOBAL_OPTIONS };
  for (const spec of Object.values(COMMANDS)) {
    for (const [name, opt] of Object.entries(spec.options ?? {})) {
      out[name] = { ...opt, ...((opt.multiple || out[name]?.multiple) && opt.type === 'string' ? { multiple: true } : {}) };
    }
  }
  return out;
}

/** For a passthrough command, splits argv just after its first argument. */
function splitPassthrough(argv: string[], opts: OptionSpec): { head: string[]; tail?: string[] } {
  const takesValue = (token: string) => token.startsWith('--')
    ? opts[token.slice(2)]?.type === 'string'
    : Object.values(opts).some(o => o.short === token.at(-1) && o.type === 'string');
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') break;
    if (token.startsWith('-') && token !== '-') {
      if (!token.includes('=') && takesValue(token)) i++;
      continue;
    }
    positionals.push(token);
    if (positionals.length === 2 && COMMANDS[positionals[0]]?.passthrough) {
      return { head: argv.slice(0, i + 1), tail: argv.slice(i + 1) };
    }
  }
  return { head: argv };
}

export function parseCommandLine(argv: string[]): ParsedArgs {
  const { head, tail } = splitPassthrough(argv, allOptions());
  let parsed;
  try {
    parsed = parseArgs({ args: head, options: allOptions(), allowPositionals: true, strict: true });
  } catch (err) {
    throw usage((err as Error).message.replace(/\. To specify a positional.*$/s, ''));
  }
  const { values, positionals } = parsed;
  const v = values as Record<string, string | boolean | string[] | undefined>;
  const base = {
    json: v.json === true,
    yes: v.yes === true,
    host: typeof v.host === 'string' ? v.host : undefined,
    help: v.help === true,
    version: v.version === true,
  };

  let command: string | null = null;
  let rest = positionals;
  if (positionals[0] === 'help') {
    return { ...base, help: true, command: resolveHelpTarget(positionals.slice(1)), args: [], options: {}, lists: {} };
  }
  if (positionals.length > 0) {
    const [first, second] = positionals;
    if (GROUPS.has(first)) {
      if (!second) {
        if (base.help) return { ...base, command: null, args: [], options: {}, lists: {} };
        throw usage(`\`termag ${first}\` needs a subcommand: ${subcommandsOf(first === 'env' ? 'environment' : first).join(', ')}`);
      }
      command = ALIASES[`${first} ${second}`] ?? `${first} ${second}`;
      rest = positionals.slice(2);
    } else {
      command = first;
      rest = positionals.slice(1);
    }
    if (!COMMANDS[command]) throw usage(`Unknown command \`${positionals.slice(0, GROUPS.has(first) ? 2 : 1).join(' ')}\`. Run \`termag --help\`.`);
  }

  const spec = command ? COMMANDS[command] : null;
  const options: Record<string, string | boolean | undefined> = {};
  const lists: Record<string, string[]> = {};
  for (const name of Object.keys(v)) {
    if (name in GLOBAL_OPTIONS) continue;
    if (!spec?.options || !(name in spec.options)) {
      throw usage(`\`--${name}\` is not an option of \`termag${command ? ' ' + command : ''}\``);
    }
    const value = v[name];
    if (Array.isArray(value)) {
      if (spec.options[name].multiple) lists[name] = value;
      else if (value.length > 1) throw usage(`\`--${name}\` is given more than once; \`termag ${command}\` takes one`);
      options[name] = value.at(-1);
    } else {
      options[name] = value;
    }
  }
  if (spec && rest.length > spec.maxArgs && !base.help) {
    throw usage(`Too many arguments. Usage: ${spec.usage}`);
  }
  return { ...base, command, args: rest, options, lists, ...(tail ? { passthrough: tail } : {}) };
}

function resolveHelpTarget(words: string[]): string | null {
  if (words.length === 0) return null;
  const joined = words.slice(0, 2).join(' ');
  const name = ALIASES[joined] ?? (COMMANDS[joined] ? joined : COMMANDS[words[0]] ? words[0] : null);
  if (!name) throw usage(`No help for \`${words.join(' ')}\`. Run \`termag --help\`.`);
  return name;
}

function subcommandsOf(group: string): string[] {
  return Object.keys(COMMANDS).filter(c => c.startsWith(group + ' ')).map(c => c.slice(group.length + 1));
}

export function helpText(command: string | null): string {
  if (command) {
    const spec = COMMANDS[command];
    return `${spec.summary}.\n\nUsage: ${spec.usage}\n\n${spec.details ? `${spec.details}\n\n` : ''}${GLOBAL_HELP}`;
  }
  const width = Math.max(...Object.keys(COMMANDS).map(c => c.length));
  const lines = Object.entries(COMMANDS).map(([name, spec]) => `  ${name.padEnd(width)}  ${spec.summary}`);
  return `termag: manage termag boxes and projects from the command line.\n\nCommands:\n${lines.join('\n')}\n\n${GLOBAL_HELP}`;
}

const GLOBAL_HELP = `Global flags:
  --json          Machine-readable output
  --yes           Skip confirmations
  --host <url>    Orchestrator to use (or TERMAG_URL). Default: the production orchestrator,
                  or this box's own orchestrator when run on a box
  -h, --help      Show help
  --version       Show the version

Exit codes: 0 ok, 1 failed, 2 usage error, 3 not found, 4 auth needed, 5 timeout.`;
