import type { CommandSpec, ParsedArgs } from './args.js';
import type { Ctx } from './context.js';
import { CliError, type ExitCode } from './errors.js';

/**
 * `termag comment …`: page comments:
 * read a page's threads, comment on part of it, reply, resolve and reopen. On
 * a box they act as the box, with its owner's role, while the space grants
 * it; on a laptop as the signed-in person.
 *
 * These run in the Go CLI only (cli-go/internal/cli/comment.go; the gotcha on
 * cli-go): this file declares them, so the Go CLI's generated table and the
 * help know them, and the Node CLI says where they run.
 */
export const COMMENT_COMMANDS: Record<string, CommandSpec> = {
  'comment list': {
    summary: 'List the comment threads on a page in a space, with their replies',
    usage: 'termag comment list <space:path> [--open | --resolved] [--json]',
    options: { open: { type: 'boolean' }, resolved: { type: 'boolean' } },
    maxArgs: 1,
  },
  'comment outline': {
    summary: 'List the parts of an HTML page a comment can be on: its elements with an id, and its headings',
    usage: 'termag comment outline <space:path> [--json]',
    maxArgs: 1,
  },
  'comment add': {
    summary: 'Comment on part of a page: the element with an id (--on), or a passage of its text (--quote)',
    usage: 'termag comment add <space:path> <text|-> (--on <id> | --quote <text>) [--json]',
    options: { on: { type: 'string' }, quote: { type: 'string' } },
    maxArgs: 2,
    details: 'termag comment outline lists the anchors a page has, each a line quoted for the shell: pass one exactly as\n'
      + 'shown. Give `-` as the text to read it from stdin (keep other people\'s words off the command line).\n'
      + "  termag comment add plans:plan.html --on='rollout' 'M3 has no budget owner yet.'\n"
      + "  termag comment add plans:plan.html --quote='go deaf' - < reply.txt",
  },
  'comment reply': {
    summary: 'Reply in a comment thread (the id of its first comment, or of any reply in it)',
    usage: 'termag comment reply <space> <id> <text|-> [--json]',
    maxArgs: 3,
  },
  'comment resolve': {
    summary: 'Resolve a comment thread: the page answers it',
    usage: 'termag comment resolve <space> <id> [--json]',
    maxArgs: 2,
  },
  'comment reopen': {
    summary: 'Reopen a resolved comment thread',
    usage: 'termag comment reopen <space> <id> [--json]',
    maxArgs: 2,
  },
};

export const COMMENT_ALIASES: Record<string, string> = { 'comment ls': 'comment list' };

async function inGoOnly(_ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  // A stub, not the command: without a handler the Node CLI would crash on HANDLERS[command] (main.ts).
  throw new CliError('usage', `\`termag ${args.command}\` runs only in the termag Go CLI, and this is the Node one. Run \`termag update\`; if you opted out with ~/.config/termag/cli-go.skip, remove that file first.`);
}

export const COMMENT_HANDLERS: Record<string, (ctx: Ctx, args: ParsedArgs) => Promise<ExitCode>> = Object.fromEntries(
  Object.keys(COMMENT_COMMANDS).map(name => [name, inGoOnly]),
);
