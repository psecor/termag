// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Markdown } from './Markdown';
import { GithubRefContext, type GithubRefScope } from './githubRefs';

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

/** The links `text` renders to in a chat about `repos` (null: no scope), as [label, href]. */
function links(text: string, repos: string[] | null = null): Array<[string, string]> {
  const scope: GithubRefScope | null = repos ? { repos } : null;
  act(() => root.render(<GithubRefContext.Provider value={scope}><Markdown text={text} /></GithubRefContext.Provider>));
  return [...host.querySelectorAll('a')].map(a => [a.textContent ?? '', a.getAttribute('href') ?? '']);
}

const gh = (r: string, n: number) => `https://github.com/${r}/pull/${n}`;
const TERMAG = ['example-org/termag'];
const ORCH = ['example-org/webapp', 'example-org/observability'];

describe('GitHub references in a reply', () => {
  it('shows a bare PR URL as owner/repo#n, keeping its href', () => {
    expect(links('PR https://github.com/example-org/webapp/pull/79149 and https://github.com/example-org/terraform/pull/28908.')).toEqual([
      ['example-org/webapp#79149', gh('example-org/webapp', 79149)],
      ['example-org/terraform#28908', gh('example-org/terraform', 28908)],
    ]);
    expect(links('<https://github.com/o/r/issues/5>')).toEqual([['o/r#5', 'https://github.com/o/r/issues/5']]);
  });

  it('leaves a labelled link, and a URL that is not a PR or issue page, as written', () => {
    expect(links('[the fix](https://github.com/o/r/pull/7)')).toEqual([['the fix', gh('o/r', 7)]]);
    expect(links('https://github.com/o/r/pull/7/files and https://github.com/o/r')).toEqual([
      ['https://github.com/o/r/pull/7/files', 'https://github.com/o/r/pull/7/files'],
      ['https://github.com/o/r', 'https://github.com/o/r'],
    ]);
  });

  it('links owner/repo#n anywhere, with or without a scope, dotted and underscored names too', () => {
    expect(links('see example-org/terraform-modules#6766 (and o/r#1)')).toEqual([
      ['example-org/terraform-modules#6766', gh('example-org/terraform-modules', 6766)],
      ['o/r#1', gh('o/r', 1)],
    ]);
    expect(links('socketio/socket.io#4 and team/my_repo#12', TERMAG)).toEqual([
      ['socketio/socket.io#4', gh('socketio/socket.io', 4)],
      ['team/my_repo#12', gh('team/my_repo', 12)],
    ]);
  });

  it("links repo#n under the chat's one owner, and not without one", () => {
    const text = 'webapp#77087, terraform-modules#6766, observability#2873 and my_repo#5';
    expect(links(text, ORCH)).toEqual([
      ['webapp#77087', gh('example-org/webapp', 77087)],
      ['terraform-modules#6766', gh('example-org/terraform-modules', 6766)],
      ['observability#2873', gh('example-org/observability', 2873)],
      ['my_repo#5', gh('example-org/my_repo', 5)],
    ]);
    expect(links(text)).toEqual([]);
    expect(links(text, ['example-org/webapp', 'someone/fork'])).toEqual([]);
  });

  it('never links a bare #n, whatever the scope', () => {
    for (const scope of [TERMAG, ORCH, null]) {
      expect(links('#2737 and #2802 (First Last) are in; PR#2953 and issue#12 too', scope)).toEqual([]);
    }
    // Next to formatting, a slash or a URL, it stays text too.
    expect(links('See **webapp**#77087, x/#12 and https://github.com/example-org/termag. #2737', TERMAG).map(l => l[0])).toEqual(['https://github.com/example-org/termag']);
  });

  it('leaves code, words, versions, paths and document anchors alone', () => {
    expect(links('`webapp#77087` and `o/r#1` in code', ORCH)).toEqual([]);
    expect(links('```\nwebapp#77087 o/r#1\n```', ORCH)).toEqual([]);
    expect(links('C#12, F#12, step#22, v2.3#4, 1.2.3#45 and V10#2', ORCH)).toEqual([]);
    expect(links('file.md#12, util.ts#3, docs/readme.md#12, a/b/c#12, foo##12 and x#12y', ORCH)).toEqual([]);
    // A two-part source path has the shape of owner/repo#n: it stays text, with or without a scope (review).
    for (const scope of [ORCH, null]) {
      expect(links('src/index.ts#12, scripts/setup.sh#123, lib/utils.go#3 and config/app.yaml#7', scope)).toEqual([]);
    }
    // The cost: a real repository named like a file stays text too.
    expect(links('vercel/next.js#123')).toEqual([]);
    expect(links('&#1234; is an entity', ORCH)).toEqual([]);
  });

  it('links in lists, tables, bold and headings, and keeps the rest of the text', () => {
    act(() => root.render(<GithubRefContext.Provider value={{ repos: ORCH }}><Markdown text={'- **webapp#1** done\n\n| PR | who |\n|---|---|\n| o/r#2 | Chris |\n\n### observability#3'} /></GithubRefContext.Provider>));
    expect([...host.querySelectorAll('a')].map(a => a.textContent)).toEqual(['webapp#1', 'o/r#2', 'observability#3']);
    expect(host.querySelector('li')?.textContent).toBe('webapp#1 done');
    expect(host.querySelector('strong a')).not.toBeNull();
  });
});
