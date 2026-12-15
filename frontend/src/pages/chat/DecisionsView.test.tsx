// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionFile } from '../../services/api';

const mocks = vi.hoisted(() => ({ get: vi.fn(), verdict: vi.fn() }));
vi.mock('../../services/api', () => ({ decisionsApi: { get: mocks.get, verdict: mocks.verdict } }));

import { DecisionsView } from './DecisionsView';

function Hash() { const { hash, search } = useLocation(); return <output data-testid="hash">{search}{hash}</output>; }

const file = {
  pr: 2631, repo: 'example-org/termag', branch: 'decisions', thread: 'thread-1', threadProjectId: 'p1', threadWorkstream: 'ask-thread-1', space: 'space', path: 'decisions/example-org/termag/pr-2631.md', etag: 'one',
  entries: ['D-001', 'D-002'].map(id => ({ id, title: `Decision ${id}`, status: 'open', decidedBy: 'agent', decidedByModel: id === 'D-001' ? 'opus 5.5' : undefined, reversible: 'yes', affects: 'file.ts', logged: '2026-12-08', context: 'Context', options: ['One'], choice: 'One', ifOverridden: 'Change it' })),
} as DecisionFile;
let root: Root;
let host: HTMLDivElement;
let scrolled: string[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  scrolled = [];
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) { scrolled.push(this.id); });
  mocks.get.mockResolvedValue(file);
  mocks.verdict.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe('DecisionsView decision links', () => {
  it('scrolls to the linked card after the file loads', async () => {
    await act(async () => root.render(<MemoryRouter initialEntries={['/pr/example-org/termag/2631#decision-D-002']}><DecisionsView repo="example-org/termag" number={2631} /></MemoryRouter>));
    expect(scrolled).toContain('decision-D-002');
    expect(host.querySelector('#decision-D-002')?.parentElement?.className).toBe('decision-card-selected');
    expect(host.querySelector('#decision-D-001 .decision-meta')?.textContent).toContain('decided-by: agent (opus 5.5)');
    expect(host.querySelector('#decision-D-002 .decision-meta')?.textContent).toContain('decided-by: agent');
    expect(host.querySelector('#decision-D-002 .decision-meta')?.textContent).not.toContain('agent (');
  });

  it('selects cards through the overview list', async () => {
    await act(async () => root.render(<MemoryRouter initialEntries={['/pr?tab=decisions']}><DecisionsView repo="example-org/termag" number={2631} /><Hash /></MemoryRouter>));
    const next = host.querySelector('.decisions-progress a[href="#decision-D-002"]')! as HTMLAnchorElement;
    await act(async () => { next.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.querySelector('[data-testid="hash"]')?.textContent).toBe('?tab=decisions#decision-D-002');
    expect(host.querySelector('#decision-D-002')?.parentElement?.className).toBe('decision-card-selected');
    expect(scrolled).toContain('decision-D-002');
    await act(async () => { (host.querySelector('#decision-D-001 header')! as HTMLElement).click(); });
    expect(host.querySelector('[data-testid="hash"]')?.textContent).toBe('?tab=decisions#decision-D-001');
    expect(host.querySelector('#decision-D-001')?.parentElement?.className).toBe('decision-card-selected');
    await act(async () => { (host.querySelector('#decision-D-002 .decision-choice')! as HTMLElement).click(); });
    expect(host.querySelector('[data-testid="hash"]')?.textContent).toBe('?tab=decisions#decision-D-001');
    expect(host.querySelector('#decision-D-001')?.parentElement?.className).toBe('decision-card-selected');
  });

  it('offers Approve as the only verdict control, with no note field', async () => {
    await act(async () => root.render(<MemoryRouter><DecisionsView repo="example-org/termag" number={2631} /></MemoryRouter>));
    expect(host.querySelector('input#note-D-001')).toBeNull();
    expect(host.querySelector('input[aria-label="Replacing decision id"]')).toBeNull();
    expect(host.textContent).toContain('Approve');
    expect(host.textContent).not.toContain('Override');
    expect(host.textContent).not.toContain('Reviewer note');
    expect(host.textContent).not.toContain('Supersede');
    expect(host.textContent).not.toContain('Skip');
    expect(host.textContent).not.toContain('Ask about this decision');
    expect(host.textContent).toContain('Open thread');
  });

  it('disables Approve when the reviewer’s ask cannot update the PR', async () => {
    mocks.get.mockResolvedValue({ ...file, canVerdict: false });
    await act(async () => root.render(<MemoryRouter><DecisionsView repo="example-org/termag" number={2631} /></MemoryRouter>));
    const approve = [...host.querySelectorAll('button')].find(button => button.textContent === 'Approve')! as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    await act(async () => { approve.click(); });
    expect(mocks.verdict).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Your ask cannot update this pull request');
  });

  it('clears the previous PR when its replacement fails to load', async () => {
    mocks.get.mockResolvedValueOnce(file).mockRejectedValueOnce(new Error('missing'));
    await act(async () => root.render(<MemoryRouter><DecisionsView repo="example-org/termag" number={2631} /></MemoryRouter>));
    expect(host.querySelector('.decision-card')).not.toBeNull();
    await act(async () => root.render(<MemoryRouter><DecisionsView repo="example-org/other" number={2632} /></MemoryRouter>));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Could not read decisions');
    expect(host.querySelector('.decision-card')).toBeNull();
  });

  it('keeps a saved verdict and reports its failed follow-up', async () => {
    mocks.verdict.mockRejectedValue({ response: { data: {
      ...file,
      entries: [{ ...file.entries[0], status: 'approved' }, file.entries[1]],
      verdictSaved: true,
      error: 'Verdict saved, but the follow-up could not be delivered',
    } } });
    await act(async () => root.render(<MemoryRouter><DecisionsView repo="example-org/termag" number={2631} /></MemoryRouter>));
    const approve = [...host.querySelectorAll('button')].find(button => button.textContent === 'Approve')!;
    await act(async () => { approve.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Verdict saved');
    expect(host.querySelector('#decision-D-001 .decision-status')?.textContent).toBe('approved');
    mocks.verdict.mockResolvedValue(file);
    const retry = [...host.querySelectorAll('#decision-D-001 button')].find(button => button.textContent === 'Approve')! as HTMLButtonElement;
    await act(async () => { retry.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('ignores a verdict response after the pull request changes', async () => {
    const other = {
      ...file,
      repo: 'example-org/other', pr: 2632, etag: 'other',
      entries: file.entries.map(entry => ({ ...entry, title: `Other ${entry.id}` })),
    } as DecisionFile;
    let resolveVerdict: (value: DecisionFile) => void = () => {};
    mocks.get.mockResolvedValueOnce(file).mockResolvedValueOnce(other);
    mocks.verdict.mockImplementation(() => new Promise(resolve => { resolveVerdict = resolve; }));
    await act(async () => root.render(<MemoryRouter><DecisionsView repo="example-org/termag" number={2631} /></MemoryRouter>));
    const approve = [...host.querySelectorAll('button')].find(button => button.textContent === 'Approve')! as HTMLButtonElement;
    await act(async () => { approve.click(); });
    await act(async () => { root.render(<MemoryRouter><DecisionsView repo="example-org/other" number={2632} /></MemoryRouter>); });
    expect(host.textContent).toContain('Other D-001');
    const stale = { ...file, entries: [{ ...file.entries[0], status: 'approved' }, file.entries[1]] };
    await act(async () => { resolveVerdict(stale as DecisionFile); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.textContent).toContain('Other D-001');
    expect(host.textContent).not.toContain('Decision D-001');
    expect(host.querySelector('#decision-D-001 .decision-status')?.textContent).toBe('open');
  });

});

describe('DecisionsView thread line', () => {
  it.each([[0, '0 messages'], [1, '1 message'], [2, '2 messages']])('counts %i as "%s"', async (count, text) => {
    mocks.get.mockResolvedValue({ ...file, threadMessages: count });
    await act(async () => root.render(<MemoryRouter initialEntries={['/pr/example-org/termag/2631']}><DecisionsView repo="example-org/termag" number={2631} /></MemoryRouter>));
    expect(host.querySelector('#decision-D-001 .decision-thread-line')?.textContent).toMatch(new RegExp(`^${text} about this decision`));
  });
});
