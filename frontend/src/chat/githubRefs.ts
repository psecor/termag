// GitHub references in a reply as links (chat/Markdown.tsx). Agents write
// `webapp#77087` or `example-org/terraform-modules#6766` even when told to
// write full URLs, so the chat links them itself. This runs on the parsed
// tree (chat/markdownParse.ts), splitting only `text` nodes outside links:
// code spans and fences are other nodes, so nothing in code changes.
//
// - A bare PR or issue URL (`https://github.com/o/r/pull/12`) keeps its href
//   and reads `o/r#12`, the way GitHub shows one.
// - `owner/repo#12` always links: it names the repository.
// - `repo#12` links when the chat's repositories (GithubRefScope) all have one
//   owner, under that owner.
//
// A bare `#12` never links: which repository it means can't be told from the
// text (a chat about several repos, a message about another one), and every
// rule that guessed from the rest of the message had holes.
//
// Links go to `/pull/<n>`: GitHub sends an issue's number on to the issue.
import { createContext } from 'react';
import type { Inline, MdBlock, MdItem } from './markdownParse';

/** The repositories a chat is about, lowercased `owner/name` (Project.repoKeys). */
export interface GithubRefScope { repos: readonly string[] }

/**
 * The scope chat/Markdown.tsx links the references of the text under it in (a
 * chat's project, pages/chat/SdkChatView.tsx). Without one, only references
 * that name their repository link. Here rather than in Markdown.tsx, which
 * tests mock.
 */
export const GithubRefContext = createContext<GithubRefScope | null>(null);

const SEG = '[A-Za-z0-9][A-Za-z0-9_.-]*';
/** `owner/repo#n` or `repo#n` in text, not inside a path, a word or another reference. */
const REF = new RegExp(`(?<![\\w./#&-])(?:(${SEG})/)?(${SEG})#(\\d{1,7})(?![\\w#])`, 'g');
/** A PR or issue URL GitHub would show as `owner/repo#n`. */
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)\/(?:pull|issues)\/(\d+)\/?$/;
/** Words that aren't a repository before `#n`: `PR#12`, `C#12`, `step#2`. */
const NOT_REPO = new Set(['pr', 'prs', 'pull', 'issue', 'issues', 'bug', 'item', 'no', 'number', 'step', 'task', 'ticket', 'c', 'f']);
/** A version (`v2.3`, `1.0.4`) isn't a repository: `v2.3#4` stays text. */
const VERSION = /^v?\d+(?:\.\d+)*$/i;
/**
 * A file path (`src/index.ts#12`) has the shape of
 * `owner/repo#12`, and both halves are legal GitHub names, so a name ending in
 * a file extension is read as a file and stays text. A real repository named
 * like one (`vercel/next.js`) then stays text too: a missing link, never a
 * wrong one.
 */
const FILE = /\.(?:md|mdx|markdown|txt|rst|tsx?|jsx?|mjs|cjs|go|py|rb|rs|java|kt|swift|c|h|cc|cpp|cs|php|json|ya?ml|toml|ini|env|html?|css|scss|sh|bash|zsh|sql|lock|log|csv|xml|svg|png|jpe?g|gif)$/i;

/** Where one REF match points, or null when it isn't a reference. */
function refRepo(owner: string | undefined, repo: string, ctxOwner: string | null): string | null {
  if (FILE.test(repo)) return null;
  if (owner) return `${owner}/${repo}`;
  // A short name links under the chat's owner only when it looks like a repository's:
  // not a word like PR or C, no dot (`file.ts#12`), not a version, and with a letter in it.
  if (!ctxOwner || NOT_REPO.has(repo.toLowerCase()) || repo.includes('.') || VERSION.test(repo) || !/[A-Za-z]/.test(repo)) return null;
  return `${ctxOwner}/${repo}`;
}

/** The one owner of the chat's repositories, or null (none, or several). */
function scopeOwner(scope: GithubRefScope | null): string | null {
  const owners = new Set((scope?.repos ?? []).filter(r => /^[^/\s]+\/[^/\s]+$/.test(r)).map(r => r.split('/')[0].toLowerCase()));
  return owners.size === 1 ? [...owners][0] : null;
}

/** A text node's references as links; the rest stays text. */
function splitText(v: string, owner: string | null): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const m of v.matchAll(REF)) {
    const [whole, o, r, n] = m;
    const repo = refRepo(o, r, owner);
    if (!repo) continue;
    if (m.index! > last) out.push({ t: 'text', v: v.slice(last, m.index) });
    out.push({ t: 'a', href: `https://github.com/${repo}/pull/${n}`, c: [{ t: 'text', v: whole }] });
    last = m.index! + whole.length;
  }
  if (last === 0) return [{ t: 'text', v }];
  if (last < v.length) out.push({ t: 'text', v: v.slice(last) });
  return out;
}

/** A link whose label is its own GitHub PR URL reads `owner/repo#n`. */
function compactLink(node: Extract<Inline, { t: 'a' }>): Inline {
  const only = node.c.length === 1 && node.c[0].t === 'text' ? node.c[0].v : null;
  const m = only === node.href ? PR_URL.exec(node.href) : null;
  return m ? { ...node, c: [{ t: 'text', v: `${m[1]}/${m[2]}#${m[3]}` }] } : node;
}

function inlines(nodes: Inline[], owner: string | null): Inline[] {
  return nodes.flatMap((n): Inline[] => {
    switch (n.t) {
      case 'text': return splitText(n.v, owner);
      case 'a': return [compactLink(n)];
      case 'b': case 'i': case 's': return [{ ...n, c: inlines(n.c, owner) }];
      case 'details': return [{ ...n, summary: n.summary && inlines(n.summary, owner), c: inlines(n.c, owner) }];
      // code, compose (a button's label: no anchor in it), img, br
      default: return [n];
    }
  });
}

function blocks(bs: MdBlock[], owner: string | null): MdBlock[] {
  const item = (it: MdItem): MdItem => ({ ...it, blocks: blocks(it.blocks, owner) });
  return bs.map((b): MdBlock => {
    switch (b.type) {
      case 'p': case 'h': return { ...b, inline: inlines(b.inline, owner) };
      case 'ul': case 'ol': return { ...b, items: b.items.map(item) };
      case 'quote': return { ...b, blocks: blocks(b.blocks, owner) };
      case 'details': return { ...b, summary: b.summary && inlines(b.summary, owner), blocks: blocks(b.blocks, owner) };
      case 'table': return { ...b, head: b.head.map(c => inlines(c, owner)), rows: b.rows.map(r => r.map(c => inlines(c, owner))) };
      default: return b;
    }
  });
}

/**
 * `parsed` with its GitHub references linked, for a chat about `scope`'s
 * repositories (null: none known, so only references that name their
 * repository link).
 */
export function linkGithubRefs(parsed: MdBlock[], scope: GithubRefScope | null): MdBlock[] {
  return blocks(parsed, scopeOwner(scope));
}
