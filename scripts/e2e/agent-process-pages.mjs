// The agent process pages against a running e2e stack with Operaton (agent-process-pages.test.sh):
// set up a process through the API, start an instance and let its question's 15-second deadline
// fire, then check in a browser that the instance page draws its path, that the process page lists
// it, and that the file view lays out and draws the draft, which has no BPMNDI. Then a second process
// (decide.bpmn, beside review.bpmn) whose gateway sends a high severity to be fixed now: the instance page's
// Why card says in a sentence which way it went, the value it read and the rule (the flow's documentation, or its
// condition in words); a version 2 that fixes only critical
// ones is approved from the process page's Approve panel; and an instance on it shows the default flow. Then a third
// (reviewed.bpmn) routes on a review's outcome: the Why card puts what the reviewer said (`result --why`) beside that
// pass, as its words in plain text, and links the attempt's archived session, as the Attempts tab does.
// Saves a screenshot of each in <shots dir>.
//
//   node scripts/e2e/agent-process-pages.mjs <frontend base> <review.bpmn> <shots dir>
// Needs E2E_PSQL_PORT (the stack's Postgres), E2E_FLAGS with agent-processes-enabled, E2E_OPERATON=1.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const { chromium } = await import(process.env.E2E_PLAYWRIGHT ?? '/opt/playwright/node_modules/playwright/index.mjs');
const [base, bpmnFile, shots] = process.argv.slice(2);
if (!base || !bpmnFile || !shots) { console.error('usage: agent-process-pages.mjs <frontend base> <review.bpmn> <shots dir>'); process.exit(2); }
await mkdir(shots, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ok = msg => console.log(`ok:   ${msg}`);
const sql = (q) => execFileSync('psql', ['-h', '127.0.0.1', '-p', process.env.E2E_PSQL_PORT, '-U', 'termag', '-d', 'termag', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: process.env.PGPASSWORD ?? 'termag' } }).trim();

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const api = async (method, p, data) => {
    // A browser's own header: the API refuses a change that isn't from its own origin.
    const r = await page.request.fetch(`${base}/api${p}`, { method, headers: { 'sec-fetch-site': 'same-origin' }, ...(data !== undefined && { data }) });
    const text = await r.text();
    assert.ok(r.ok(), `${method} ${p}: HTTP ${r.status()} ${text.slice(0, 400)}`);
    return text ? JSON.parse(text) : null;
  };

  assert.equal((await page.request.get(`${base}/auth/login`, { maxRedirects: 0 })).status(), 302);
  const user = sql("select id from users where \"googleEmail\" = 'e2e@termag.local'");
  const { space } = await api('POST', '/spaces', { name: 'shop-files' });
  sql(`insert into user_projects (id, "userId", name, "nameKey", "repoSetKey", "filesSpaceId", "updatedAt") values ('up_e2e_shop', '${user}', 'shop', 'shop', 'e2e-octocat/shop-web', '${space.id}', now())`);
  sql(`insert into user_project_members (id, "userProjectId", "userId", role, name, "nameKey", "addedById") values ('upm_e2e_shop', 'up_e2e_shop', '${user}', 'owner', 'shop', 'shop', '${user}')`);
  ok('a project with its files space, its creator the owner');

  const upload = async (file, bytes) => {
    const put = await api('POST', '/spaces/shop-files/files/upload', { path: file, size: bytes.length, contentType: 'application/xml' });
    const s3 = await fetch(put.url, { method: 'PUT', headers: put.headers, body: bytes });
    assert.ok(s3.ok, `PUT ${file}: HTTP ${s3.status}`);
    await api('POST', '/spaces/shop-files/files/uploaded', { path: file, etag: s3.headers.get('etag') });
  };
  const { process: proc } = await api('POST', '/agent-processes', { space: 'shop-files', slug: 'review' });
  const draft = '.termag/processes/review/drafts/process.bpmn';
  await upload(draft, await readFile(bpmnFile));
  await api('POST', `/agent-processes/${proc.id}/versions`, { path: draft, summary: 'e2e' });
  await api('POST', `/agent-processes/${proc.id}/versions/1/approve`, { confirm: true });
  const { instance } = await api('POST', `/agent-processes/${proc.id}/instances`, { businessKey: 'e2e-timeout' });
  ok(`process ${proc.id} deployed from a draft with no BPMNDI; instance ${instance.id} started`);

  // The worker runs `log` (its tenant list is read every 30 s), the question waits 15 s, its deadline fires.
  let view = null;
  for (let i = 0; i < 90; i++) {
    view = await api('GET', `/agent-processes/${proc.id}/instances/${instance.id}/view`);
    if (view.steps.some(s => s.activityId === 'wait' && s.endedAt === null)) break;
    await sleep(2000);
  }
  assert.ok(view.steps.some(s => s.activityId === 'ask' && s.canceled), `the question's deadline fired: ${JSON.stringify(view.steps.map(s => s.activityId))}`);
  ok(`the engine's history: ${view.steps.map(s => `${s.activityId}${s.endedAt ? (s.canceled ? '(cancelled)' : '') : '(open)'}`).join(' → ')}`);

  await page.goto(`${base}/processes/${proc.id}/instances/${instance.id}`);
  await page.locator('.bpmnv[data-state="ok"] .ap-mark-current').waitFor();
  const marks = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[class*="ap-mark-"]')]
    .map(e => [e.getAttribute('data-element-id'), [...e.classList].find(c => c.startsWith('ap-mark-')).slice('ap-mark-'.length)])));
  assert.deepEqual(marks, { start: 'completed', log: 'completed', ask: 'timer', ask_deadline: 'completed', take_default: 'completed', merge: 'completed', wait: 'current' });
  assert.deepEqual(await page.locator('.bpmnv-legend li').allTextContents(), ['Ran', 'Interrupted by a timer', 'Current']);
  assert.ok(await page.locator('.bjs-powered-by').isVisible(), 'the bpmn.io watermark shows');
  await page.screenshot({ path: path.join(shots, 'instance.png') });
  ok(`the instance page: ${JSON.stringify(marks)}; the watermark shows`);

  await page.goto(`${base}/processes/${proc.id}`);
  await page.getByRole('link', { name: 'e2e-timeout' }).waitFor();
  await page.locator('.bpmnv[data-state="ok"] svg').first().waitFor();
  assert.ok(await page.getByRole('button', { name: 'Start instance' }).isVisible(), 'an owner gets Start instance');
  await page.screenshot({ path: path.join(shots, 'process.png') });
  ok('the process page: its diagram, the instance linked, Start instance for an owner');

  await page.goto(`${base}/f/shop-files/${draft}`);
  await page.getByText('Laid out by termag: this file has no diagram of its own.').waitFor();
  await page.locator('.bpmnv[data-state="ok"] .djs-shape[data-element-id="ask"]').waitFor();
  await page.screenshot({ path: path.join(shots, 'file-view.png') });
  ok('the file view laid out and drew the draft');

  // The Why card and the Approve panel, on a process with a gateway.
  const { process: decide } = await api('POST', '/agent-processes', { space: 'shop-files', slug: 'decide' });
  const decideXml = await readFile(path.join(path.dirname(bpmnFile), 'decide.bpmn'), 'utf8');
  await upload('.termag/processes/decide/drafts/v1.bpmn', Buffer.from(decideXml));
  await api('POST', `/agent-processes/${decide.id}/versions`, { path: '.termag/processes/decide/drafts/v1.bpmn', summary: 'Fix critical and high alerts now' });
  await api('POST', `/agent-processes/${decide.id}/versions/1/approve`, { confirm: true });
  const ended = async (pid) => {
    for (let i = 0; i < 60; i++) {
      const v = await api('GET', `/agent-processes/${decide.id}/instances/${pid}/view`);
      if (v.instance.endedAt) return v;
      await sleep(2000);
    }
    assert.fail(`instance ${pid} did not end`);
  };
  const whyOf = async (pid, shot) => {
    await page.goto(`${base}/processes/${decide.id}/instances/${pid}`);
    const why = page.getByRole('region', { name: 'Why' });
    await why.waitFor();
    await page.locator('.bpmnv[data-state="ok"] svg').first().waitFor();
    await page.screenshot({ path: path.join(shots, shot), fullPage: true });
    return (await why.textContent()) ?? '';
  };
  const { instance: high } = await api('POST', `/agent-processes/${decide.id}/instances`, { businessKey: 'alert-high' });
  const highView = await ended(high.id);
  assert.ok(highView.updates.some(u => u.name === 'severity' && u.value === 'high'), `the step's value is in updates: ${JSON.stringify(highView.updates)}`);
  const why = await whyOf(high.id, 'why-expedite.png');
  // A sentence, with the flow's documentation as the rule, and no expression.
  assert.match(why, /Urgent\? → expedite, because severity is high \(Critical or high counts as urgent\)/);
  assert.doesNotMatch(why, /\$\{/);
  // The output mapping's value is recorded on the instance's scope; it belongs to the step that ran then, not the start.
  assert.doesNotMatch(why.split('Urgent?')[0], /severity/);
  assert.match((await page.getByRole('row').filter({ hasText: 'Read severity' }).textContent()) ?? '', /severity = high/);
  ok(`the Why card: ${why}`);

  // Version 2 fixes only critical alerts; version 3, proposed after it, also changes a log line. Approving 3 leaves 2
  // behind a newer deployed version: superseded, with nothing to approve.
  // Its documentation goes too, so the page puts the condition itself into words.
  const v2 = decideXml.replace("${severity == 'critical' || severity == 'high'}", "${severity == 'critical'}")
    .replace(/\s*<bpmn:documentation>Critical or high counts as urgent\.<\/bpmn:documentation>/, '');
  assert.notEqual(v2, decideXml.replace("${severity == 'critical' || severity == 'high'}", "${severity == 'critical'}"), 'v2 drops the documentation');
  await upload('.termag/processes/decide/drafts/v2.bpmn', Buffer.from(v2));
  await api('POST', `/agent-processes/${decide.id}/versions`, { path: '.termag/processes/decide/drafts/v2.bpmn', summary: 'Fix only critical alerts now' });
  await upload('.termag/processes/decide/drafts/v3.bpmn', Buffer.from(v2.replace('value="fixing now"', 'value="fixing a critical alert now"')));
  await api('POST', `/agent-processes/${decide.id}/versions`, { path: '.termag/processes/decide/drafts/v3.bpmn', summary: 'Fix only critical alerts now, and say so' });
  await page.goto(`${base}/processes/${decide.id}`);
  const panel = page.getByRole('region', { name: 'Waiting for approval' });
  const v3item = panel.locator('.ap-approval').filter({ hasText: 'Version 3' });
  await v3item.getByRole('button', { name: 'Approve and deploy' }).waitFor();
  await v3item.locator('.bpmnv[data-state="ok"] svg').first().waitFor();
  const panelText = (await v3item.textContent()) ?? '';
  assert.match(panelText, /Against version 1/);
  // Counts, with the ids behind Show ids.
  const changes = v3item.locator('.ap-diff-line').filter({ hasText: 'Changes:' });
  assert.equal((await changes.textContent())?.trim(), 'Changes: 1 step, 1 flow Show ids');
  await changes.getByRole('button', { name: 'Show ids' }).click();
  assert.match((await changes.textContent()) ?? '', /expedite/);
  await page.screenshot({ path: path.join(shots, 'approve.png'), fullPage: true });
  await v3item.getByRole('button', { name: 'Approve and deploy' }).click();
  await panel.waitFor({ state: 'detached' });
  await page.getByText('Version 3', { exact: true }).waitFor();
  const versions = page.getByRole('grid', { name: 'Versions' });
  assert.match((await versions.getByRole('row').filter({ hasText: 'Fix only critical alerts now' }).filter({ hasNotText: 'and say so' }).textContent()) ?? '', /superseded/);
  await versions.screenshot({ path: path.join(shots, 'superseded.png') });
  ok(`the Approve panel: ${panelText}; version 3 approved and deployed, version 2 superseded with no Approve`);

  const { instance: later } = await api('POST', `/agent-processes/${decide.id}/instances`, { businessKey: 'alert-high-v3' });
  await ended(later.id);
  const whyLater = await whyOf(later.id, 'why-default.png');
  assert.match(whyLater, /Urgent\? → weekly batch, because none of the other ways matched: severity is high \(expedite is taken only when severity is critical\)/);
  assert.doesNotMatch(whyLater, /\$\{/);
  ok(`the Why card on version 3: ${whyLater}`);

  // What an agent said (`termag process result approve --why …`), beside the pass that routed on it, and the
  // attempt's session, linked from the Why line and the Attempts tab for its owner, archived and still opening.
  // The stack runs no agent turn, so reviewed.bpmn's review is an op.set-vars stand-in that sets the outcome, and
  // the attempt row result keeps (its reason, its run's session) is written here, inside the step's own times.
  const { process: reviewed } = await api('POST', '/agent-processes', { space: 'shop-files', slug: 'reviewed' });
  await upload('.termag/processes/reviewed/drafts/v1.bpmn', await readFile(path.join(path.dirname(bpmnFile), 'reviewed.bpmn')));
  await api('POST', `/agent-processes/${reviewed.id}/versions`, { path: '.termag/processes/reviewed/drafts/v1.bpmn', summary: 'Merge what the reviewer approves' });
  await api('POST', `/agent-processes/${reviewed.id}/versions/1/approve`, { confirm: true });
  const { instance: change } = await api('POST', `/agent-processes/${reviewed.id}/instances`, { businessKey: 'change-42' });
  let rv = null;
  for (let i = 0; i < 60 && !rv?.instance.endedAt; i++) {
    rv = await api('GET', `/agent-processes/${reviewed.id}/instances/${change.id}/view`);
    if (!rv.instance.endedAt) await sleep(2000);
  }
  assert.ok(rv?.instance.endedAt, 'the reviewed instance ended');
  const reviewStep = rv.steps.find(s => s.activityId === 'review');
  const [box] = await api('GET', '/instances');
  assert.ok(box, 'the stack has a box');
  const made = await api('POST', '/projects', { name: `reviewed-${Date.now().toString(36)}`, instanceId: box.id, chatTrusted: true, initialAgent: { enabled: true, provider: 'claude-chat' } });
  const checkout = made.id ?? made.project?.id;
  const iso = (t, plus) => new Date(Date.parse(t.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) + plus).toISOString();
  const said = 'The change only renames a flag, the tests cover both names, and CI is green. <b>Ship</b> it: https://example.invalid';
  // The session as the archive sweep leaves it once the instance has ended: hidden from the sidebar, never archived.
  sql(`SET session_replication_role = replica;
    INSERT INTO workstreams (id, "projectId", name, branch, "explorerArchivedAt", "updatedAt") VALUES ('ws_e2e_review', '${checkout}', 'ap-review-1', 'main', now(), now());
    INSERT INTO automation_runs (id, "automationId", trigger, "scheduledFor", state, "workstreamId") VALUES ('run_e2e_review', 'au_e2e', 'manual', now(), 'done', 'ws_e2e_review');
    INSERT INTO agent_process_attempts (id, "processId", "processInstanceId", "externalTaskId", "activityId", topic, role, "roleVersion", model, effort, "lockUntil", state, outcome, why, "automationRunId", additions, "startedAt", "finishedAt", "sessionArchivedAt")
      VALUES ('att_e2e_review', '${reviewed.id}', '${change.id}', 'task_e2e', 'review', 'agent.reviewer', 'reviewer', 1, 'default', 'default', now(), 'completed', 'approve', '${said}', 'run_e2e_review', '{}', '${iso(reviewStep.startedAt, 50)}', '${iso(reviewStep.endedAt, 0)}', now());`);
  const back = await api('GET', `/agent-processes/${reviewed.id}/instances/${change.id}/view`);
  assert.deepEqual(back.attempts.map(a => [a.why, a.session]), [[said, { projectId: checkout, workstream: 'ap-review-1', archived: true }]]);
  await page.goto(`${base}/processes/${reviewed.id}/instances/${change.id}`);
  const card = page.getByRole('region', { name: 'Why' });
  await card.locator('.ap-why-said').waitFor();
  await page.locator('.bpmnv[data-state="ok"] svg').first().waitFor();
  const line = (await card.locator('.ap-list li').first().textContent()) ?? '';
  assert.match(line, /^Approved\? → merge, because outcome is approve \(The reviewer approved it\)The reviewer said: .*CI is green\. <b>Ship<\/b> it: https:\/\/example\.invalid.*Open its session \(archived\)$/);
  assert.equal(await card.locator('.ap-why-said b, .ap-why-said img').count(), 0, 'the reason is text, never markup');
  assert.deepEqual(await card.locator('.ap-why-said a').allTextContents(), ['Open its session'], 'the URL in the reason is no link');
  await card.screenshot({ path: path.join(shots, 'why-agent-1440.png') });
  await page.getByRole('tab', { name: /Attempts/ }).click();
  const attemptsTable = page.getByRole('grid', { name: 'Attempts' });
  assert.match((await attemptsTable.textContent()) ?? '', /Session.*The reviewer said: .*Open \(archived\)/);
  await page.getByRole('region', { name: 'Details' }).screenshot({ path: path.join(shots, 'attempts-sessions.png') });
  await page.setViewportSize({ width: 420, height: 1000 });
  await card.screenshot({ path: path.join(shots, 'why-agent-narrow.png') });
  await page.setViewportSize({ width: 1440, height: 1000 });
  const href = await card.locator('.ap-why-said a').getAttribute('href');
  assert.ok(href?.endsWith(`/p/${encodeURIComponent(checkout)}?ws=ap-review-1`), href);
  ok(`the Why card with the reviewer's reason and its archived session: ${line}`);
  ok(`screenshots in ${shots}`);
  await context.close();
} finally {
  await browser.close();
}
