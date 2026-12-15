// @vitest-environment jsdom
// Where it lives: an automation's project and where its notes are kept, under automations-rework-enabled.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draftBody, draftChanges, draftFrom, emptyDraft, type AutomationDraft } from '../utils/automationDraft';

const flags = vi.hoisted(() => ({ on: {} as Record<string, boolean> }));
vi.mock('../flags', async importOriginal => ({
  ...(await importOriginal<typeof import('../flags')>()),
  useFlag: (key: string, fallback: boolean) => (key in flags.on ? flags.on[key] : fallback),
}));
vi.mock('../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/api')>()),
  automationsApi: { preview: vi.fn(async () => ({ next: [], tooFrequent: null, keepsBoxUpMinutesPerDay: null, minGapMinutes: 1440 })) },
  spacesApi: { list: vi.fn(async () => ({ spaces: [] })) },
}));

const auth = vi.hoisted(() => ({ myFilesOnBoxes: true as boolean | undefined }));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { myFilesOnBoxes: auth.myFilesOnBoxes } }) }));

import { AutomationFields, notesWords } from './AutomationFields';

let root: Root;
let host: HTMLDivElement;
let draft: AutomationDraft;
async function render(projectName: string | null | undefined) {
  await act(async () => root.render(<AutomationFields draft={draft} onChange={d => { draft = d; }} projectName={projectName} />));
}
const notes = () => host.querySelector<HTMLSelectElement>('select#af-notes');

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  draft = emptyDraft();
  flags.on = { 'automations-rework-enabled': true };
  auth.myFilesOnBoxes = true;
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('Where it lives', () => {
  it("offers Project files, My files and only on the box for an automation with a project, its project's files first", async () => {
    await render('termag');
    expect(host.querySelector('.af-where')?.textContent).toContain('Project termag');
    expect([...notes()!.options].map(o => o.textContent)).toEqual(['Project files', 'My files', 'Only on the box']);
    expect(notes()!.value).toBe('project');
    // The old space mirror is gone from Run settings.
    expect(host.textContent).not.toContain('Mirror notes to a space');
  });

  it('offers My files and only on the box for a projectless one, My files first', async () => {
    await render(null);
    expect(host.querySelector('.af-where')?.textContent).toContain('No project');
    expect([...notes()!.options].map(o => o.value)).toEqual(['mine', 'box']);
  });

  it("leaves out My files while it's off the person's boxes, and keeps a projectless one's notes on the box then", async () => {
    auth.myFilesOnBoxes = false;
    await render(null);
    expect([...notes()!.options].map(o => o.value)).toEqual(['box']);
    expect(notes()!.value).toBe('box');
    // A saved choice of My files still shows, so the select says what it is.
    draft = { ...emptyDraft(), notes: 'mine' };
    await render('termag');
    expect([...notes()!.options].map(o => o.value)).toEqual(['project', 'mine', 'box']);
  });

  it('is absent without the flag, or from a form that cannot say the project, which keep the space mirror', async () => {
    flags.on = {};
    await render('termag');
    expect(host.querySelector('.af-where')).toBeNull();
    expect(host.textContent).toContain('Mirror notes to a space');
    flags.on = { 'automations-rework-enabled': true };
    await render(undefined);
    expect(host.querySelector('.af-where')).toBeNull();
  });

  it('sends the choice, never a space picked before the rework, and only a changed one on a save', () => {
    expect(draftBody({ ...emptyDraft(), notes: 'box' })).toMatchObject({ notes: 'box' });
    expect(draftBody({ ...emptyDraft(), notes: 'space', spaceName: 'team' })).not.toHaveProperty('notes');
    const source = { schedule: '0 9 * * 1-5', timezone: 'UTC', prompt: 'p', tier: 'full', prOnChange: true, wakeBox: true, maxRunMinutes: 60, keepRuns: 20, enabled: true, notes: 'project' as const };
    const original = draftFrom(source, { notes: true });
    expect(draftChanges(original, original)).toEqual({});
    // Lab's editor picks the space by name, so its draft carries no choice and its save never sends one.
    expect(draftFrom(source)).not.toHaveProperty('notes');
    expect(draftBody({ ...draftFrom({ ...source, spaceName: 'team' }), spaceName: 'other' })).not.toHaveProperty('notes');
    expect(draftChanges(original, { ...original, notes: 'mine' })).toEqual({ notes: 'mine' });
    expect(notesWords('box')).toContain('stay on the box');
  });
});
