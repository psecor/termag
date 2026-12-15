import { createContext, useContext } from 'react';
import { LinkButton } from '@launchpad-ui/components';
import { chatHref } from '../../chat/simpleChat';
import { LP_THEME } from '../../launchpad/theme';
import type { Project } from '../../types';
import { AppRouter } from './SidebarChrome';

const STATUS = { completed: 'Finished', failed: 'Failed', canceled: 'Canceled', superseded: 'Superseded' } as const;
const ID = '[a-z0-9]{8,40}';
const MODEL = '[A-Za-z0-9._:/-]{1,200}';
const PR_URL = 'https://[A-Za-z0-9.-]+/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+';
// Everything itemText() (backend/src/services/askNotice.ts) may put after an item's
// status/error. A notice that carries anything else is one the card could not show in full.
const TAIL = new RegExp(`^(?:; (?:on ${MODEL}|on the box's default Claude model, as termag's default \\(Fireworks\\) could not run there|answered together with follow-up ${ID}|PR ${PR_URL}|[1-9][0-9]* PRs ${PR_URL}(?: ${PR_URL}){0,7}(?: and [1-9][0-9]* more \\(all in termag ask --inbox\\))?|publish (?:none|published|partial|failed|refused|unpushed)|reply (?:[1-9][0-9]* B|[0-9]+\\.[0-9] KB), not shown|no reply))*$`);

// The fixed notice text is also the model input and lives in older transcripts.
// If its format is unfamiliar, leave it to the normal transcript renderer.
export function parseAskCompletion(text: string) {
  const header = /^\[termag\] (?:(\d+) of your asks finished\. )?Your /.exec(text);
  const footer = '. This is an automatic notice from termag, not a message from the person. ';
  const footerAt = text.lastIndexOf(footer);
  if (!header || footerAt < 0 || /[\r\n]/.test(text)) return null;
  const guidance = text.slice(footerAt + footer.length);
  if (!guidance.startsWith('Saved replies are available for up to 14 days.')
    && !guidance.startsWith('Replies are not included or kept:')) return null;
  const body = text.slice(header[0].length, footerAt);
  const item = new RegExp(`(?:^|\\. Your )ask (?:"([^"]*)"|ask-${ID}) \\(thread (${ID}), message (${ID})(?:, number ([1-9][0-9]{0,9}))?\\) finished: (completed|failed|canceled|superseded)(?: \\(((?:(?!\\. Your ask ).)+?)\\)(?=; (?:on |answered together with follow-up |[1-9][0-9]* PRs? |PR |publish |reply|no reply)|$))?(?=[ ;(]|$)`, 'g');
  const matches = [...body.matchAll(item)];
  if (matches[0]?.index !== 0 || matches.length !== Number(header[1] ?? 1)) return null;
  // The error text comes from the box and can only be told from the metadata that
  // follows it by that metadata's grammar: anything unaccounted for after an item
  // is text the card would hide from the person but the model still reads.
  for (const [i, m] of matches.entries()) {
    const from = (m.index ?? 0) + m[0].length;
    const to = i + 1 < matches.length ? (matches[i + 1].index ?? body.length) : body.length;
    if (!TAIL.test(body.slice(from, to))) return null;
  }
  const notices = matches.map(([, title, thread, message, number, status, error]) => ({ title, thread, message, number, status: STATUS[status as keyof typeof STATUS], error }));
  return new Set(notices.map(n => n.message)).size === notices.length ? notices : null;
}

export const AskCompletionLinks = createContext<ReadonlyMap<string, string> | null>(null);

/** Use only the worker sessions the signed-in asker already owns and can open. */
export function askCompletionLinks(projects: Project[], parent: Project) {
  const links = new Map<string, string>();
  if (parent.role === 'collaborator') return null;
  for (const project of projects) {
    if (project.role !== 'owner' || project.archived) continue;
    for (const worker of project.workstreams ?? []) {
      if (!worker.archived && worker.askThread) links.set(worker.askThread.id, chatHref(project.id, worker.name));
    }
  }
  return links;
}

export function AskCompletionNotice({ notices, queued }: { notices: NonNullable<ReturnType<typeof parseAskCompletion>>; queued?: boolean }) {
  const links = useContext(AskCompletionLinks);
  return (
    <div className="sdk-ask-completion" role="note" aria-label="Ask completion notice">
      {notices.map(({ title, thread, message, number, status, error }) => {
        const href = links?.get(thread);
        return (
          <div className="sdk-ask-completion-turn" key={message}>
            <strong>{title || 'Ask'} · {status}</strong>
            <span className="sdk-user-note" title={message}>{number ? `Ask message ${number} · ${message.slice(-8)}` : `Ask message ${message.slice(-8)}`}</span>
            {error && <span className="sdk-user-note">{error}</span>}
            {href && <AppRouter><LinkButton href={href} variant="minimal" className={LP_THEME}>Open worker chat</LinkButton></AppRouter>}
            {!href && links && <span className="sdk-user-note">Find saved replies in <code>termag ask --inbox</code></span>}
          </div>
        );
      })}
      <div className="sdk-user-note">{queued ? 'Notice queued for the parent agent' : 'Parent agent acknowledgment unknown'}</div>
    </div>
  );
}
