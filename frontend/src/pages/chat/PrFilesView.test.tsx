import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PrThread } from '../../services/api';
vi.mock('../../components/PersonAvatar', () => ({
  PersonAvatar: ({ githubLogin, initials }: { githubLogin?: string | null; initials: string }) => <span data-login={String(githubLogin)}>{initials}</span>,
}));
import { Thread } from './PrFilesView';

const thread = (body: string): PrThread => ({
  id: 't1', path: 'src/a.ts', line: 3, side: 'RIGHT', resolved: false, outdated: false,
  comments: [{ id: 'c1', author: 'cursor[bot]', bot: true, body, createdAt: null, url: null }],
});

describe('a review thread', () => {
  it('draws a comment as markdown, without its HTML comments, and no HTML from it', () => {
    const out = renderToStaticMarkup(<Thread t={thread('### Bug: off by one\n\n<!-- BUGBOT_ID -->**High** in `loop()`\n\n<img src="https://x.dev/p.png">')} />);
    expect(out).toContain('<strong>High</strong>');
    expect(out).toContain('<code class="md-code">loop()</code>');
    expect(out).toContain('Bug: off by one</h5>');
    expect(out).not.toContain('BUGBOT_ID');
    expect(out).not.toContain('<img');
  });

  it("asks for a person's photo by their login, and never for a bot's (its GraphQL login has no [bot] suffix)", () => {
    const t: PrThread = { ...thread('hi'), comments: [
      { id: 'c1', author: 'cursor', bot: true, body: 'a bug', createdAt: null, url: null },
      { id: 'c2', author: 'e2e-bob', bot: false, body: 'fixed', createdAt: null, url: null },
    ] };
    const out = renderToStaticMarkup(<Thread t={t} />);
    expect(out).toContain('<span data-login="null">CU</span>');
    expect(out).toContain('<span data-login="e2e-bob">EB</span>');
  });
});
