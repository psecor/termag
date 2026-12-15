import type { CommandSpec, ParsedArgs } from './args.js';
import type { Api } from './api.js';
import { authedApi, session } from './commands.js';
import type { Ctx } from './context.js';
import { CliError, EXIT, type ExitCode } from './errors.js';
import { ownBox } from './lifecycle.js';
import { json, table } from './output.js';

/**
 * `termag models`: the models you may pick with `--model` (`project create`, `ask`, `automation create|edit`),
 * from the orchestrator's own list (GET /api/cli/v1/models, backend routes/cliModels.ts), the one the web's
 * pickers read: Claude's tiers, your Fireworks models, Codex's GPT models where they are on for you. The CLI
 * keeps no list of its own, so a new model shows here without a CLI update. `termag models <box>` adds what an ask
 * on that box may run on: Fireworks and Codex, each read for you and the box as POST /ask checks it (an
 * orchestrator from before asks on Codex sends no `codex`, and then none is shown).
 */

export interface ModelChoice { id: string; label: string; arg: string; context?: number; efforts?: string[] }
export interface BackendChoice { id: string | null; label: string; models: ModelChoice[] }
export interface AskModels {
  box: string; modelChoice: boolean; fireworks: ModelChoice[]; fireworksRefusal: string | null;
  /** Absent from an orchestrator from before asks on Codex. */
  codex?: ModelChoice[]; codexDefault?: string | null; codexRefusal?: string | null;
}
export interface ModelsAnswer { providers: Record<string, BackendChoice[]>; ask?: AskModels }

/** The harness names `--agent` takes, for the table (the orchestrator's ids otherwise). */
const HARNESS: Record<string, string> = {
  claude: 'claude (pane)', 'claude-chat': 'claude-chat (chat)', 'codex-chat': 'codex-chat (chat)', pi: 'pi (pane)',
};

/** "1M", "512K"; empty when unknown. */
export function contextLabel(tokens: number | undefined): string {
  if (!tokens) return '';
  if (tokens >= 1_000_000) return `${Math.round(tokens / 104_857.6) / 10}M`.replace('.0M', 'M');
  return `${Math.round(tokens / 1024)}K`;
}

/** What --effort takes for a model: `low…max` for all five, else the list; `-` for none (absent from orchestrators before --effort: empty). */
export function effortsLabel(efforts: string[] | undefined): string {
  if (!efforts) return '';
  if (!efforts.length) return '-';
  return efforts.join(',') === 'low,medium,high,xhigh,max' ? 'low…max' : efforts.join(',');
}

export function formatModels(a: ModelsAnswer): string {
  const rows: string[][] = [];
  for (const [provider, choices] of Object.entries(a.providers)) {
    for (const c of choices) {
      for (const m of c.models) rows.push([HARNESS[provider] ?? provider, c.label, m.label, m.arg, contextLabel(m.context), effortsLabel(m.efforts)]);
    }
  }
  const parts = [rows.length ? table(['AGENT', 'INFERENCE', 'MODEL', '--model', 'CONTEXT', '--effort'], rows) : 'No model to choose: every agent runs on its default.'];
  if (a.ask) {
    const fw = a.ask.fireworks.map(m => `${m.arg} (${m.label})`).join(', ');
    const gpt = (a.ask.codex ?? []).map(m => `${m.arg} (${m.label}${m.efforts ? `, --effort ${effortsLabel(m.efforts)}` : ''})`).join(', ');
    const codexLine = a.ask.codex === undefined ? ''
      : gpt ? `  Codex: ${gpt}${a.ask.codexDefault ? `; codex alone is codex:${a.ask.codexDefault}` : ''}`
        : `  Codex: none (${a.ask.codexRefusal ?? 'none listed'})`;
    parts.push([
      `An ask on ${a.ask.box}:`,
      a.ask.modelChoice ? '  --model opus|sonnet|haiku' : '  --model is ignored there (flag ask-model-choice-enabled is off for you); it runs on the box\'s default',
      a.ask.modelChoice ? (fw ? `  Fireworks: ${fw}` : `  Fireworks: none (${a.ask.fireworksRefusal ?? 'none listed'})`) : '',
      a.ask.modelChoice ? codexLine : '',
    ].filter(Boolean).join('\n'));
  }
  parts.push('Pass the --model value with the agent shown (project create --agent <agent> --model <value>); termag ask takes'
    + ' the Claude tiers, Fireworks and Codex\'s GPT models (codex:<id>, or codex for its default); termag models <box>'
    + ' lists what an ask there may use. Without --model, the default.');
  return parts.join('\n\n');
}

async function read(api: Api, path: string): Promise<ModelsAnswer> {
  try {
    return await api.request<ModelsAnswer>('GET', path);
  } catch (err) {
    if (err instanceof CliError && err.code === 'not_found' && /No such CLI endpoint/.test(err.message)) {
      throw new CliError('not_found', 'This orchestrator has no model list for the CLI yet (it predates `termag models`)', err.status, err.body);
    }
    throw err;
  }
}

export async function cmdModels(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const api = await authedApi(ctx, session(ctx, args));
  // A positional box, not --box: options share one parser across commands, and another command's --box is a boolean.
  const boxName = args.args[0]?.trim() || null;
  let path = '/models';
  if (boxName) {
    const box = await ownBox(api, boxName);
    if (!box) throw new CliError('not_found', `No box named "${boxName}". Run \`termag box list\`.`);
    path += `?box=${encodeURIComponent(box.id)}`;
  }
  const answer = await read(api, path);
  ctx.out(args.json ? json(answer) : formatModels(answer));
  return EXIT.OK;
}

export const MODELS_COMMANDS: Record<string, CommandSpec> = {
  models: {
    summary: 'List the models you may pick with --model, Fireworks and Codex included where they are on for you',
    usage: 'termag models [<box>]',
    maxArgs: 1,
    details: `One row per model: the agent (--agent) it runs under, where its calls go (INFERENCE), what --model
  takes for it, and the --effort levels it takes (- for none, as on Fireworks). The list is the orchestrator's, the same as the web's model pickers, read for you: Fireworks
  models appear when the fireworks-models flag lists them for you, Codex's GPT models with chat-codex-enabled.
  project create takes any of them with its agent (--agent and --model); automation create|edit the
  claude-chat ones but Codex's; termag ask the Claude tiers, Fireworks and Codex's GPT models
  (--model codex:<id>, or codex alone for Codex's default).
<box>  Also what an ask on that box may run on: an ask's Fireworks models and Codex's GPT models are read
       for you and the box, as termag ask checks them. Asks on Fireworks have their own switch
       (ask-fireworks-enabled); asks on Codex need chat-codex-enabled and a box agent that runs them
       (ask-codex-v1), and a project capped below Full access still can't. The reason is shown when
       there are none.`,
  },
};

export const MODELS_HANDLERS: Record<string, (ctx: Ctx, args: ParsedArgs) => Promise<ExitCode>> = {
  models: cmdModels,
};
