// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../types';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  send: vi.fn(),
  models: vi.fn(),
  prices: vi.fn(),
  vercelPerformance: vi.fn(),
  noBoxes: [] as unknown[],
}));

vi.mock('../../flags', async importOriginal => {
  const actual = await importOriginal<typeof import('../../flags')>();
  return { ...actual, useFlag: <T,>(_key: string, fallback: T) => fallback };
});

vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  chatApi: { history: mocks.history, send: mocks.send, reclaim: vi.fn(), interrupt: vi.fn(), openInTerminal: vi.fn(), trust: vi.fn() },
  providersApi: { models: mocks.models, vercelPerformance: mocks.vercelPerformance },
  usageSpendApi: { prices: mocks.prices },
  activityApi: { heartbeat: () => Promise.resolve() },
  visitsApi: { record: () => Promise.resolve() },
}));
vi.mock('../../contexts/ProjectContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../contexts/ProjectContext')>()),
  useProjects: () => ({ settleProjectClone: vi.fn(), reloadProjects: vi.fn() }),
}));
vi.mock('../../services/boxFeed', () => ({
  boxFeed: {
    subscribe: () => () => {},
    getSnapshot: () => mocks.noBoxes,
    hasLoaded: () => true,
    isGone: () => false,
    lookFor: () => {},
  },
}));
vi.mock('../../chat/chatEvents', () => ({
  chatEvents: { subscribe: () => () => {}, subscribeReconnect: () => () => {} },
}));
vi.mock('../../chat/ClaudeLoginCard', () => ({ ClaudeLoginCard: () => null }));
// jsdom draws no images: a pasted screenshot comes back prepared as it would in a browser.
vi.mock('../../chat/chatImageData', async importOriginal => ({
  ...(await importOriginal<typeof import('../../chat/chatImageData')>()),
  prepareAttachment: async (f: File) => ({ id: `img-${f.name}`, mediaType: f.type, data: 'aGVsbG8=', src: 'data:image/png;base64,aGVsbG8=', name: f.name }),
}));

import { SdkChatView } from './SdkChatView';
import { forgetSnapshots } from '../../chat/chatSnapshot';
import { ChatChromeProvider } from './chatChrome';
import { refreshBackendChoices, resetBackendChoicesForTests } from '../../providers/useBackendChoices';
import { forgetChrome } from '../../chat/composerChrome';
import type { ModelChoice } from '../../services/api';

const project = {
  id: 'p1', name: 'web', instanceId: null, repoUrl: null, setupStatus: 'ready', setupError: null, role: 'owner', workflows: [], workstreams: [],
} as unknown as Project;

function historyOn(model: string, backend?: string) {
  return {
    ...(backend ? { backend } : {}),
    chatKey: 'p1--main', workstream: 'main', sessionId: 's1', running: false, queued: 0, checkoutReady: true,
    entries: [], turns: [], model, trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' }, canTrust: true,
  };
}

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
}

async function render(phone?: boolean, chatProject = project) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const view = <MemoryRouter><SdkChatView project={chatProject} workstream="main" /></MemoryRouter>;
  await act(async () => {
    root.render(phone
      ? (
        <ChatChromeProvider value={{ mode: 'drawer', historyOpen: false, openHistory: () => {}, closeHistory: () => {} }}>{view}</ChatChromeProvider>
      )
      : view);
  });
  await flush();
}

function unmount() {
  act(() => root.unmount());
  container.remove();
}

function modelButton(): HTMLButtonElement {
  return document.querySelector('.chat-composer-bar .chat-compose-model-btn') as HTMLButtonElement;
}

async function pickModel(label: string) {
  await act(async () => { modelButton().click(); });
  const option = [...document.querySelectorAll('[role="option"]')].find(o => o.textContent === label) as HTMLButtonElement;
  await act(async () => { option.click(); });
}

async function typeAndSend(text: string) {
  const input = document.querySelector('textarea.chat-input') as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const send = document.querySelector('button[type="submit"][aria-label="Send"]') as HTMLButtonElement;
  await act(async () => { send.click(); });
  await flush();
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  sessionStorage.clear();
  mocks.history.mockReset();
  mocks.send.mockReset();
  mocks.send.mockResolvedValue({ queued: false, turnId: 't1' });
  mocks.models.mockReset();
  mocks.models.mockResolvedValue({ providers: {} });
  mocks.prices.mockReset();
  mocks.prices.mockResolvedValue({ rows: [{ model: 'glm-5p3-flash', input: 1, cacheRead: 0, cacheWrite: 0, output: 2 }] });
  mocks.vercelPerformance.mockReset();
  mocks.vercelPerformance.mockResolvedValue({ models: {}, refreshAfterMs: 0 });
  resetBackendChoicesForTests();
  // A cold open: no remembered chrome, or the seed shows an earlier test's model before the history reports.
  forgetChrome();
});

afterEach(() => { if (container?.isConnected) unmount(); });

