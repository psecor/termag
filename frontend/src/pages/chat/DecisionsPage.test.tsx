// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Link, Route, Routes } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { decisionsApi } from '../../services/api';

vi.mock('../../services/api', () => ({
  decisionsApi: { project: vi.fn().mockResolvedValue({ space: 'space', entries: [
    { id: 'D-001', title: 'Agent choice', status: 'open', decidedBy: 'agent', decidedByModel: 'opus 5.5', reversible: 'yes', logged: '2026-12-08T10:00:00Z', repo: 'example-org/termag', number: 2631 },
    { id: 'D-002', title: 'Person choice', status: 'open', decidedBy: 'person', reversible: 'yes', logged: '2026-12-08', repo: 'example-org/termag', number: 2631 },
  ] }) },
}));
vi.mock('./simpleData', () => ({
  useSimpleData: () => ({ userProjects: { list: [{ id: 'p1', name: 'Project' }] } }),
  useSimpleDataIfAny: () => null,
}));

import { DecisionsPage } from './DecisionsPage';

it('shows optional model metadata in the All-decisions list', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={['/projects/p1/decisions']}><Routes><Route path="/projects/:projectId/decisions" element={<DecisionsPage />} /></Routes></MemoryRouter>));
  expect(host.textContent).toContain('agent (opus 5.5)');
  expect(host.textContent).toContain('person');
  expect(host.textContent).not.toContain('person (');
  // The PR and logged cells fit their columns: the PR ellipsizes with its full name as a title, the time shows its date.
  const row = host.querySelector('.decision-list-row')!;
  expect(row.querySelector('.decision-list-pr')?.getAttribute('title')).toBe('example-org/termag#2631');
  expect(row.querySelector('time')?.textContent).toBe('2026-12-08');
  expect(row.querySelector('time')?.getAttribute('dateTime')).toBe('2026-12-08T10:00:00Z');
  await act(async () => root.unmount());
  host.remove();
});

it('clears stale entries and errors when the project changes', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const project = vi.mocked(decisionsApi.project);
  project.mockResolvedValueOnce({ space: 'space', entries: [{ id: 'D-001', title: 'Old project', status: 'open', decidedBy: 'agent', reversible: 'yes', affects: 'file.ts', context: 'Context', options: ['One'], choice: 'One', ifOverridden: 'Change', logged: '2026-12-08', repo: 'example-org/termag', number: 2631 }] });
  project.mockRejectedValueOnce(new Error('missing'));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={['/projects/p1/decisions']}><Link id="next-project" to="/projects/p2/decisions">Next</Link><Link id="first-project" to="/projects/p1/decisions">First</Link><Routes><Route path="/projects/:projectId/decisions" element={<DecisionsPage />} /></Routes></MemoryRouter>));
  expect(host.textContent).toContain('Old project');
  await act(async () => { (host.querySelector('#next-project')! as HTMLElement).click(); });
  expect(host.textContent).not.toContain('Old project');
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  project.mockResolvedValueOnce({ space: 'space', entries: [] });
  await act(async () => { (host.querySelector('#first-project')! as HTMLElement).click(); });
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await act(async () => root.unmount());
  host.remove();
});
