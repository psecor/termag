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
  page.setDefaultTimeout(20_000);
  const login = await page.request.get(`${base}/auth/login`, { maxRedirects: 0 });
  assert.equal(login.status(), 302);
  const boxes = await page.request.get(`${base}/api/instances`);
  assert.ok(boxes.ok(), await boxes.text());
  const [box] = await boxes.json();
  const created = await page.request.post(`${base}/api/projects`, { data: {
    name: `codex-genui-${Date.now().toString(36)}`, instanceId: box.id, chatTrusted: true,
    initialAgent: { enabled: true, provider: 'codex-chat', model: 'gpt-6.2-sol' },
  } });
  assert.ok(created.ok(), await created.text());
  const result = await created.json();
  await page.goto(`${base}/p/${result.id ?? result.project.id}`);
  const composer = page.locator('textarea.chat-input');
  await composer.fill('genui plan');
  await composer.press('Enter');
  const choose = page.getByRole('button', { name: 'Choose shadow table' });
  await choose.waitFor();
  console.log('Codex reply rendered the interactive card');
  const heading = page.getByText('Inspect the migration plans', { exact: true });
  await heading.waitFor();
  console.log('The tool group used a same-route generated heading');
  await page.waitForFunction(() => document.title.includes('Compare migration plans'));
  console.log('The conversation used a same-route generated title');
  if (demo) await page.waitForTimeout(1100);
  await page.reload();
  await choose.click();
  const ack = page.getByText('Codex received your choice on the resumed thread.', { exact: true });
  await ack.waitFor();
  console.log('The button sent a structured action on the resumed Codex thread');
  if (demo) await page.waitForTimeout(1300);
  await page.reload();
  await ack.waitFor();
  await heading.waitFor();
  await choose.waitFor();
  assert.equal(await choose.isDisabled(), true);
  await page.waitForFunction(() => document.title.includes('Compare migration plans'));
  console.log('Reloaded history preserved and locked the answered card');
  if (demo) await page.waitForTimeout(2000);
  await context.close();
  if (demo) await rename(await page.video().path(), path.join(demo, 'codex-genui.webm'));
} finally {
  await browser.close();
}
