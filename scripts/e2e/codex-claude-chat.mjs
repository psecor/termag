import assert from 'node:assert/strict';
import { mkdir, rename } from 'node:fs/promises';
import path from 'node:path';

const { chromium } = await import(process.env.E2E_PLAYWRIGHT ?? '/opt/playwright/node_modules/playwright/index.mjs');
const [base] = process.argv.slice(2);
const demo = process.env.E2E_DEMO_DIR;
if (demo) await mkdir(demo, { recursive: true });
const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const context = await browser.newContext({ viewport: { width: 1360, height: 850 },
    ...(demo && { recordVideo: { dir: demo, size: { width: 1360, height: 850 } } }),
  });
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  assert.equal((await page.request.get(`${base}/auth/login`, { maxRedirects: 0 })).status(), 302);
  async function waitForHistory(route, predicate) {
    const deadline = Date.now() + 45_000;
    do {
      const response = await page.request.get(route);
      if (response.ok()) {
        const state = await response.json();
        if (predicate(state)) return state;
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    } while (Date.now() < deadline);
    assert.fail(`The chat did not reach the expected history state at ${route}`);
  }
  const hasUserText = (state, text) => state.entries?.some(entry =>
    entry.type === 'user' && JSON.stringify(entry.message).includes(text));
  const [box] = await (await page.request.get(`${base}/api/instances`)).json();
  const created = await page.request.post(`${base}/api/projects`, { data: {
    name: 'claude-migration-fixture', instanceId: box.id, chatTrusted: true,
    initialAgent: { enabled: true, provider: 'claude-chat', model: 'haiku' },
  } });
  assert.ok(created.ok(), await created.text());
  const project = await created.json();
  const id = project.id ?? project.project.id;
  const chat = `${base}/api/projects/${id}/chat`;
  const heritage = 'Keep this earlier Claude Code message';
  const earlier = await page.request.post(`${chat}/messages`, { data: { text: heritage, effort: 'high' } });
  assert.equal(earlier.status(), 202, await earlier.text());
  await page.goto(`${base}/p/${id}`);
  const earlierBubble = page.locator('.sdk-user-bubble').filter({ hasText: heritage });
  await earlierBubble.waitFor();
  await waitForHistory(chat, state => state.sessionId && !state.running && (state.engine == null || state.engine === 'claude'));
  const composer = page.locator('textarea.chat-input');
  await composer.fill('Compare migration plans with two tool calls');
  await composer.press('Enter');
  const choice = page.getByRole('button', { name: 'Choose shadow table' });
  await choice.waitFor();
  const heading = page.getByText('Inspect the migration plans', { exact: true });
  await heading.waitFor();
  const divider = page.getByRole('separator', { name: /Switched to Codex.*recent text only/ });
  await divider.waitFor();
  await page.waitForFunction(() => document.title.includes('Compare migration plans'));
  const history = async () => {
    const response = await page.request.get(chat);
    assert.ok(response.ok(), await response.text());
    return response.json();
  };
  const opening = await history();
  assert.equal(opening.engine, 'codex');
  assert.equal(opening.model, 'haiku');
  assert.ok(opening.sessionId);
  console.log('The idle Haiku chat switched to native Codex, retaining the Claude Code message and switch divider');
  if (demo) await page.waitForTimeout(1100);
  await page.reload();
  await choice.click();
  const answer = page.getByText('Claude received your choice on the resumed Codex thread.', { exact: true });
  await answer.waitFor();
  assert.equal((await history()).sessionId, opening.sessionId);
  console.log('GenUI action resumed the same native thread with its tool results');
  await page.reload();
  await answer.waitFor();
  await heading.waitFor();
  await divider.waitFor();
  await earlierBubble.waitFor();
  await choice.waitFor();
  assert.equal(await choice.isDisabled(), true);
  await page.waitForFunction(() => document.title.includes('Compare migration plans'));
  console.log('Same-route title and heading survived reload with the answered card');
  if (demo) await page.waitForTimeout(1700);
  const waitUntilIdle = () => waitForHistory(chat, state => state.sessionId && !state.running && !state.turn?.running);
  await waitUntilIdle();
  const origin = new URL(base).origin;
  async function completeHandoff(data) {
    const response = await page.request.post(`${chat}/handoff`, { data, headers: { origin } });
    assert.equal(response.status(), 202, await response.text());
    const result = await response.json();
    assert.equal(result.completed, true);
    assert.equal(result.turnId, undefined);
    return result;
  }
  const clear = await completeHandoff({ mode: 'clear', note: 'Keep the selected plan' });
  await waitForHistory(chat, state => state.sessionId === null && state.entries.some(entry => entry.type === 'context-cleared' && entry.handoff === clear.handoff));
  await page.reload();
  await answer.waitFor();
  await page.getByRole('separator', { name: 'Handed off' }).waitFor();
  console.log('Bedrock Clear used transcript context and preserved the original conversation after browser reload');
  const router = 'accounts/fireworks/routers/fixture';
  const switched = await page.request.post(`${chat}/messages`, { data: {
    text: 'Run a tool on the selected Fireworks router', backend: 'fireworks', model: router,
  } });
  assert.equal(switched.status(), 202, await switched.text());
  await page.getByText('Fireworks fixture tool completed.', { exact: true }).waitFor();
  await waitUntilIdle();
  const fireworks = await history();
  assert.equal(fireworks.engine, 'codex');
  assert.equal(fireworks.model, router);
  assert.notEqual(fireworks.sessionId, opening.sessionId);
  const compact = await page.request.post(`${chat}/context`, { data: { action: 'compact' }, headers: { origin: new URL(base).origin } });
  assert.equal(compact.status(), 202, await compact.text());
  await waitForHistory(chat, state => !state.running && state.entries?.some(entry => entry.type === 'context-compacted'));
  await page.reload();
  await composer.fill('Resume the compacted Fireworks thread');
  await composer.press('Enter');
  await page.getByText('Fireworks resumed after compact.', { exact: true }).waitFor();
  assert.equal((await history()).sessionId, fireworks.sessionId);
  await earlierBubble.waitFor();
  console.log('The exact Fireworks router ran a tool, compacted, and resumed after browser reload');
  await waitUntilIdle();
  const restart = await completeHandoff({ mode: 'restart', model: 'haiku', note: 'Keep the Fireworks findings' });
  const continuation = await waitForHistory(`${chat}?workstream=${encodeURIComponent(restart.workstream)}`, state => state.handoffFrom?.id === restart.handoff);
  assert.equal(continuation.sessionId, null);
  assert.match(continuation.handoffFrom.body, /Fireworks resumed after compact/);
  assert.match(continuation.handoffFrom.body, /Keep the Fireworks findings/);
  assert.equal((await history()).sessionId, fireworks.sessionId);
  console.log('Fireworks Restart kept the source thread and made a transcript handoff for the owner’s first send');
  if (demo) await page.waitForTimeout(1300);

  const pdfProject = await page.request.post(`${base}/api/projects`, { data: {
    name: 'claude-pdf-fixture', instanceId: box.id, chatTrusted: true,
    initialAgent: { enabled: true, provider: 'claude-chat', model: 'haiku' },
  } });
  assert.ok(pdfProject.ok(), await pdfProject.text());
  const pdfResult = await pdfProject.json();
  const pdfId = pdfResult.id ?? pdfResult.project.id;
  const pdfChat = `${base}/api/projects/${pdfId}/chat`;
  await page.goto(`${base}/p/${pdfId}`);
  const choosingPdf = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach files', exact: true }).click();
  await (await choosingPdf).setFiles({ name: 'migration-notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\n') });
  await page.getByText('migration-notes.pdf', { exact: true }).waitFor();
  await composer.fill('Keep this PDF in context for my next turn');
  await composer.press('Enter');
  await page.getByText('Claude received the attached PDF.', { exact: true }).waitFor();
  const beforePdfFollowUp = await waitForHistory(pdfChat, state => state.sessionId && state.engine === 'codex' && !state.running);
  await page.reload();
  await page.getByText('migration-notes.pdf', { exact: true }).waitFor();
  const pdfFollowUp = 'Follow up on the same PDF';
  await composer.fill(pdfFollowUp);
  await composer.press('Enter');
  const afterPdfFollowUp = await waitForHistory(pdfChat, state => !state.running && hasUserText(state, pdfFollowUp));
  assert.equal(afterPdfFollowUp.sessionId, beforePdfFollowUp.sessionId);
  assert.equal(afterPdfFollowUp.engine, 'codex');
  await page.getByText('Claude received the original PDF on this resumed thread.', { exact: true }).waitFor();
  console.log('The browser composer attached a PDF and displayed it after reload. The proxy received its bytes on the same native thread.');
  const legacyPdfProject = await page.request.post(`${base}/api/projects`, { data: {
    name: 'claude-legacy-pdf-fixture', instanceId: box.id, chatTrusted: true,
    initialAgent: { enabled: true, provider: 'claude-chat', model: 'haiku' },
  } });
  assert.ok(legacyPdfProject.ok(), await legacyPdfProject.text());
  const legacyProject = await legacyPdfProject.json();
  const legacyChat = `${base}/api/projects/${legacyProject.id ?? legacyProject.project.id}/chat`;
  const legacyPdf = await page.request.post(`${legacyChat}/messages`, { data: {
    text: 'Keep this older PDF in context', effort: 'high',
    images: [{ data: Buffer.from('%PDF-1.7\n').toString('base64'), name: 'previous.pdf' }],
  } });
  assert.equal(legacyPdf.status(), 202, await legacyPdf.text());
  const oldThread = await waitForHistory(legacyChat, state => state.sessionId && !state.running && hasUserText(state, 'Keep this older PDF in context'));
  const legacyFollowUp = 'Keep using the older PDF context';
  const continued = await page.request.post(`${legacyChat}/messages`, { data: { text: legacyFollowUp } });
  assert.equal(continued.status(), 202, await continued.text());
  const legacy = await waitForHistory(legacyChat, state => state.sessionId && !state.running && hasUserText(state, legacyFollowUp));
  assert.equal(legacy.sessionId, oldThread.sessionId);
  assert.notEqual(legacy.engine, 'codex');
  console.log('An earlier Claude Code PDF stayed on its original harness when the cohort could otherwise migrate it.');
  if (demo) await page.waitForTimeout(1100);
  await context.close();
  if (demo) await rename(await page.video().path(), path.join(demo, 'codex-provider-chat.webm'));
} finally {
  await browser.close();
}