describe('SdkChatView model control', () => {
  it('sends a PDF from the regular Claude composer and renders its stored reference after a reload', async () => {
    // Migrated Claude keeps its Claude picker identity. The server resolves transport and attachment eligibility.
    const pdfProject = { ...project, id: 'pdf-project' };
    const history = { ...historyOn('sonnet'), chatKey: 'pdf-project--main', engine: 'codex', imageInput: true, pdfInput: true };
    mocks.history.mockResolvedValue(history);
    await render(undefined, pdfProject);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(input, 'files', { configurable: true, value: [new File(['%PDF-1.4'], 'figure.pdf', { type: 'application/pdf' })] });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await typeAndSend('Review the figure');
    expect(mocks.send).toHaveBeenLastCalledWith('pdf-project', 'main', 'Review the figure', [expect.objectContaining({ mediaType: 'application/pdf', name: 'figure.pdf' })], null, undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
    unmount();
    forgetSnapshots();
    mocks.history.mockResolvedValue({ ...history, entries: [{ type: 'user', uuid: 'pdf-message', message: { role: 'user', content: [
      { type: 'document', title: 'figure.pdf', source: { type: 'termag', media_type: 'application/pdf', id: 'a'.repeat(64), path: `~/.termag/chat-images/pdf-project--main/${'a'.repeat(64)}.pdf` } },
      { type: 'text', text: 'Review the figure' },
    ] } }] });
    await render(undefined, pdfProject);
    expect(document.querySelector('.sdk-file')?.textContent).toBe('PDFfigure.pdf');
  });

  it('does not show a guessed tier or take a choice before history reports the model', async () => {
    let resolveHistory!: (v: unknown) => void;
    mocks.history.mockReturnValue(new Promise(r => { resolveHistory = r; }));
    await render();
    expect(modelButton().disabled).toBe(true);
    expect(modelButton().textContent).toBe('…');
    // A click must not store a pick while the session's model is still unknown.
    await act(async () => { modelButton().click(); });
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(localStorage.getItem('termag.chatModel.p1|main')).toBeNull();

    await act(async () => { resolveHistory(historyOn('sonnet')); });
    await flush();
    expect(modelButton().disabled).toBe(false);
    expect(modelButton().textContent).toBe('Sonnet 5.5');
  });

  it('shows the model the open session runs on', async () => {
    mocks.history.mockResolvedValue(historyOn('sonnet'));
    await render();
    expect(modelButton().textContent).toBe('Sonnet 5.5');
    expect(document.querySelector('.chat-composer-bar')?.textContent).not.toContain('From your next message');
  });

  it('keeps Claude Code attachment support in a Gateway automation chat', async () => {
    mocks.history.mockResolvedValue({ ...historyOn('meta/muse-ember', 'vercel'), imageInput: true });
    await render(false, { ...project, kind: 'automation' });
    expect(modelButton().textContent).toBe('meta/muse-ember');
    const attach = document.querySelector<HTMLButtonElement>('button[aria-label="Attach files"]');
    expect(attach?.disabled).toBe(false);
    await typeAndSend('follow up');
    expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'follow up', [], null, undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
  });

  it('lets an eligible automation chat switch back to Gateway from Claude', async () => {
    const model = { id: 'meta/muse-ember', label: 'Muse Ember' };
    mocks.models.mockImplementation(async (box?: string) => ({ providers: box === 'automation-box'
      ? { 'claude-chat': [{ id: 'vercel', label: 'Vercel AI Gateway', models: [model] }] } : {} }));
    mocks.history.mockResolvedValue({ ...historyOn(model.id, 'vercel'), automationVercel: true });
    await render(false, { ...project, kind: 'automation', instanceId: 'automation-box' });
    await pickModel('Sonnet 5.5');
    await typeAndSend('try Claude');
    expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'try Claude', [], 'sonnet', undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});

    await act(async () => { modelButton().click(); });
    const option = document.querySelector<HTMLElement>('[role="option"][data-key="vercel:meta/muse-ember"]')!;
    await act(async () => { option.click(); });
    await typeAndSend('back to Muse Ember');
    expect(mocks.models).toHaveBeenCalledWith('automation-box');
    expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'back to Muse Ember', [], 'vercel:meta/muse-ember', undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
  });

  it('keeps a pending Gateway pick in an automation chat until its history says the menus offer it', async () => {
    // The bug: the shared backend choices answer before history sets automationVercel, so the menu has no
    // Gateway options yet and the restored pick would be dropped as stale (Bugbot, #2261).
    const model = { id: 'meta/muse-ember', label: 'Muse Ember' };
    localStorage.setItem('termag.chatModel.p1|main', `vercel:${model.id}`);
    mocks.models.mockResolvedValue({ providers: { 'claude-chat': [{ id: 'vercel', label: 'Vercel AI Gateway', models: [model] }] } });
    let resolveHistory!: (v: unknown) => void;
    mocks.history.mockReturnValue(new Promise(r => { resolveHistory = r; }));
    await render(false, { ...project, kind: 'automation', instanceId: 'automation-box' });
    await flush();
    // The backend choices answered, history has not: the pick must survive.
    expect(localStorage.getItem('termag.chatModel.p1|main')).toBe(`vercel:${model.id}`);
    await act(async () => { resolveHistory({ ...historyOn(model.id, 'vercel'), automationVercel: true }); });
    await flush();
    expect(mocks.models).toHaveBeenCalledWith('automation-box');
    expect(localStorage.getItem('termag.chatModel.p1|main')).toBe(`vercel:${model.id}`);
    expect(modelButton().textContent).toBe('Muse Ember');
  });

  it('keeps the chat’s current model when a refreshed Gateway catalog disables its pending pick', async () => {
    const model = { id: 'meta/muse-ember', label: 'Muse Ember' };
    const catalog = (pick: ModelChoice) => ({ providers: { 'codex-chat': [{
      id: 'vercel', label: 'Vercel AI Gateway', models: [pick, { id: 'example/available', label: 'Available' }],
    }] } });
    localStorage.setItem('termag.chatModel.p1|main', `codex:${model.id}`);
    mocks.history.mockResolvedValue(historyOn('sonnet'));
    mocks.models.mockResolvedValue(catalog(model));
    await render();
    expect(modelButton().textContent).toBe('Muse Ember');

    mocks.models.mockResolvedValue(catalog({ ...model, vercel: { unavailableReason: 'no-zdr' } }));
    await act(async () => { refreshBackendChoices(); });
    await flush();
    expect(modelButton().textContent).toBe('Sonnet 5.5');
    expect(localStorage.getItem('termag.chatModel.p1|main')).toBeNull();
    await typeAndSend('keep going');
    expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'keep going', [], null, undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
  });

  it('sends a changed model with the next message only', async () => {
    mocks.history.mockResolvedValue(historyOn('sonnet'));
    await render();
    await pickModel('Haiku 4.5');
    expect(modelButton().textContent).toBe('Haiku 4.5');
    expect(document.querySelector('.chat-composer-bar')?.textContent).toContain('From your next message');

    await typeAndSend('switch to haiku');
    expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'switch to haiku', [], 'haiku', undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
    expect(modelButton().textContent).toBe('Haiku 4.5');
    expect(document.querySelector('.chat-composer-bar')?.textContent).not.toContain('From your next message');

    // The chat is on Haiku now: the message after carries no switch.
    await typeAndSend('and again');
    expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'and again', [], null, undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
  });

  it('keeps an unsent pick across a reload', async () => {
    mocks.history.mockResolvedValue(historyOn('sonnet'));
    await render();
    await pickModel('Opus 5.5');
    unmount();

    await render();
    expect(modelButton().textContent).toBe('Opus 5.5');
    await typeAndSend('after reload');
    expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'after reload', [], 'opus', undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
  });

  it('shows the sent model after a reload, from the history', async () => {
    mocks.history.mockResolvedValue(historyOn('sonnet'));
    await render();
    await pickModel('Haiku 4.5');
    await typeAndSend('switch');
    unmount();

    // The backend stored the switch on the project, so the reloaded history reports it.
    mocks.history.mockResolvedValue(historyOn('haiku'));
    await render();
    expect(modelButton().textContent).toBe('Haiku 4.5');
    expect(document.querySelector('.chat-composer-bar')?.textContent).not.toContain('From your next message');
  });

  it('a failed send keeps the pick for the next try', async () => {
    mocks.history.mockResolvedValue(historyOn('sonnet'));
    await render();
    await pickModel('Haiku 4.5');
    mocks.send.mockRejectedValueOnce(new Error('offline'));
    await typeAndSend('fails');
    expect(modelButton().textContent).toBe('Haiku 4.5');
    expect(document.querySelector('.chat-composer-bar')?.textContent).toContain('From your next message');
  });

  describe('with Fireworks on for the viewer', () => {
    const KIMI = 'accounts/fireworks/models/kimi-k3';
    beforeEach(() => {
      mocks.models.mockResolvedValue({ providers: { 'claude-chat': [
        { id: null, label: 'Default', models: [] },
        { id: 'fireworks', label: 'Fireworks', models: [{ id: KIMI, label: 'Kimi K3', context: 262144 }] },
      ] } });
    });

    it("offers the viewer's Fireworks models under their own heading, and sends the pick as one", async () => {
      mocks.history.mockResolvedValue(historyOn('sonnet'));
      await render();
      await act(async () => { modelButton().click(); });
      expect(document.querySelector('.chat-compose-option-group')?.textContent).toBe('Fireworks');
      await act(async () => { modelButton().click(); });
      await pickModel('Kimi K3');
      expect(modelButton().textContent).toBe('Kimi K3');
      await typeAndSend('try kimi');
      expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'try kimi', [], `fireworks:${KIMI}`, undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
    });

    it("lists the Fireworks models in the flag's order, whatever the default", async () => {
      // The fireworks-models variation that lists GLM 5.3 Flash first (backend order: fireworksMenu.test.ts).
      const id = (n: string) => `accounts/fireworks/models/${n}`;
      mocks.models.mockResolvedValue({ providers: { 'claude-chat': [
        { id: null, label: 'Default', models: [] },
        { id: 'fireworks', label: 'Fireworks', models: [
          { id: id('glm-5p3-flash'), label: 'GLM 5.3 Flash' }, { id: KIMI, label: 'Kimi K3' },
          { id: id('deepseek-v4p1-flash'), label: 'DeepSeek V4.1 Flash' }, { id: id('glm-5p3'), label: 'GLM 5.3' },
        ] },
      ] } });
      mocks.history.mockResolvedValue(historyOn(KIMI, 'fireworks'));
      await render();
      await act(async () => { modelButton().click(); });
      expect([...document.querySelectorAll('[role="option"]')].map(o => o.textContent))
        .toEqual(['Opus 5.5', 'Sonnet 5.5', 'Haiku 4.5', 'GLM 5.3 Flash', 'Kimi K3', 'DeepSeek V4.1 Flash', 'GLM 5.3']);
    });

    it('shows a chat that runs on Fireworks by its model', async () => {
      mocks.history.mockResolvedValue(historyOn(KIMI, 'fireworks'));
      await render();
      expect(modelButton().textContent).toBe('Kimi K3');
    });
  });

  describe('with Codex on for the viewer', () => {
    beforeEach(() => {
      mocks.models.mockResolvedValue({ providers: {
        'claude-chat': [{ id: null, label: 'Default', models: [] }],
        'codex-chat': [{ id: null, label: 'Default', models: [
          { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
          { id: 'gpt-5.5', label: 'GPT-5.5', efforts: ['low', 'medium', 'high', 'xhigh'] },
        ] }],
      } });
    });

    it("offers Codex's GPT models under their own heading, and sends the pick as a Codex one", async () => {
      mocks.history.mockResolvedValue(historyOn('sonnet'));
      await render();
      await act(async () => { modelButton().click(); });
      expect([...document.querySelectorAll('.chat-compose-option-group')].map(h => h.textContent)).toEqual(['GPT · Codex']);
      expect([...document.querySelectorAll('[role="option"]')].map(o => o.textContent)).toEqual(['GPT-6.2 Sol', 'GPT-5.5', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 4.5']);
      await act(async () => { modelButton().click(); });
      await pickModel('GPT-6.2 Sol');
      expect(modelButton().textContent).toBe('GPT-6.2 Sol');
      expect((document.querySelector('textarea.chat-input') as HTMLTextAreaElement).placeholder).toMatch(/Codex/);
      await typeAndSend('try codex');
      expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'try codex', [], 'codex:gpt-6.2-sol', undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
    });

    it('closes the menu on Escape, from inside the list too, and gives focus back to the pill', async () => {
      mocks.history.mockResolvedValue(historyOn('sonnet'));
      await render();
      await act(async () => { modelButton().click(); });
      const option = document.querySelector<HTMLElement>('[role="option"]')!;
      await act(async () => { option.focus(); });
      expect(document.activeElement?.getAttribute('role')).toBe('option');
      await act(async () => { option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
      expect(document.querySelector('[role="option"]')).toBeNull();
      expect(document.activeElement).toBe(modelButton());
    });

    it('says, in an open chat, that a switch between Claude and GPT starts a new context', async () => {
      mocks.history.mockResolvedValue(historyOn('sonnet'));
      await render();
      await act(async () => { modelButton().click(); });
      expect(document.querySelector('.chat-compose-switch-note')?.textContent).toMatch(/^Switching between Claude and Codex starts a new context/);
    });

    it('drops a pending GPT pick once the menus no longer offer it (the flag turned off since), keeping the chat\'s own model', async () => {
      localStorage.setItem('termag.chatModel.p1|main', 'codex:gpt-6.2-sol');
      mocks.models.mockResolvedValue({ providers: { 'claude-chat': [{ id: null, label: 'Default', models: [] }] } });
      mocks.history.mockResolvedValue(historyOn('sonnet'));
      await render();
      expect(modelButton().textContent).toBe('Sonnet 5.5');
      expect(localStorage.getItem('termag.chatModel.p1|main')).toBeNull();
      await typeAndSend('hi');
      expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'hi', [], null, undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
    });

    it('keeps a pending GPT pick the menus offer', async () => {
      localStorage.setItem('termag.chatModel.p1|main', 'codex:gpt-5.5');
      mocks.history.mockResolvedValue(historyOn('sonnet'));
      await render();
      expect(modelButton().textContent).toBe('GPT-5.5');
    });

    it('keeps a GPT pick across a remount once the menus are in (no render on the defaults alone drops it)', async () => {
      mocks.history.mockResolvedValue(historyOn('sonnet'));
      await render();
      await pickModel('GPT-5.5');
      unmount();
      await render();
      expect(modelButton().textContent).toBe('GPT-5.5');
      expect(localStorage.getItem('termag.chatModel.p1|main')).toBe('codex:gpt-5.5');
    });

    it('keeps attaching on a GPT pick even where the box gives Codex no images: text files ride in the message', async () => {
      mocks.history.mockResolvedValue({ ...historyOn('sonnet'), imageInput: true });
      await render();
      const attach = () => document.querySelector('button[aria-label="Attach files"]') as HTMLButtonElement | null;
      expect(attach()?.disabled).toBe(false);
      await pickModel('GPT-6.2 Sol');
      // Images are not taken on the GPT pick, but text files go in the message text: the control stays offered.
      expect(attach()?.disabled).toBe(false);
      await pickModel('Opus 5.5');
      expect(attach()?.disabled).toBe(false);
    });

    it('sends a pasted screenshot and an inline text file on Codex', async () => {
      mocks.history.mockResolvedValue({ ...historyOn('gpt-5.5', 'codex'), imageInput: true, codexImageInput: true });
      await render();
      const attach = () => document.querySelector('button[aria-label="Attach files"]') as HTMLButtonElement | null;
      expect(attach()?.disabled).toBe(false);
      const box = document.querySelector('textarea') as HTMLTextAreaElement;
      const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'shot.png', { type: 'image/png' });
      await act(async () => {
        const e = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
        e.clipboardData = { files: [png], getData: () => '' };
        box.dispatchEvent(e);
      });
      await flush();
      expect(document.querySelector('.chat-attachments')).not.toBeNull();
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      await act(async () => {
        Object.defineProperty(input, 'files', { configurable: true, value: [new File(['hello'], 'notes.txt', { type: 'text/plain' })] });
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await vi.waitFor(async () => { await flush(); expect(document.querySelector('[data-text-file]')).not.toBeNull(); });
      await typeAndSend('what is in this screenshot?');
      const call = mocks.send.mock.calls.at(-1)!;
      expect(call[2]).toContain('Attached file: notes.txt\n```txt\nhello\n```');
      expect((call[3] as { mediaType: string }[]).map(i => i.mediaType)).toEqual(['image/png']);
    });

    it('offers attaching on both picks in a Codex chat whose own history takes no images: text files ride in the message', async () => {
      mocks.history.mockResolvedValue({ ...historyOn('gpt-5.5', 'codex'), imageInput: false });
      await render();
      const attach = () => document.querySelector('button[aria-label="Attach files"]') as HTMLButtonElement | null;
      // The runner takes no images, but text files go in the message text: the control is offered on the GPT pick
      // already, not only once a Claude pick brings images back (Cursor on #2837).
      expect(attach()?.disabled).toBe(false);
      await pickModel('Sonnet 5.5');
      expect(attach()?.disabled).toBe(false);
      // A text file attached on the Claude pick also goes on the GPT turn.
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      await act(async () => {
        Object.defineProperty(input, 'files', { configurable: true, value: [new File(['hello'], 'notes.txt', { type: 'text/plain' })] });
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await vi.waitFor(async () => { await flush(); expect(document.querySelector('[data-text-file]')).not.toBeNull(); });
      await pickModel('GPT-5.5');
      await typeAndSend('with the file');
      expect(mocks.send.mock.calls.at(-1)?.[2]).toContain('Attached file: notes.txt\n```txt\nhello\n```');
      await pickModel('Sonnet 5.5');
      // The send makes Sonnet the chat's model before the history says so: attaching stays.
      await typeAndSend('back to claude');
      expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'back to claude', [], 'sonnet', undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
      expect(attach()?.disabled).toBe(false);
    });

    it('keeps the effort when a Fireworks chat switches to GPT: the slider shows, and the send carries it', async () => {
      const KIMI = 'accounts/fireworks/models/kimi-k3';
      localStorage.setItem('termag.chatEffort.p1|main', 'high');
      mocks.history.mockResolvedValue({ ...historyOn(KIMI, 'fireworks'), effortInput: false });
      await render();
      await act(async () => { modelButton().click(); });
      expect(document.querySelector('.chat-effort')).toBeNull();
      await act(async () => { modelButton().click(); });
      await pickModel('GPT-6.2 Sol');
      expect(modelButton().textContent).toBe('GPT-6.2 Sol · High');
      await act(async () => { modelButton().click(); });
      expect(document.querySelector('.chat-effort')).not.toBeNull();
      await act(async () => { modelButton().click(); });
      await typeAndSend('over to gpt');
      expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'over to gpt', [], 'codex:gpt-6.2-sol', 'high', expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
      // The send made GPT the chat's model before the history says so: the effort stays offered and sent.
      await act(async () => { modelButton().click(); });
      expect(document.querySelector('.chat-effort')).not.toBeNull();
      await act(async () => { modelButton().click(); });
      await typeAndSend('and again');
      expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'and again', [], null, 'high', expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
    });

    it('opens the menu on the row the pill names, so Enter keeps it', async () => {
      mocks.history.mockResolvedValue(historyOn('gpt-5.5', 'codex'));
      await render();
      await act(async () => { modelButton().click(); });
      await act(async () => { await new Promise(r => setTimeout(r, 50)); });
      // react-aria's focused row (the one Enter picks): a selected key wins over autoFocus="first".
      expect([...document.querySelectorAll('[role="option"][data-focused="true"]')].map(o => o.textContent)).toEqual(['GPT-5.5']);
    });

    describe("in an ask thread's chat (termag ask --model codex:…, or a thread that started on a Codex chat's model)", () => {
      const askProject = {
        ...project,
        workstreams: [{ id: 'ws1', name: 'main', askThread: { id: 'thread00001', title: 'Ask' } }],
      } as unknown as Project;
      async function renderAsk(instanceId?: string) {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        await act(async () => { root.render(<MemoryRouter><SdkChatView project={instanceId ? { ...askProject, instanceId } : askProject} workstream="main" /></MemoryRouter>); });
        await flush();
      }
      const options = () => [...document.querySelectorAll('[role="option"]')].map(o => o.textContent);

      it('names its GPT model as a chat does, and offers the GPT models where the server says the ask can run on Codex', async () => {
        mocks.history.mockResolvedValue({ ...historyOn('gpt-6.2-sol', 'codex'), askCodex: true });
        await renderAsk();
        expect(modelButton().textContent).toBe('GPT-6.2 Sol');
        await act(async () => { modelButton().click(); });
        expect(options()).toEqual(['GPT-6.2 Sol', 'GPT-5.5', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 4.5']);
        await act(async () => { modelButton().click(); });
        await pickModel('GPT-5.5');
        await typeAndSend('on gpt-5.5 now');
        expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'on gpt-5.5 now', [], 'codex:gpt-5.5', undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
      });

      it('offers the Claude Code Gateway catalog to an eligible ask with Codex off', async () => {
        const model = { id: 'meta/muse-ember', label: 'Muse Ember' };
        mocks.models.mockImplementation(async (box?: string) => ({ providers: box === 'ask-box'
          ? { 'claude-chat': [{ id: 'vercel', label: 'Vercel AI Gateway', models: [model] }] } : {} }));
        mocks.history.mockResolvedValue({ ...historyOn('sonnet'), askVercel: true, imageInput: true });
        await renderAsk('ask-box');
        expect(mocks.models).toHaveBeenCalledWith('ask-box');
        await act(async () => { modelButton().click(); });
        const option = document.querySelector<HTMLElement>('[role="option"][data-key="vercel:meta/muse-ember"]');
        expect(option).not.toBeNull();
        await act(async () => { option!.click(); });
        expect(modelButton().textContent).toBe('Muse Ember');
        await typeAndSend('try Muse Ember');
        expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'try Muse Ember', [], 'vercel:meta/muse-ember', undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
      });

      it('refreshes the ask box catalog on reopen and scopes performance sorting to the same box', async () => {
        const model = { id: 'meta/muse-ember', label: 'Muse Ember' };
        const catalog = (pick: ModelChoice) => ({ 'claude-chat': [{ id: 'vercel', label: 'Vercel AI Gateway', models: [pick] }] });
        let scoped = catalog(model);
        mocks.models.mockImplementation(async (box?: string) => ({ providers: box === 'ask-box' ? scoped : {} }));
        mocks.history.mockResolvedValue({ ...historyOn('sonnet'), askVercel: true });
        await renderAsk('ask-box');
        await act(async () => { modelButton().click(); });
        expect(document.querySelector('[data-key="vercel:meta/muse-ember"]')).not.toBeNull();

        const sort = document.querySelector<HTMLButtonElement>('.vercel-model-sort-button')!;
        await act(async () => { sort.click(); });
        const speed = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent === 'Highest tokens/sec')!;
        await act(async () => { speed.click(); });
        expect(mocks.vercelPerformance).toHaveBeenCalledWith('ask-box');

        await act(async () => { modelButton().click(); });
        scoped = catalog({ id: 'example/new-model', label: 'New model' });
        await act(async () => { modelButton().click(); });
        expect(document.querySelector('[data-key="vercel:meta/muse-ember"]')).toBeNull();
        expect(document.querySelector('[data-key="vercel:example/new-model"]')).not.toBeNull();
      });

      it('keeps a PDF draft and holds the send after switching an ask to Gateway', async () => {
        const model = { id: 'meta/muse-ember', label: 'Muse Ember' };
        mocks.models.mockResolvedValue({ providers: { 'claude-chat': [{ id: 'vercel', label: 'Vercel AI Gateway', models: [model] }] } });
        mocks.history.mockResolvedValue({ ...historyOn('sonnet'), askVercel: true, imageInput: true, pdfInput: true });
        await renderAsk('ask-box');
        const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
        await act(async () => {
          Object.defineProperty(input, 'files', { configurable: true, value: [new File(['report'], 'report.pdf', { type: 'application/pdf' })] });
          input.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await act(async () => { modelButton().click(); });
        const option = document.querySelector<HTMLElement>('[role="option"][data-key="vercel:meta/muse-ember"]')!;
        await act(async () => { option.click(); });

        expect(document.querySelector('.chat-attachments')).not.toBeNull();
        expect(document.querySelector('.chat-composer-note[role="status"]')?.textContent)
          .toBe('Remove the PDFs or choose a Claude model.');
        await typeAndSend('summarize this');
        expect(mocks.send).not.toHaveBeenCalled();

        await act(async () => { document.querySelector<HTMLButtonElement>('.chat-attachments button')!.click(); });
        await typeAndSend('continue without the PDF');
        expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'continue without the PDF', [], 'vercel:meta/muse-ember', undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
      });

      it('a Claude ask the server lets run on Codex offers the GPT models too', async () => {
        mocks.history.mockResolvedValue({ ...historyOn('sonnet'), askCodex: true });
        await renderAsk();
        await pickModel('GPT-6.2 Sol');
        expect(modelButton().textContent).toBe('GPT-6.2 Sol');
        await typeAndSend('try codex');
        expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'try codex', [], 'codex:gpt-6.2-sol', undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
      });

      it('keeps an unsent GPT pick across a remount whose history answers 304 (askCodex rides the kept aside)', async () => {
        // A transcript with a line, so the switch back keeps a snapshot (an empty chat keeps none).
        const said = [{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'earlier question' } }];
        mocks.history.mockResolvedValue({ ...historyOn('sonnet'), entries: said, askCodex: true, etag: '"orch.box1"' });
        await renderAsk();
        await pickModel('GPT-6.2 Sol');
        unmount();
        // The box answers 304: the kept aside certifies askCodex, so the picker keeps the GPT models and the pick.
        mocks.history.mockResolvedValue({ notModified: true });
        await renderAsk();
        expect(modelButton().textContent).toBe('GPT-6.2 Sol');
        expect(localStorage.getItem('termag.chatModel.p1|main')).toBe('codex:gpt-6.2-sol');
        await act(async () => { modelButton().click(); });
        expect(options()).toEqual(['GPT-6.2 Sol', 'GPT-5.5', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 4.5']);
      });

      it('offers no effort on a GPT pick: an ask takes none, and the send drops one (Devin on #2206)', async () => {
        localStorage.setItem('termag.chatEffort.p1|main', 'high');
        mocks.history.mockResolvedValue({ ...historyOn('sonnet'), askCodex: true });
        await renderAsk();
        await pickModel('GPT-6.2 Sol');
        // No "· High" on the pill, and no effort section in the menu.
        expect(modelButton().textContent).toBe('GPT-6.2 Sol');
        await act(async () => { modelButton().click(); });
        expect(document.querySelector('.chat-effort')).toBeNull();
        await act(async () => { modelButton().click(); });
        await typeAndSend('try codex');
        expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'try codex', [], 'codex:gpt-6.2-sol', undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
      });

      it("offers no other GPT model where the server doesn't say so (an older box, a capped project, the flag off), but still names the one it is on", async () => {
        mocks.history.mockResolvedValue(historyOn('gpt-6.2-sol', 'codex'));
        await renderAsk();
        expect(modelButton().textContent).toBe('GPT-6.2 Sol');
        await act(async () => { modelButton().click(); });
        expect(options()).toEqual(['GPT-6.2 Sol', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 4.5']);
        await act(async () => { modelButton().click(); });
        unmount();
        mocks.history.mockResolvedValue(historyOn('sonnet'));
        await renderAsk();
        await act(async () => { modelButton().click(); });
        expect(options()).toEqual(['Opus 5.5', 'Sonnet 5.5', 'Haiku 4.5']);
      });
    });

    it('shows a chat that runs on Codex by its GPT model, and a Claude pick takes it back', async () => {
      mocks.history.mockResolvedValue(historyOn('gpt-5.5', 'codex'));
      await render();
      expect(modelButton().textContent).toBe('GPT-5.5');
      await pickModel('Opus 5.5');
      await typeAndSend('back to claude');
      expect(mocks.send).toHaveBeenLastCalledWith('p1', 'main', 'back to claude', [], 'opus', undefined, expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/), {});
    });
  });

  it('offers only the Claude tiers while Fireworks is off', async () => {
    mocks.history.mockResolvedValue(historyOn('sonnet'));
    await render();
    await act(async () => { modelButton().click(); });
    expect(document.querySelector('.chat-compose-option-group')).toBeNull();
    expect([...document.querySelectorAll('[role="option"]')].map(o => o.textContent)).toEqual(['Opus 5.5', 'Sonnet 5.5', 'Haiku 4.5']);
  });

  it('names the model each reply ran on from the turn’s own record, not the model the session runs now', async () => {
    const said = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } },
      { type: 'assistant', message: { id: 'm1', role: 'assistant', model: 'glm-5p3-flash', content: [{ type: 'text', text: 'hi' }] } },
    ];
    const turn = {
      turnId: 'a', userUuid: 'u1', prompt: 'hello', costUsd: null, durationMs: 1000, at: '2026-12-09T10:00:00.000Z', model: 'glm-5p3-flash',
      tokens: { input: 10_000, output: 5_000, cacheRead: 0, cacheWrite: 0 }, requestedModel: 'auto',
    };
    mocks.history.mockResolvedValue({ ...historyOn('auto', 'fireworks'), entries: said, turns: [turn] });
    await render();
    const model = document.querySelector('.sdk-reply-model');
    expect(model?.textContent).toBe('glm-5p3-flash');
    expect(model?.getAttribute('data-tip')).toBe('This turn ran on glm-5p3-flash');
    // The engine priced nothing for the turn: its footnote says the token-priced estimate, the ring's ≈.
    expect(document.querySelector('.sdk-reply-cost')?.textContent).toBe('≈$0.02 · 1s');
    unmount();

    // A chat since switched to Sonnet keeps its earlier Auto reply's pick (and its estimate).
    mocks.history.mockResolvedValue({ ...historyOn('sonnet'), entries: said, turns: [turn] });
    await render();
    expect(document.querySelector('.sdk-reply-model')?.textContent).toBe('glm-5p3-flash');
    expect(document.querySelector('.sdk-reply-cost')?.textContent).toBe('≈$0.02 · 1s');
    unmount();

    // The other way: a priced Sonnet reply in a chat since switched to Auto names nothing.
    mocks.history.mockResolvedValue({ ...historyOn('auto', 'fireworks'), entries: said, turns: [{ ...turn, costUsd: 0.03, model: 'claude-sonnet-5-5', requestedModel: 'sonnet' }] });
    await render();
    expect(document.querySelector('.sdk-reply-model')).toBeNull();
    expect(document.querySelector('.sdk-reply-cost')?.textContent).toBe('$0.03 · 1s');
  });

  it('names an Auto pick the rate table has no row for, and never a direct Claude turn with the same id (Devin on #2750)', async () => {
    const said = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } },
      { type: 'assistant', message: { id: 'm1', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'hi' }] } },
    ];
    const route = {
      turnId: 'a', userUuid: 'u1', prompt: 'hello', costUsd: null, durationMs: 1000, at: '2026-12-09T10:00:00.000Z', model: 'claude-opus-5-5',
      tokens: { input: 10_000, output: 5_000, cacheRead: 0, cacheWrite: 0 }, requestedModel: 'auto',
    };
    // Auto can route to a model without a Fireworks rate: its record still knows the turn was Auto's.
    mocks.history.mockResolvedValue({ ...historyOn('auto', 'fireworks'), entries: said, turns: [route] });
    await render();
    expect(document.querySelector('.sdk-reply-model')?.textContent).toBe('claude-opus-5-5');
    expect(document.querySelector('.sdk-reply-cost')?.textContent).toBe('1s');
    unmount();

    // A direct Sonnet turn that ran the same model names nothing, priced or not.
    mocks.history.mockResolvedValue({ ...historyOn('sonnet'), entries: said, turns: [{ ...route, requestedModel: 'sonnet' }] });
    await render();
    expect(document.querySelector('.sdk-reply-model')).toBeNull();
  });

  it('keeps an earlier Auto reply’s estimate when the chat reopens on a fixed model (Devin on #2750)', async () => {
    const said = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } },
      { type: 'assistant', message: { id: 'm1', role: 'assistant', model: 'glm-5p3-flash', content: [{ type: 'text', text: 'hi' }] } },
    ];
    const turn = {
      turnId: 'a', userUuid: 'u1', prompt: 'hello', costUsd: null, durationMs: 1000, at: '2026-12-09T10:00:00.000Z', model: 'glm-5p3-flash',
      tokens: { input: 10_000, output: 5_000, cacheRead: 0, cacheWrite: 0 }, requestedModel: 'auto',
    };
    // Switched to Sonnet after the Auto turn: the transcript keeps its record, though the session is no longer Auto.
    mocks.history.mockResolvedValue({ ...historyOn('sonnet'), entries: said, turns: [turn] });
    await render();
    // The earlier turn still names its pick and its token-priced estimate, decided from the turn's own record.
    expect(document.querySelector('.sdk-reply-model')?.textContent).toBe('glm-5p3-flash');
    expect(document.querySelector('.sdk-reply-cost')?.textContent).toBe('≈$0.02 · 1s');
  });
});

describe('SdkChatView header on a phone', () => {
  const headerButtons = () => [...document.querySelectorAll<HTMLButtonElement>('.chat-header button')].map(b => b.getAttribute('aria-label') ?? b.textContent);

  it('is one row: Sessions, the agent and its name, then ⋮ with Archive, Open in Lab and Open in termag desktop', async () => {
    mocks.history.mockResolvedValue(historyOn('sonnet'));
    await render(true);
    expect(document.querySelector('.chat-header .chat-agent-icon')).not.toBeNull();
    expect(document.querySelector('.chat-header .chat-glyph')).toBeNull();
    expect(document.querySelector('.chat-header .chat-title-name')!.textContent).toBe('web');
    expect(headerButtons()).toEqual(['Sessions', 'More actions']);
    const more = document.querySelector<HTMLButtonElement>('.chat-more-btn')!;
    expect(more.getAttribute('aria-haspopup')).toBe('menu');
    await act(async () => { more.click(); });
    const items = [...document.querySelectorAll('.chat-ctx-menu [role=menuitem]')].map(b => b.textContent);
    expect(items).toEqual(['Archive', 'Open in Lab', 'Open in termag desktop']);
    expect(more.getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps the desktop header off a phone', async () => {
    mocks.history.mockResolvedValue(historyOn('sonnet'));
    await render();
    expect(document.querySelector('.chat-more-btn')).toBeNull();
    expect([...document.querySelectorAll('.chat-header button')].some(b => b.textContent === 'Archive')).toBe(true);
  });
  it('marks the harness switch between the old and new messages', async () => {
    mocks.history.mockResolvedValue({ ...historyOn('gpt-6-luna', 'codex'), entries: [
      { type: 'user', uuid: 'before', message: { content: 'Message on Claude' } },
      { type: 'context-cleared', at: '2026-11-25T00:00:00.000Z', engineSwitch: { to: 'codex', carriedText: true } },
      { type: 'user', uuid: 'after', message: { content: 'Message on Codex' } },
    ] });
    await render();
    const divider = container.querySelector('[role="separator"][aria-label^="Switched to Codex"]');
    expect(divider?.textContent).toContain('recent text only');
    const text = container.textContent ?? '';
    expect(text.indexOf('Message on Claude')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('Message on Claude')).toBeLessThan(text.indexOf('Switched to Codex'));
    expect(text.indexOf('Switched to Codex')).toBeLessThan(text.indexOf('Message on Codex'));
  });
});
