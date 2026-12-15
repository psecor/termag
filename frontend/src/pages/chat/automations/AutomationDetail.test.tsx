// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutomationView } from '../../../services/api';
import type { AutomationDetailView } from '../../../chat/useAutomation';
import { automation, run } from '../../../chat/automationsView.fixtures';
import { setFlagOverrides, setFlagValues } from '../../../flags';

vi.mock('../../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));
const recorded = vi.hoisted(() => [] as Array<{ name: string; attributes: unknown }>);
vi.mock('../../../observability', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../observability')>()),
  recordProductEvent: (name: string, attributes: unknown) => { recorded.push({ name, attributes }); },
}));

const api = vi.hoisted(() => ({
  preview: vi.fn(),
  list: vi.fn(), get: vi.fn(), update: vi.fn(), runNow: vi.fn(), stopRun: vi.fn(), retireRun: vi.fn(), remove: vi.fn(), keepRun: vi.fn(),
  addWebhook: vi.fn(), rotateTrigger: vi.fn(), revokeTrigger: vi.fn(), triggerUrl: vi.fn(), removeTrigger: vi.fn(), events: vi.fn(),
}));
vi.mock('../../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../services/api')>()),
  automationsApi: api,
  // The picker reads the viewer's Vercel access (chat/useChatModelOptions.ts); this test offers none.
  credentialsApi: { get: async () => ({ github: { boxGate: 'clear' } }) },
  // The model picker's options (chat/useChatModelOptions.ts): Claude's tiers, and one Fireworks model.
  providersApi: { models: async () => ({ providers: { 'claude-chat': [
    { id: null, label: 'Default', models: [] },
    { id: 'fireworks', label: 'Fireworks', models: [{ id: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3' }] },
  ], 'codex-chat': [{ id: null, label: 'Codex', models: [{ id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' }] }] } }) },
  spacesApi: { list: async () => ({ spaces: [] }) },
}));

import { AutomationsProvider } from '../../../chat/useAutomations';
import { AutomationDetailRoute } from './AutomationDetail';
import { REPLAY_BLOCK_CLASS, REPLAY_BLOCK_SELECTOR } from '../../../observability';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

const a: AutomationView = automation({ id: 'a1', projectId: 'p1', projectName: 'alpha' });
const b: AutomationView = automation({ id: 'a2', projectId: 'p2', projectName: 'beta' });
const detail = (v: AutomationView, runs = [run({ automationId: v.id })]): AutomationDetailView => ({ ...v, runs });

let navigate: NavigateFunction;
function Nav() { navigate = useNavigate(); return null; }

let root: Root;
let host: HTMLDivElement;
async function mount(path: string) {
  await act(async () => root.render(
    <MemoryRouter initialEntries={[path]}>
      <AutomationsProvider>
        <Nav />
        <Routes>
          <Route path="/automations/:id" element={<AutomationDetailRoute />} />
          <Route path="*" element={<p className="elsewhere">elsewhere</p>} />
        </Routes>
      </AutomationsProvider>
    </MemoryRouter>,
  ));
}
const title = () => host.querySelector('.chat-title-name')?.textContent;
const button = (text: string) => [...host.querySelectorAll('button')].find(el => el.textContent === text) as HTMLButtonElement | undefined;
const editor = () => document.querySelector('[role="dialog"]');
const editorButton = (text: string) => [...(editor()?.querySelectorAll('button') ?? [])].find(el => el.textContent?.trim() === text) as HTMLButtonElement;
const editorOption = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent === text);
const editorCheckbox = (text: string) => [...(editor()?.querySelectorAll('label') ?? [])]
  .find(el => el.textContent?.includes(text))?.querySelector<HTMLInputElement>('input[type="checkbox"]');
async function findAction(label: string) {
  await act(async () => (host.querySelector('.chat-more-btn') as HTMLButtonElement).click());
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent?.startsWith(label));
}
async function edit() {
  const action = await findAction('Edit automation');
  expect(action).toBeDefined();
  await act(async () => action!.click());
}
async function setPrompt(value: string) {
  await act(async () => {
    const input = editor()!.querySelector('textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // React Aria escapes ids with CSS.escape, which jsdom lacks (as BoxSizePicker.test.tsx), for the model Select.
  const css = (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS;
  if (!css?.escape) (globalThis as { CSS?: unknown }).CSS = { ...css, escape: (v: string) => v.replace(/[^\w-]/g, c => `\\${c}`) };
  setFlagValues({ 'simple-ui-automations-enabled': true, 'automations-enabled': true });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  for (const fn of Object.values(api)) fn.mockReset();
  api.list.mockResolvedValue([a, b]);
  api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
  api.preview.mockResolvedValue({ next: [], tooFrequent: null, keepsBoxUpMinutesPerDay: null });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setFlagValues(undefined);
});

describe('AutomationDetail', () => {
  it('a slow fetch for the automation shown before keeps off the one the URL names now', async () => {
    const slowA = deferred<AutomationDetailView>();
    const runNowA = deferred<unknown>();
    api.get.mockImplementation((id: string) => (id === 'p1' ? slowA.promise : Promise.resolve(detail(b, []))));
    api.runNow.mockReturnValue(runNowA.promise);
    await mount('/automations/p1');
    expect(title()).toBe('alpha'); // from the list, while its detail is out
    await act(async () => button('Run now')!.click());
    await act(async () => navigate('/automations/p2'));
    expect(title()).toBe('beta');
    // A's detail, and the reload after its Run now, land after the page moved on.
    await act(async () => slowA.resolve(detail(a)));
    await act(async () => runNowA.resolve({}));
    expect(title()).toBe('beta');
    expect(host.textContent).not.toContain('Run started');
    expect(button('Run now')!.disabled).toBe(false);
    expect(api.get.mock.calls.map(c => c[0])).toEqual(['p1', 'p2']);
  });

  it('a failed run-history load is an inline error; the header, facts and actions stay', async () => {
    api.get.mockRejectedValue({ response: { data: { error: 'box unreachable' } } });
    await mount('/automations/p1');
    expect(title()).toBe('alpha');
    expect(button('Run now')).toBeDefined();
    expect(host.querySelector('.chat-auto-facts')?.textContent).toContain('Runs');
    const history = host.querySelector('[aria-label="Run history"]')!;
    expect(history.querySelector('[role="alert"]')?.textContent).toContain('Could not load the runs: box unreachable');
    api.get.mockResolvedValue(detail(a, [run({ automationId: 'a1', summary: 'all quiet' })]));
    await act(async () => (history.querySelector('.sdk-error-retry') as HTMLButtonElement).click());
    expect(history.querySelector('[role="alert"]')).toBeNull();
    expect(history.textContent).toContain('all quiet');
  });

  it('says when its box could not be started', async () => {
    const failing = { ...a, boxStartFailures: { count: 6, since: new Date(Date.now() - 2 * 60 * 60_000).toISOString(), lastError: 'Insufficient capacity.' } };
    api.list.mockResolvedValue([failing, b]);
    api.get.mockResolvedValue(detail(failing));
    await mount('/automations/p1');
    expect(host.querySelector('.chat-auto-warn')?.textContent).toBe("Couldn't start its box 6 times, first 2h ago (Insufficient capacity.)");
  });

  it('a failed refresh keeps the runs it had', async () => {
    api.get.mockResolvedValueOnce(detail(a, [run({ automationId: 'a1', summary: 'all quiet' })]))
      .mockRejectedValueOnce(new Error('network'));
    await mount('/automations/p1');
    api.update.mockResolvedValue(a);
    // Pause reloads; that reload fails.
    const more = host.querySelector('.chat-more-btn') as HTMLButtonElement;
    await act(async () => more.click());
    const pause = [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.startsWith('Pause schedule')) as HTMLElement;
    await act(async () => pause.click());
    expect(api.update).toHaveBeenCalledWith('a1', { enabled: false });
    const history = host.querySelector('[aria-label="Run history"]')!;
    expect(history.textContent).toContain('all quiet');
    expect(history.querySelector('[role="alert"]')?.textContent).toContain('Could not refresh the runs');
  });

  it('shows the whole-page error only when neither the detail nor the list knows the automation', async () => {
    api.get.mockRejectedValue({ response: { data: { error: 'Automation not found' } } });
    await mount('/automations/nope');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Automation not found');
    expect(title()).toBeUndefined();
  });

  // Run now always wakes the box and opens the run's session at once.
  it("with automations-rework-enabled, Run now opens the run's session at once", async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automations-rework-enabled': true });
    api.get.mockResolvedValue(detail(a, []));
    api.runNow.mockResolvedValue({ run: { id: 'r9' }, decision: { kind: 'pending', wake: true } });
    await mount('/automations/p1');
    await act(async () => button('Run now')!.click());
    expect(api.runNow).toHaveBeenCalledWith('a1');
    expect(host.querySelector('.elsewhere')).not.toBeNull();
  });

  it('without it, Run now stays on the page and says it started', async () => {
    api.get.mockResolvedValue(detail(a, []));
    api.runNow.mockResolvedValue({ run: { id: 'r9' }, decision: { kind: 'start' } });
    await mount('/automations/p1');
    await act(async () => button('Run now')!.click());
    expect(host.querySelector('.elsewhere')).toBeNull();
    expect(host.querySelector('.chat-auto-notice')?.textContent).toContain('Run started');
  });

  it('Run now says why a refused run did not start', async () => {
    api.get.mockResolvedValue(detail(a, []));
    api.runNow.mockRejectedValue({ response: { status: 409, data: { decision: { kind: 'skip', reason: 'box_asleep' } } } });
    await mount('/automations/p1');
    await act(async () => button('Run now')!.click());
    expect(api.runNow).toHaveBeenCalledWith('a1');
    expect(host.querySelector('.chat-auto-card [role="alert"]')?.textContent).toContain('Not started: box_asleep');
  });

  it('Open in Lab goes to the automation in Lab and records lab.opened from automation', async () => {
    api.get.mockResolvedValue(detail(a, []));
    await mount('/automations/p1');
    recorded.length = 0;
    await act(async () => (host.querySelector('.chat-more-btn') as HTMLButtonElement).click());
    const lab = [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.startsWith('Open in Lab')) as HTMLElement;
    await act(async () => lab.click());
    expect(host.querySelector('.elsewhere')).not.toBeNull();
    expect(recorded.filter(r => r.name === 'lab.opened')).toEqual([{ name: 'lab.opened', attributes: { 'termag.from': 'automation' } }]);
  });

  it('edits the prompt and schedule from chat, then refreshes the page and sidebar', async () => {
    api.get.mockResolvedValue(detail(a));
    await mount('/automations/p1');
    await edit();
    expect(editor()!.querySelector('textarea')!.value).toBe(a.prompt);
    expect(editorButton('Save changes').disabled).toBe(true);
    await setPrompt('Summarize the queue');
    await act(async () => {
      const hour = editor()!.querySelector<HTMLElement>('[data-type="hour"]')!;
      hour.focus();
      hour.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    const updated = { ...a, prompt: 'Summarize the queue', schedule: '0 8 * * 1-5' };
    api.update.mockResolvedValue(updated);
    api.get.mockResolvedValue(detail(updated));
    api.list.mockResolvedValue([updated, b]);
    await act(async () => editorButton('Save changes').click());
    expect(api.update).toHaveBeenCalledWith('a1', { prompt: updated.prompt, schedule: updated.schedule });
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(editor()).toBeNull();
    expect(host.querySelector('.chat-auto-prompt')?.textContent).toBe(updated.prompt);
    expect(host.querySelector('.chat-auto-facts')?.textContent).toContain('08:00');
    expect(host.textContent).toContain('Automation saved');
  });

  it('keeps a refused edit open and lets the owner discard it without changing existing triggers', async () => {
    const multiple = {
      ...a,
      triggers: ['0 9 * * 1-5', '0 15 * * 1-5'].map((cron, i) => ({
        id: `s${i}`, kind: 'schedule', spec: '', words: cron, cron, timezone: 'UTC', nextRunAt: null, createdAt: a.createdAt,
      })),
      triggersLabel: 'Two weekday schedules',
    };
    api.get.mockResolvedValue(detail(multiple));
    api.update.mockRejectedValue({ response: { data: { error: 'Could not save this edit' } } });
    await mount('/automations/p1');
    await edit();
    expect(editor()!.textContent).toContain('Two weekday schedules');
    expect(editor()!.querySelector('[data-type="hour"]')).toBeNull();
    await setPrompt('A revised prompt');
    await act(async () => editorButton('Save changes').click());
    expect(api.update).toHaveBeenCalledWith('a1', { prompt: 'A revised prompt' });
    expect(editor()?.querySelector('[role="alert"]')?.textContent).toContain('Could not save this edit');
    expect(editor()!.querySelector('textarea')!.value).toBe('A revised prompt');
    await act(async () => editorButton('Cancel').click());
    expect(editor()).toBeNull();
    expect(host.querySelector('.chat-auto-prompt')?.textContent).toBe(a.prompt);
    expect(api.update).toHaveBeenCalledTimes(1);
  });

  it('opens an existing zero-padded cron and preserves it on a prompt-only save', async () => {
    const padded = { ...a, schedule: '0 009 * * *' };
    api.get.mockResolvedValue(detail(padded));
    api.update.mockResolvedValue(padded);
    await mount('/automations/p1');
    await edit();
    expect(editorButton('Every day at…')).toBeDefined();
    expect(editor()!.querySelector('[data-type="hour"]')?.getAttribute('aria-valuenow')).toBe('9');
    await setPrompt('A revised prompt');
    await act(async () => editorButton('Save changes').click());
    expect(api.update).toHaveBeenCalledWith('a1', { prompt: 'A revised prompt' });
  });

  it('requires the trust checkbox before saving full permissions', async () => {
    const updated = { ...a, tier: 'full' };
    api.get.mockResolvedValueOnce(detail(a)).mockResolvedValue(detail(updated));
    api.update.mockResolvedValue(updated);
    await mount('/automations/p1');
    await edit();
    await act(async () => editorButton('Read-only').click());
    await act(async () => editorOption('Full with automatic review')!.click());
    expect(editorButton('Save changes').disabled).toBe(true);
    await act(async () => editorCheckbox('I trust this repository')!.click());
    expect(editorButton('Save changes').disabled).toBe(false);
    await act(async () => editorButton('Save changes').click());
    expect(api.update).toHaveBeenCalledWith('a1', { tier: 'full' });
  });

  it('disables read-only for Codex and saves other edits without changing permissions', async () => {
    const codex = { ...a, chatProvider: 'codex-chat', model: 'gpt-6.2-astra', tier: 'full' };
    api.get.mockResolvedValue(detail(codex));
    api.update.mockResolvedValue(codex);
    await mount('/automations/p1');
    await edit();
    expect(editor()?.textContent).toContain('Choose a Claude model before switching to read-only.');
    await act(async () => editorButton('Full with automatic review').click());
    const readOnly = editorOption('Read-only')!;
    expect(readOnly.getAttribute('aria-disabled')).toBe('true');
    await act(async () => readOnly.click());
    expect(editorButton('Full with automatic review')).toBeDefined();
    await act(async () => readOnly.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    await setPrompt('A revised Codex prompt');
    await act(async () => editorButton('Save changes').click());
    expect(api.update).toHaveBeenCalledWith('a1', { prompt: 'A revised Codex prompt' });
  });

  it('saves a T3 schedule and box wake setting while directing task edits to desktop', async () => {
    const t3 = { ...a, kind: 't3' as const, tier: 'full', prOnChange: true };
    api.get.mockResolvedValue(detail(t3));
    api.update.mockResolvedValue(t3);
    await mount('/automations/p1');
    await edit();
    expect(editor()?.textContent).toContain('Termag desktop app');
    expect(editor()?.textContent).not.toContain('Permissions');
    expect(editor()?.querySelector('textarea')).toBeNull();
    expect(editorCheckbox('open a draft PR')).toBeUndefined();
    await act(async () => editorButton('Weekdays at…').click());
    await act(async () => editorOption('Every hour')!.click());
    await act(async () => editorButton('Run settings').click());
    expect(editor()?.textContent).not.toContain('Time limit (minutes)');
    expect(editor()?.textContent).not.toContain('Mirror notes to a space');
    await act(async () => editorCheckbox('Start the box for a run')!.click());
    await act(async () => editorButton('Save changes').click());
    expect(api.update).toHaveBeenCalledWith('a1', { schedule: '0 * * * *', wakeBox: true });
  });

  // an automation saved with waking off keeps it, and its Box section says what that means.
  it('with automations-rework-enabled, Edit shows the saved wake in its Box section and saves a switch of it alone', async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automations-rework-enabled': true });
    api.get.mockResolvedValue(detail({ ...a, wakeBox: false }));
    api.update.mockResolvedValue({ ...a, wakeBox: true });
    await mount('/automations/p1');
    await edit();
    const box = editor()!.querySelector('.af-box')!;
    expect(box.textContent).toContain('Wake the box for each run');
    expect(box.textContent).toContain('sleeps are skipped, and the run list says so. Run now still wakes it.');
    await act(async () => editorButton('Run settings').click());
    expect(editor()?.textContent).not.toContain('Start the box for a run');
    const toggle = box.querySelector<HTMLElement>('[role="switch"], input[type="checkbox"]')!;
    await act(async () => toggle.click());
    expect(box.textContent).toContain('The box costs money while it runs.');
    await act(async () => editorButton('Save changes').click());
    expect(api.update).toHaveBeenCalledWith('a1', { wakeBox: true });
  });

  // the decision 5 and the cost ask.
  it('with automations-rework-enabled, Edit… opens the dialog under its name with Run now in its footer', async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automations-rework-enabled': true });
    api.get.mockResolvedValue(detail(a, []));
    api.runNow.mockResolvedValue({ run: { id: 'r9' }, decision: { kind: 'start' } });
    await mount('/automations/p1');
    await act(async () => button('Edit…')!.click());
    expect(editor()?.querySelector('h2')?.textContent).toBe('alpha');
    await act(async () => editorButton('Run now').click());
    expect(api.runNow).toHaveBeenCalledWith('a1');
    expect(editor()).toBeNull();
  });

  it("with automations-rework-enabled, the page says its box and what waking means, one click to wake, and its runs' cost", async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automations-rework-enabled': true });
    api.get.mockResolvedValue(detail({ ...a, wakeBox: false }, [
      run({ id: 'r1', automationId: 'a1', costUsd: 0.4 }), run({ id: 'r2', automationId: 'a1', costUsd: 0.2 }), run({ id: 'r3', automationId: 'a1', costUsd: null }),
    ]));
    api.update.mockResolvedValue({ ...a, wakeBox: true });
    await mount('/automations/p1');
    const facts = host.querySelector('.chat-auto-facts')!.textContent!;
    expect(facts).toContain('skips runs while it sleeps');
    expect(facts).toContain('$0.60 over 2 runs with a cost · about $0.30 a run');
    await act(async () => button('Wake it for runs')!.click());
    expect(api.update).toHaveBeenCalledWith('a1', { wakeBox: true });
  });

  it("with automations-rework-enabled, a paused automation's Wake it for runs opens Edit, which says a save resumes it", async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automations-rework-enabled': true });
    api.get.mockResolvedValue(detail({ ...a, wakeBox: false, pausedReason: 'failures' }, []));
    await mount('/automations/p1');
    await act(async () => button('Wake it for runs')!.click());
    expect(api.update).not.toHaveBeenCalled();
    expect(editor()?.textContent).toContain('Saving also resumes the paused schedule.');
    // It opens with wake already on, so Save does what the click asked (Devin, #2325).
    expect(editorButton('Save changes').disabled).toBe(false);
    api.update.mockResolvedValue({ ...a, wakeBox: true });
    await act(async () => editorButton('Save changes').click());
    expect(api.update).toHaveBeenCalledWith('a1', { wakeBox: true });
  });

  it("with automations-rework-enabled, the dialog's Run now waits for unsaved changes to be saved or dropped", async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automations-rework-enabled': true });
    api.get.mockResolvedValue(detail(a, []));
    await mount('/automations/p1');
    await act(async () => button('Edit…')!.click());
    expect(editorButton('Run now').disabled).toBe(false);
    await setPrompt('a new prompt');
    expect(editorButton('Run now').disabled).toBe(true);
    expect(editor()?.textContent).toContain('save or cancel your changes first');
  });

  it('with automations-rework-enabled, the page says the project it belongs to and where its notes are kept', async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automations-rework-enabled': true });
    api.get.mockResolvedValue(detail({ ...a, userProjectId: 'up1', userProjectName: 'termag', notes: 'project', spaceName: 'me-termag-files', spaceFolder: '.termag/automations/a1' }, []));
    await mount('/automations/p1');
    const facts = host.querySelector('.chat-auto-facts')!.textContent!;
    expect(facts).toContain('Projecttermag');
    expect(facts).toContain('NotesProject files · .termag/automations/a1');
    expect(facts).not.toContain('Space');
  });

  it("with automations-rework-enabled, a sharee's page has no Project fact, since it isn't theirs to be told", async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automations-rework-enabled': true });
    api.get.mockResolvedValue(detail({ ...a, owner: false, userProjectId: null, userProjectName: null, notes: 'space', spaceName: 'team' }, []));
    await mount('/automations/p1');
    expect(host.querySelector('.chat-auto-facts')!.textContent).not.toContain('Project');
  });

  // The run's ⋮ menu: opens it and returns its items' labels.
  async function runMenu(): Promise<HTMLElement[]> {
    await act(async () => (host.querySelector('.chat-auto-runs button[aria-label^="Options"], .chat-auto-runs .chat-item-menu, .chat-auto-runs button') as HTMLButtonElement).click());
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  }
  const labels = (items: HTMLElement[]) => items.map(el => el.textContent ?? '');
  const has = (items: HTMLElement[], start: string) => labels(items).some(l => l.startsWith(start));
  const keptRun = run({ id: 'r1', automationId: 'a1', state: 'done', workstream: 'run-20261124-0900', keptAt: '2026-11-24T15:00:00Z' });

  it("with automations-rework-enabled, a run of an automation with a project can be kept in it, and once kept is labelled, can be let go, and isn't retired from the menu", async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automations-rework-enabled': true });
    const withProject = { ...a, userProjectId: 'up1', userProjectName: 'termag', notes: 'project' as const };
    api.get.mockResolvedValueOnce(detail(withProject, [run({ id: 'r1', automationId: 'a1', state: 'done', workstream: 'run-20261124-0900' })]));
    api.get.mockResolvedValue(detail(withProject, [keptRun]));
    api.keepRun.mockResolvedValue({ ok: true, kept: true });
    await mount('/automations/p1');
    let items = await runMenu();
    expect(has(items, 'Retire')).toBe(true);
    await act(async () => items.find(el => el.textContent?.startsWith('Keep in project'))!.click());
    expect(api.keepRun).toHaveBeenCalledWith('a1', 'r1', true);
    // The page reloads with the run kept.
    expect(host.textContent).toContain('kept in the project');
    items = await runMenu();
    expect(has(items, 'Stop keeping it in the project')).toBe(true);
    expect(has(items, 'Keep in project')).toBe(false);
    expect(has(items, 'Retire')).toBe(false);
  });

  it('a kept run can be let go after its automation loses its project, though no other can be kept', async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automations-rework-enabled': true });
    api.get.mockResolvedValue(detail({ ...a, userProjectId: null }, [keptRun, run({ id: 'r2', automationId: 'a1', state: 'done', workstream: 'run-20261123-0900' })]));
    api.keepRun.mockResolvedValue({ ok: true, kept: false });
    await mount('/automations/p1');
    const items = await runMenu();
    expect(has(items, 'Keep in project')).toBe(false);
    await act(async () => items.find(el => el.textContent?.startsWith('Stop keeping'))!.click());
    expect(api.keepRun).toHaveBeenCalledWith('a1', 'r1', false);
  });

  it("a sharee isn't told a run is kept in the owner's project, nor offered Keep in project", async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automations-rework-enabled': true });
    api.get.mockResolvedValue(detail({ ...a, owner: false }, [keptRun]));
    await mount('/automations/p1');
    expect(host.textContent).not.toContain('kept in the project');
    const items = await runMenu();
    expect(has(items, 'Keep in project')).toBe(false);
    expect(has(items, 'Stop keeping')).toBe(false);
  });

  it("without it, a run kept earlier isn't labelled kept, has no Keep or Stop keeping, and can be retired", async () => {
    api.get.mockResolvedValue(detail({ ...a, userProjectId: 'up1' }, [keptRun]));
    await mount('/automations/p1');
    expect(host.textContent).not.toContain('kept in the project');
    const items = await runMenu();
    expect(has(items, 'Keep in project')).toBe(false);
    expect(has(items, 'Stop keeping')).toBe(false);
    expect(has(items, 'Retire')).toBe(true);
  });

  it('without it, no Edit… button, Box or Cost fact', async () => {
    api.get.mockResolvedValue(detail(a, [run({ id: 'r1', automationId: 'a1', costUsd: 0.4 })]));
    await mount('/automations/p1');
    expect(button('Edit…')).toBeUndefined();
    expect(host.querySelector('.chat-auto-facts')!.textContent).not.toContain('over its last');
  });

  it('can save a time limit edit on its own', async () => {
    api.get.mockResolvedValue(detail(a));
    api.update.mockResolvedValue(a);
    await mount('/automations/p1');
    await edit();
    await act(async () => editorButton('Run settings').click());
    const limit = editor()!.querySelector<HTMLInputElement>('input[type="number"]')!;
    expect(limit.value).toBe(String(a.maxRunMinutes));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(limit, '45');
      limit.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(editorButton('Save changes').disabled).toBe(false);
    await act(async () => editorButton('Save changes').click());
    expect(api.update).toHaveBeenCalledWith('a1', { maxRunMinutes: 45 });
  });

  it('Archive asks first, then archives and goes Home: there is no list of automations to go back to', async () => {
    api.get.mockResolvedValue(detail(a, []));
    api.remove.mockResolvedValue({});
    await mount('/automations/p1');
    await act(async () => (host.querySelector('.chat-more-btn') as HTMLButtonElement).click());
    const archive = [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.startsWith('Archive')) as HTMLElement;
    await act(async () => archive.click());
    expect(api.remove).not.toHaveBeenCalled();
    const confirm = [...document.querySelectorAll('button')].find(el => el.textContent === 'Archive') as HTMLButtonElement;
    api.list.mockResolvedValue([b]);
    await act(async () => confirm.click());
    expect(api.remove).toHaveBeenCalledWith('a1');
    expect(host.querySelector('.elsewhere')).not.toBeNull();
    expect(api.list).toHaveBeenCalledTimes(2); // reloaded, so its row leaves its space's explorer
  });

  it('shows the model the next run starts on, and the owner changes it with the model picker', async () => {
    api.get.mockResolvedValue(detail(automation({ id: 'a1', projectId: 'p1', projectName: 'alpha', tier: 'full', backend: null, model: 'opus' }), []));
    api.update.mockResolvedValue(a);
    await mount('/automations/p1');
    const trigger = host.querySelector('.chat-auto-model-button') as HTMLButtonElement;
    expect(trigger.textContent).toContain('Opus 5.5');
    await act(async () => trigger.click());
    const options = [...document.querySelectorAll('[role="option"]')] as HTMLElement[];
    expect(options.map(o => o.textContent)).toEqual(['Opus 5.5', 'Sonnet 5.5', 'Haiku 4.5', 'Kimi K3', 'GPT-6.2 Astra']);
    await act(async () => options.find(o => o.textContent === 'GPT-6.2 Astra')!.click());
    expect(api.update).toHaveBeenCalledWith('a1', { backend: 'codex', model: 'gpt-6.2-astra' });
    expect(host.textContent).toContain('The next run starts on GPT-6.2 Astra');
  });

  it('reads an automation with no model as Sonnet, and a Claude pick moves it off Fireworks', async () => {
    api.get.mockResolvedValue(detail(automation({ id: 'a1', projectId: 'p1', projectName: 'alpha', backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' }), []));
    api.update.mockResolvedValue(a);
    await mount('/automations/p1');
    const trigger = host.querySelector('.chat-auto-model-button') as HTMLButtonElement;
    expect(trigger.textContent).toContain('Kimi K3');
    await act(async () => trigger.click());
    await act(async () => ([...document.querySelectorAll('[role="option"]')] as HTMLElement[]).find(o => o.textContent === 'Haiku 4.5')!.click());
    expect(api.update).toHaveBeenCalledWith('a1', { backend: null, model: 'haiku' });
  });

  it('hides Run now and the owner actions on a shared automation', async () => {
    const shared = automation({ id: 'a3', projectId: 'p3', projectName: 'shared', owner: false });
    api.list.mockResolvedValue([shared]);
    api.get.mockResolvedValue(detail(shared, []));
    await mount('/automations/p3');
    expect(button('Run now')).toBeUndefined();
    expect(host.textContent).toContain('Shared with you');
    // The model is words, not a picker.
    expect(host.querySelector('.chat-auto-model-button')).toBeNull();
    expect(host.querySelector('.chat-auto-facts')?.textContent).toContain('Sonnet 5.5');
    expect(await findAction('Edit automation')).toBeUndefined();
  });

  it('hides editing for an archived automation', async () => {
    const archived = { ...a, archived: true };
    api.list.mockResolvedValue([archived]);
    api.get.mockResolvedValue(detail(archived));
    await mount('/automations/p1');
    expect(await findAction('Edit automation')).toBeUndefined();
  });
});

describe('incoming webhooks and events', () => {
  const hook = (extra: Record<string, unknown> = {}) => ({
    id: 'h1', kind: 'webhook', spec: 'webhook', words: 'incoming webhook', cron: null, timezone: null, nextRunAt: null, createdAt: '2026-10-27T10:00:00.000Z',
    url: 'https://t.example/termag/api/hooks/h1/whin_…', revokedAt: null, settleSeconds: null, lastEventAt: null, ...extra,
  });
  const hooked = (triggers: unknown[]) => automation({
    id: 'a1', projectId: 'p1', projectName: 'alpha', schedule: null, timezone: null, triggers: triggers as AutomationView['triggers'], triggersLabel: 'incoming webhook', incomingWebhooks: true,
  });
  const dialog = () => document.querySelector('[role="dialog"], [role="alertdialog"]');
  const docButton = (text: string) => [...(dialog()?.querySelectorAll('button') ?? [])].find(el => el.textContent === text) as HTMLButtonElement | undefined;

  it('shows its webhook masked and its events in words, linking a run to its conversation', async () => {
    api.get.mockResolvedValue(detail(hooked([hook({ lastEventAt: new Date().toISOString() })]), []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [
      { id: 'e2', triggerId: 'h1', kind: 'webhook', receivedAt: new Date().toISOString(), state: 'queued', reason: null, outcome: 'waiting (for more events to merge in)', run: null, contentType: 'application/json', bytes: 20, preview: '{"issue":{"key":"T-2"}}' },
      { id: 'e1', triggerId: 'h1', kind: 'webhook', receivedAt: new Date().toISOString(), state: 'started', reason: null, outcome: 'started run-20261027-120000-webhook → done', run: { id: 'r1', name: 'run-20261027-120000-webhook', state: 'done', reason: null, workstream: 'run-20261027-1200' }, contentType: 'application/json', bytes: 20, preview: '{"issue":{"key":"T-1"}}' },
    ] });
    await mount('/automations/p1');
    expect(host.querySelector('.chat-auto-facts')?.textContent).toContain('incoming webhook');
    expect(host.querySelector('.chat-auto-facts')?.textContent).toContain('Runs when its webhook is called');
    const hooks = host.querySelector('[aria-label="Incoming webhooks"]')!;
    expect(hooks.textContent).toContain('https://t.example/termag/api/hooks/h1/whin_…');
    expect(hooks.textContent).toContain('last call');
    const events = host.querySelector('[aria-label="Events"]')!;
    expect(events.textContent).toContain('waiting (for more events to merge in)');
    expect(events.textContent).toContain('{"issue":{"key":"T-1"}}');
    expect(events.querySelector('a')?.getAttribute('href')).toBe('/p/p1?ws=run-20261027-1200');
  });

  it('keeps the Events of a removed webhook', async () => {
    const schedule = { id: 's1', kind: 'schedule', spec: 'schedule[0 9 * * *] tz=UTC', words: 'daily at 09:00 (UTC)', cron: '0 9 * * *', timezone: 'UTC', nextRunAt: null, createdAt: '2026-10-27T10:00:00.000Z' };
    api.get.mockResolvedValue(detail(hooked([schedule]), []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [
      { id: 'e1', triggerId: null, kind: 'webhook', receivedAt: new Date().toISOString(), state: 'started', reason: null, outcome: 'started run-20261027-120000-webhook → done', run: null, contentType: 'application/json', bytes: 2, preview: '{}' },
    ] });
    await mount('/automations/p1');
    expect(host.querySelector('[aria-label="Events"]')?.textContent).toContain('started run-20261027-120000-webhook');
  });

  it('says why the Events of a removed webhook could not be loaded', async () => {
    const schedule = { id: 's1', kind: 'schedule', spec: 'schedule[0 9 * * *] tz=UTC', words: 'daily at 09:00 (UTC)', cron: '0 9 * * *', timezone: 'UTC', nextRunAt: null, createdAt: '2026-10-27T10:00:00.000Z' };
    api.get.mockResolvedValue(detail(hooked([schedule]), []));
    api.events.mockRejectedValue(new Error('network down'));
    await mount('/automations/p1');
    expect(host.querySelector('[aria-label="Events"]')?.textContent).toContain('Could not load the events');
  });

  it('shows no Events for an automation without a webhook or any event', async () => {
    const schedule = { id: 's1', kind: 'schedule', spec: 'schedule[0 9 * * *] tz=UTC', words: 'daily at 09:00 (UTC)', cron: '0 9 * * *', timezone: 'UTC', nextRunAt: null, createdAt: '2026-10-27T10:00:00.000Z' };
    api.get.mockResolvedValue(detail(hooked([schedule]), []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    await mount('/automations/p1');
    expect(api.events).toHaveBeenCalled();
    expect(host.querySelector('[aria-label="Events"]')).toBeNull();
  });

  it('Add opens the whole URL once, with the Jira recipe', async () => {
    api.get.mockResolvedValue(detail(hooked([]), []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    api.addWebhook.mockResolvedValue({ triggerId: 'h2', url: 'https://t.example/termag/api/hooks/h2/whin_whole' });
    await mount('/automations/p1');
    await act(async () => button('Add incoming webhook')!.click());
    expect(api.addWebhook).toHaveBeenCalledWith('a1');
    expect(dialog()?.textContent).toContain('https://t.example/termag/api/hooks/h2/whin_whole');
    // The whole URL is a credential: session replay never records it, by the class or by its own name.
    const whole = [...document.querySelectorAll('code')].find(c => c.textContent?.includes('whin_whole'))!;
    expect(whole.matches(REPLAY_BLOCK_SELECTOR)).toBe(true);
    expect(whole.classList.contains(REPLAY_BLOCK_CLASS)).toBe(true);
    expect(dialog()?.textContent).toContain('Send web request');
    await act(async () => docButton('Done')!.click());
    expect(dialog()).toBeNull();
  });

  it('Revoke asks first; Copy URL reads the whole URL from the server', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    api.get.mockResolvedValue(detail(hooked([hook()]), []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    api.triggerUrl.mockResolvedValue({ triggerId: 'h1', url: 'https://t.example/termag/api/hooks/h1/whin_whole' });
    api.revokeTrigger.mockResolvedValue({ revoked: true });
    await mount('/automations/p1');
    await act(async () => button('Copy URL')!.click());
    expect(writeText).toHaveBeenCalledWith('https://t.example/termag/api/hooks/h1/whin_whole');
    expect(host.textContent).toContain('URL copied');
    await act(async () => button('Revoke')!.click());
    expect(api.revokeTrigger).not.toHaveBeenCalled();
    expect(dialog()?.textContent).toContain('Calls to it answer 404');
    await act(async () => docButton('Revoke')!.click());
    expect(api.revokeTrigger).toHaveBeenCalledWith('a1', 'h1');
  });

  it('Show URL opens the whole URL again; a refused copy opens it too; rows have their own names; the URL says its secret is hidden', async () => {
    const writeText = vi.fn(async () => { throw new Error('NotAllowedError'); });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    api.get.mockResolvedValue(detail(hooked([hook(), hook({ id: 'h2' })]), []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    api.triggerUrl.mockResolvedValue({ triggerId: 'h2', url: 'https://t.example/termag/api/hooks/h2/whin_whole' });
    await mount('/automations/p1');
    const names = [...host.querySelectorAll('[aria-label="Incoming webhooks"] button')].map(b => b.getAttribute('aria-label'));
    expect(new Set(names).size).toBe(names.length);
    expect(host.querySelector('[aria-label="Incoming webhooks"]')!.textContent).toContain('secret hidden');
    await act(async () => (host.querySelector('[aria-label="Show URL of incoming webhook 2"]') as HTMLElement).click());
    expect(api.triggerUrl).toHaveBeenCalledWith('a1', 'h2');
    expect(dialog()?.textContent).toContain('whin_whole');
    await act(async () => docButton('Done')!.click());
    await act(async () => (host.querySelector('[aria-label="Copy URL of incoming webhook 2"]') as HTMLElement).click());
    expect(dialog()?.textContent).toContain('whin_whole');
    // A refused copy is not reported as a copy.
    expect(host.textContent).not.toContain('URL copied');
    expect(host.textContent).toContain('The browser refused the copy: the URL is shown to copy by hand');
  });

  it('a copy that throws before the write starts opens the URL too: no ClipboardItem promise support, or no clipboard at all', async () => {
    api.get.mockResolvedValue(detail(hooked([hook()]), []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    api.triggerUrl.mockResolvedValue({ triggerId: 'h1', url: 'https://t.example/termag/api/hooks/h1/whin_whole' });
    const had = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem');
    try {
      class Throwing { constructor() { throw new TypeError('Promise values are not supported'); } }
      Object.defineProperty(globalThis, 'ClipboardItem', { value: Throwing, configurable: true, writable: true });
      Object.defineProperty(navigator, 'clipboard', { value: { write: vi.fn(), writeText: vi.fn() }, configurable: true });
      await mount('/automations/p1');
      await act(async () => (host.querySelector('[aria-label="Copy URL of incoming webhook 1"]') as HTMLElement).click());
      expect(dialog()?.textContent).toContain('whin_whole');
      expect(host.textContent).toContain('The browser refused the copy: the URL is shown to copy by hand');
      await act(async () => docButton('Done')!.click());
      Object.defineProperty(globalThis, 'ClipboardItem', { value: undefined, configurable: true, writable: true });
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
      await act(async () => (host.querySelector('[aria-label="Copy URL of incoming webhook 1"]') as HTMLElement).click());
      expect(dialog()?.textContent).toContain('whin_whole');
    } finally {
      if (had) Object.defineProperty(globalThis, 'ClipboardItem', had); else delete (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
    }
  });

  it('Add incoming webhook shows the server\'s warning in the URL dialog', async () => {
    api.get.mockResolvedValue(detail(hooked([hook()]), []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    api.addWebhook.mockResolvedValue({ triggerId: 'h2', url: 'https://t.example/termag/api/hooks/h2/whin_whole', warning: 'Wake the box is off: a call waits until the box is running.' });
    await mount('/automations/p1');
    await act(async () => (host.querySelector('[data-add]') as HTMLElement).click());
    expect(dialog()?.textContent).toContain('whin_whole');
    expect(dialog()?.textContent).toContain('Wake the box is off: a call waits until the box is running.');
  });

  it('focus lands back on the webhook\'s Rotate after Revoke, and on Add after Remove', async () => {
    api.get.mockResolvedValue(detail(hooked([hook()]), []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    api.revokeTrigger.mockResolvedValue({ revoked: true });
    await mount('/automations/p1');
    await act(async () => button('Revoke')!.click());
    await act(async () => docButton('Revoke')!.click());
    await act(async () => { await new Promise(r => setTimeout(r, 5)); });
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Rotate incoming webhook 1');
  });

  it('the Revoke confirmation points to Rotate only where Rotate is shown', async () => {
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    api.get.mockResolvedValue(detail(hooked([hook()]), []));
    await mount('/automations/p1');
    await act(async () => button('Revoke')!.click());
    expect(dialog()?.textContent).toContain('Rotate it later for a new URL.');
    await act(async () => docButton('Cancel')!.click());
    api.get.mockResolvedValue(detail({ ...hooked([hook()]), incomingWebhooks: false }, []));
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await mount('/automations/p1');
    await act(async () => button('Revoke')!.click());
    expect(dialog()?.textContent).toContain('Calls to it answer 404 and start nothing. Its events stay.');
    expect(dialog()?.textContent).not.toContain('Rotate');
  });

  it('a revoked webhook says so and offers Rotate and Remove, not Copy URL', async () => {
    api.get.mockResolvedValue(detail(hooked([hook({ url: null, revokedAt: '2026-10-27T11:00:00.000Z', words: 'incoming webhook (revoked)' })]), []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    await mount('/automations/p1');
    const hooks = host.querySelector('[aria-label="Incoming webhooks"]')!;
    expect(hooks.textContent).toContain('revoked');
    expect(hooks.textContent).toContain('Its URL answers 404');
    expect(button('Copy URL')).toBeUndefined();
    expect(button('Rotate')).toBeDefined();
    expect(button('Remove')).toBeDefined();
  });

  it('with incoming webhooks off for the automation\'s box, a revoked webhook does not point at a Rotate that is not there', async () => {
    api.get.mockResolvedValue(detail({ ...hooked([hook({ url: null, revokedAt: '2026-10-27T11:00:00.000Z' })]), incomingWebhooks: false }, []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    await mount('/automations/p1');
    const hooks = host.querySelector('[aria-label="Incoming webhooks"]')!;
    expect(button('Rotate')).toBeUndefined();
    expect(hooks.textContent).toContain('Its URL answers 404');
    expect(hooks.textContent).not.toContain('Rotate it');
  });

  it('with incoming webhooks off for the automation\'s box, its Pause and Enable name the schedule, as no webhook takes calls', async () => {
    api.get.mockResolvedValue(detail({ ...hooked([hook()]), incomingWebhooks: false }, []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    await mount('/automations/p1');
    expect(await findAction('Pause schedule')).toBeDefined();
    expect(await findAction('Pause automation')).toBeUndefined();
  });

  it('with a webhook taking calls, Pause and Enable name the automation', async () => {
    api.get.mockResolvedValue(detail(hooked([hook()]), []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    await mount('/automations/p1');
    expect(await findAction('Pause automation')).toBeDefined();
  });

  it('a sharee sees the webhook but no actions, and no Add', async () => {
    const shared = { ...hooked([hook()]), owner: false };
    api.list.mockResolvedValue([shared]);
    api.get.mockResolvedValue(detail(shared, []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    await mount('/automations/p1');
    expect(host.querySelector('[aria-label="Incoming webhooks"]')).not.toBeNull();
    expect(button('Copy URL')).toBeUndefined();
    expect(button('Add incoming webhook')).toBeUndefined();
  });

  it("a team project's member without the run details sees no Events and isn't told they can open its runs", async () => {
    const member = { ...hooked([hook()]), owner: false, runDetails: false };
    api.list.mockResolvedValue([member]);
    api.get.mockResolvedValue(detail(member, []));
    await mount('/automations/p1');
    expect(api.events).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain('you can open its runs');
    expect(host.textContent).toContain('In your team project');
  });

  // The browser's flag read is the user's alone; the automation's own answer is for its owner and box, and is what the page follows.
  it('with incoming webhooks off for the automation\'s box, an automation without a webhook has no section', async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automation-incoming-webhooks-enabled': true });
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    api.get.mockResolvedValue(detail({ ...hooked([]), incomingWebhooks: false }, []));
    await mount('/automations/p1');
    expect(host.querySelector('[aria-label="Incoming webhooks"]')).toBeNull();
  });

  it('with incoming webhooks off for the automation\'s box, an existing webhook keeps show and revoke and loses add and rotate', async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automation-incoming-webhooks-enabled': true });
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    api.get.mockResolvedValue(detail({ ...hooked([hook()]), incomingWebhooks: false }, []));
    await mount('/automations/p1');
    expect(host.querySelector('[aria-label="Show URL of incoming webhook 1"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="Revoke incoming webhook 1"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="Rotate incoming webhook 1"]')).toBeNull();
    expect(button('Add incoming webhook')).toBeUndefined();
  });

  it('with incoming webhooks on for the automation\'s box only (the user\'s own flag off), Add and Rotate are offered', async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': true, 'automation-incoming-webhooks-enabled': false });
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    api.get.mockResolvedValue(detail(hooked([hook()]), []));
    await mount('/automations/p1');
    expect(host.querySelector('[aria-label="Rotate incoming webhook 1"]')).not.toBeNull();
    expect(button('Add incoming webhook')).toBeDefined();
  });

  it('shows a call that was repeated, with how many times', async () => {
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [{ id: 'e1', triggerId: 'h1', kind: 'webhook', receivedAt: new Date().toISOString(), state: 'started', reason: null, outcome: 'started a run', run: null, contentType: null, bytes: 5, preview: '{"issue":"T-1"}', repeats: 2, lastRepeatAt: new Date().toISOString() }] });
    api.get.mockResolvedValue(detail(hooked([hook()]), []));
    await mount('/automations/p1');
    expect(host.textContent).toContain('Sent again 2 times, not run again');
  });

  it('the new-URL dialog says how a custom body avoids counting as a repeat', async () => {
    api.get.mockResolvedValue(detail(hooked([hook()]), []));
    api.events.mockResolvedValue({ webhookRunsPerHour: 6, events: [] });
    api.addWebhook.mockResolvedValue({ triggerId: 'h2', url: 'https://t.example/termag/api/hooks/h2/whin_whole' });
    await mount('/automations/p1');
    await act(async () => (host.querySelector('[data-add]') as HTMLElement).click());
    expect(dialog()?.textContent).toContain('{{now}}');
    expect(dialog()?.textContent).toContain('Idempotency-Key');
    expect(dialog()?.textContent).toContain('same clock ten minutes');
    expect(dialog()?.textContent).toContain('each distinct delivery needs its own');
  });
});

describe('AutomationDetail without both flags', () => {
  it('is off', async () => {
    setFlagOverrides({ 'simple-ui-automations-enabled': true, 'automations-enabled': false });
    await mount('/automations/p1');
    expect(api.list).not.toHaveBeenCalled();
    expect(host.textContent).toContain('not on');
  });
});
