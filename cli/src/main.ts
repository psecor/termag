import { helpText, parseCommandLine, type ParsedArgs } from './args.js';
import { cmdBoxList, cmdLogin, cmdLogout, cmdProjectList, cmdWhoami } from './commands.js';
import { CONNECT_HANDLERS } from './connect/commands.js';
import { defaultCtx, type Ctx } from './context.js';
import { LIFECYCLE_HANDLERS } from './lifecycle.js';
import { CliError, EXIT, retryGuidance, type ExitCode } from './errors.js';
import { VERSION } from './version.js';
import { cmdDoctor } from './doctor.js';
import { cmdUpdate } from './update.js';
import { ASK_HANDLERS } from './ask.js';
import { SEND_HANDLERS } from './send.js';
import { SPACE_HANDLERS } from './space.js';
import { cmdSpaceMemory } from './spaceMemory.js';
import { cmdSpaceSync } from './spaceSync.js';
import { HANDOFF_HANDLERS } from './handoff.js';
import { FORWARD_HANDLERS } from './forward/command.js';
import { PREVIEW_HANDLERS } from './preview/command.js';
import { AUTOMATION_HANDLERS } from './automation.js';
import { ENVIRONMENT_HANDLERS } from './environment.js';
import { BUG_HANDLERS } from './bug.js';
import { COMMENT_HANDLERS } from './comment.js';
import { FEEDBACK_HANDLERS } from './feedback.js';
import { cmdChatRead } from './chatRead.js';
import { MODELS_HANDLERS } from './models.js';
import { ATTACH_HANDLERS } from './attach.js';
import { cmdDemoVoiceEligibility, cmdDemoVoiceNarrate } from './demoVoice.js';
import { EVENTS_HANDLERS } from './events/command.js';
import { AWAITED_AT_START, REPORTED_AT_START, countRequests, usageReport, usageReporter, type UsageReporter } from './usage.js';

const HANDLERS: Record<string, (ctx: Ctx, args: ParsedArgs) => Promise<ExitCode>> = {
  'demo-voice eligibility': cmdDemoVoiceEligibility,
  'demo-voice narrate': cmdDemoVoiceNarrate,
  update: cmdUpdate,
  login: cmdLogin,
  logout: cmdLogout,
  whoami: cmdWhoami,
  doctor: cmdDoctor,
  'box list': cmdBoxList,
  'project list': cmdProjectList,
  ...LIFECYCLE_HANDLERS,
  ...CONNECT_HANDLERS,
  ...FORWARD_HANDLERS,
  ...PREVIEW_HANDLERS,
  ...ASK_HANDLERS,
  ...SEND_HANDLERS,
  ...SPACE_HANDLERS,
  'space memory': cmdSpaceMemory,
  'space sync': cmdSpaceSync,
  ...HANDOFF_HANDLERS,
  ...AUTOMATION_HANDLERS,
  ...ENVIRONMENT_HANDLERS,
  ...BUG_HANDLERS,
  ...COMMENT_HANDLERS,
  ...FEEDBACK_HANDLERS,
  ...MODELS_HANDLERS,
  'chat read': cmdChatRead,
  ...ATTACH_HANDLERS,
  ...EVENTS_HANDLERS,
};

function reportError(ctx: Ctx, err: CliError, asJson: boolean): void {
  // A named refusal (termag preview run's launcher_missing, say) is a field of its own, for scripts (Devin, #1520).
  const refusal = typeof err.body?.refusal === 'string' ? { refusal: err.body.refusal } : {};
  // Exit 7 and 8 say which API error it was and whether to retry, as fields (the text's guidance line).
  const retry = err.retryPolicy
    ? { apiCode: err.apiCode, retry: err.retryPolicy, ...(err.retryAfter ? { retryAfter: err.retryAfter } : {}) }
    : {};
  if (asJson) ctx.err(JSON.stringify({ error: { code: err.code, message: err.message, ...refusal, ...retry } }));
  else {
    ctx.err(`termag: ${err.message}`);
    const guidance = retryGuidance(err);
    if (guidance) ctx.err(`termag: ${guidance}`);
  }
}

/** `report` sends the run's usage report (usage.ts); unset, nothing is sent, as in tests. */
export async function run(argv: string[], ctx: Ctx, opts: { report?: UsageReporter } = {}): Promise<ExitCode> {
  const asJson = argv.includes('--json');
  let args: ParsedArgs;
  try {
    args = parseCommandLine(argv);
  } catch (err) {
    if (err instanceof CliError) { reportError(ctx, err, asJson); return err.exitCode; }
    throw err;
  }
  if (args.version) { ctx.out(args.json ? JSON.stringify({ version: VERSION }) : `termag ${VERSION}`); return EXIT.OK; }
  if (args.help || !args.command) {
    ctx.out(helpText(args.command));
    return args.help ? EXIT.OK : EXIT.USAGE;
  }
  const command = args.command;
  const startedAt = Date.now();
  const atStart = REPORTED_AT_START.has(command);
  // A long-running command's isn't awaited: it runs while the report goes, and an open request keeps
  // the process up only as long as its timeout. logout's is, before the sign-in it goes with is revoked.
  if (atStart) {
    const sent = opts.report?.(args, usageReport(ctx, command, null));
    if (AWAITED_AT_START.has(command)) await sent;
  }
  let code: ExitCode;
  let error: CliError | undefined;
  try {
    // A command the Go CLI alone runs (cli-go/ported.txt, e.g. launch) has no handler here: say so, not a TypeError.
    const handler = HANDLERS[command];
    if (!handler) throw new CliError('failed', `termag ${command} needs the Go CLI; run termag update for the current termag`);
    code = await handler(ctx, args);
  } catch (err) {
    error = err instanceof CliError ? err : new CliError('failed', (err as Error)?.message ?? String(err));
    reportError(ctx, error, args.json);
    code = error.exitCode;
  }
  // A folder's `space put` that collected refused writes returns exit 6 rather than throwing: a local outcome, no status.
  if (!error && code === EXIT.CHANGED) error = new CliError('changed', '');
  if (!atStart) await opts.report?.(args, usageReport(ctx, command, { exitCode: code, durationMs: Date.now() - startedAt, error }));
  return code;
}

export async function main(argv: string[]): Promise<number> {
  const ctx = defaultCtx();
  const requests = countRequests(ctx);
  return run(argv, ctx, { report: usageReporter(ctx, { requests }) });
}
