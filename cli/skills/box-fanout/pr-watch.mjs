#!/usr/bin/env node
// pr-watch: wait until a pull request has something for its implementer to act on, then print it
// and exit. The lead runs it in the background between follow-ups, so it wakes when the PR moves
// and not before. It is the laptop's stand-in for termag's session follow,
// which will do this server-side once its delivery ships, and it counts the same things as a change.
//
//   node pr-watch.mjs start <owner/repo> <number> [--interval 60] [--settle 90] [--max-wait <s>]
//   node pr-watch.mjs watch <owner/repo> <number> [--interval 60] [--settle 90] [--max-wait <s>]
//                           [--include-mine]
//
// `start` registers the PR and watches it; `watch` only watches a PR already started. The skill
// pre-approves `watch` and not `start`, so the person confirms, by repo and number, every PR the
// watcher reads: a lead steered by a comment can't point the pre-approved command at another PR.
//
// Every review and comment carries `reviewBot`: true when its author is Cursor's or Devin's review
// bot (a GitHub App's bot account, never a person who registered that login), plus its author's
// `association` with the repository. Both are context for the person, never a reason to relay
// unasked: every relay to a box waits for the person's yes (pr-loop.md, "Every relay waits for a
// yes"). --include-mine also reports the person's own comments.
//
// Reads GitHub with the laptop's `gh` (read-only GraphQL). Writes nothing but its state file, which is
// always <tmpdir>/termag-pr-watch/<hash of owner/repo#number>.json, in a user-only directory: the path
// takes no argument, so nothing a comment or a reply says can point the write elsewhere.
// Exit 0: changes, printed as JSON. 2: the PR merged or closed. 3: --max-wait passed with no change.
// 4: changes, printed as JSON, and a loop limit reached (`limit`): the 12th report on this PR, or a
// check that has now failed on 3 heads. The counts live in the state file, so they survive a lead
// that loses track, and they span heads. The lead stops the loop on 4 and tells the person.
// 5: the registration lapsed (a day after its last start) while watching: start again, which asks.
// 1: an error. The state file holds what was last reported, so the next run reports only what's new;
// with no state file, the first read reports the PR as it stands (failures, open threads, all green).
// It reads the newest 100 review threads and 20 comments a thread, and the head's first 100 checks;
// past those, `status.incomplete` says so, and all green is never claimed on a partial list.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync, mkdirSync, chmodSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { visible } from './hidden.mjs';

const args = process.argv.slice(2);

// Every relayed text goes to a box inside one of these, built here rather than by the lead, so the
// escaping is code: &, <, >, " and ' are entities in the text and in both attributes, so nothing in
// a body, a login or a file path (GitHub allows " and > in one) can close the tag or open another,
// and a block fits inside a single-quoted shell argument, where the person's confirm shows it.
// Hidden characters are spelled out as [U+XXXX] (hidden.mjs), so the person's confirm shows the
// same string the box gets.
const esc = v => visible(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const wrap = (author, source, text) => `<github-text author="${esc(author)}" source="${esc(source)}">\n${esc(text)}\n</github-text>`;

// The helpers below read only drafts: files the lead wrote in this script's own user-only drafts
// directory, named by a plain name, never a path and never stdin. This script runs without a prompt,
// so nothing a comment or a reply says can point it at a file elsewhere (a key, a token) and print it.
//   pr-watch.mjs --drafts                       print the drafts directory (made 0700 if missing)
//   pr-watch.mjs --wrap <author> <source> <draft>  the draft as a <github-text> block, for text that
//                                               didn't come from the watcher (the reviewer's findings)
//   pr-watch.mjs --quote <draft>                 the draft as one POSIX single-quoted shell word, for a
//                                               `termag ask` message: every ' as '\'' so nothing can end
//                                               the quote, and hidden characters spelled out
const draftsDir = join(tmpdir(), 'termag-pr-watch', 'drafts');
function ownDrafts() {
  mkdirSync(draftsDir, { recursive: true, mode: 0o700 });
  for (const d of [dirname(draftsDir), draftsDir]) {
    const st = lstatSync(d);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${d} is not a plain directory`);
    chmodSync(d, 0o700);
  }
}
function readDraft(name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name ?? '') || name.includes('..')) throw new Error(`a draft is a plain name in ${draftsDir}, not a path: ${name}`);
  ownDrafts();
  const p = join(draftsDir, name);
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (!st || !st.isFile()) throw new Error(`no draft named ${name} in ${draftsDir}`);
  return readFileSync(p, 'utf8');
}
// Wait for the write to drain before exiting: on a pipe, an exit right away drops what's still buffered.
const print = text => new Promise(done => process.stdout.write(text, done));
if (['--drafts', '--quote', '--wrap'].includes(args[0])) {
  try {
    if (args[0] === '--drafts') {
      if (args.length !== 1) throw new Error('usage: pr-watch.mjs --drafts');
      ownDrafts();
      await print(draftsDir + '\n');
    } else if (args[0] === '--quote') {
      if (args.length !== 2) throw new Error('usage: pr-watch.mjs --quote <draft>');
      const text = visible(readDraft(args[1]).replace(/\s+$/, ''));
      await print(`'${text.replace(/'/g, "'\\''")}'\n`);
    } else {
      if (args.length !== 4) throw new Error('usage: pr-watch.mjs --wrap <author> <source> <draft>');
      // The author and source are labels the lead types, never text from GitHub: plain words only, so
      // nothing a check name or a comment holds is ever put in this pre-approved command's arguments.
      for (const label of [args[1], args[2]]) {
        if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(label)) throw new Error(`--wrap labels are plain words (letters, digits, space . _ -): ${label}`);
      }
      await print(wrap(args[1], args[2], readDraft(args[3]).trim()) + '\n');
    }
  } catch (e) {
    console.error(`pr-watch: ${e.message}`);
    process.exit(1);
  }
  process.exit(0);
}
const flag = (name, dflt) => {
  const i = args.indexOf(name);
  if (i === -1) return dflt;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const mode = args.shift();
if (mode !== 'start' && mode !== 'watch') {
  console.error('usage: pr-watch.mjs start|watch <owner/repo> <number> [--interval 60] [--settle 90] [--max-wait <s>] [--include-mine]');
  process.exit(1);
}
const includeMine = args.includes('--include-mine');
if (includeMine) args.splice(args.indexOf('--include-mine'), 1);
const interval = Number(flag('--interval', '60')) * 1000;
const settle = Number(flag('--settle', '90')) * 1000;
const maxWait = flag('--max-wait', null);
const [repo, numArg] = args;
const number = Number(numArg);
if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !Number.isInteger(number) || number <= 0) {
  console.error('usage: pr-watch.mjs start|watch <owner/repo> <number> [--interval 60] [--settle 90] [--max-wait <s>] [--include-mine]');
  process.exit(1);
}
const [owner, name] = repo.split('/');
// Anything left over is a flag this script doesn't take (such as --state or --trust): refuse it
// rather than ignore it, so a run never looks like it widened something it didn't.
if (args.length !== 2) {
  console.error(`pr-watch: unknown arguments: ${args.slice(2).join(' ')} (the state file is always under ${join(tmpdir(), 'termag-pr-watch')})`);
  process.exit(1);
}
const stateDir = join(tmpdir(), 'termag-pr-watch');
// The PR's identity, as GitHub compares it (case-insensitively). The file is named by its hash, so
// no two PRs share one (`acme/tools-api#7` and `acme-tools/api#7` did, as <owner>-<repo>-<n>), and the
// registration holds the identity itself, checked on every load.
const prKey = `${owner}/${name}#${number}`.toLowerCase();
const statePath = join(stateDir, `${createHash('sha256').update(prKey).digest('hex').slice(0, 32)}.json`);

const QUERY = `query($owner:String!,$name:String!,$number:Int!){
  viewer{login}
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    url state isDraft mergeable reviewDecision headRefOid
    commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){totalCount nodes{
      __typename
      ... on CheckRun{name status conclusion isRequired(pullRequestNumber:$number) checkSuite{workflowRun{databaseId}}}
      ... on StatusContext{context state isRequired(pullRequestNumber:$number)}
    }}}}}}
    reviews(last:30){nodes{id state body authorAssociation author{login __typename}}}
    comments(last:30){nodes{id body authorAssociation author{login __typename}}}
    reviewThreads(last:100){totalCount nodes{id isResolved path line comments(last:20){totalCount nodes{id body authorAssociation author{login __typename}}}}}
  }}
}`;

// A check's name comes from whichever app or workflow posted it: shown as one capped line, never a
// message. Its full name stays its identity (`id`), so two names that only differ past the cap stay two.
const checkName = n => visible((n ?? '').replace(/[\r\n\t]+/g, ' ').trim()).slice(0, 100);

function read() {
  const out = execFileSync('gh', ['api', 'graphql', '-f', `query=${QUERY}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${number}`], { encoding: 'utf8' });
  const data = JSON.parse(out).data;
  const pr = data.repository?.pullRequest;
  if (!pr) throw new Error(`${repo}#${number} not found`);
  const contexts = pr.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
  const incomplete = [];
  if (contexts && contexts.totalCount > contexts.nodes.length) incomplete.push(`checks: read ${contexts.nodes.length} of ${contexts.totalCount}`);
  if (pr.reviewThreads.totalCount > pr.reviewThreads.nodes.length) incomplete.push(`review threads: read the newest ${pr.reviewThreads.nodes.length} of ${pr.reviewThreads.totalCount}`);
  if (pr.reviewThreads.nodes.some(t => t.comments.totalCount > t.comments.nodes.length)) incomplete.push('some threads: read only their newest 20 comments');
  const checks = (contexts?.nodes ?? []).map(c =>
    c.__typename === 'CheckRun'
      ? { id: c.name, name: checkName(c.name), runId: c.checkSuite?.workflowRun?.databaseId ?? null, done: c.status === 'COMPLETED', failed: ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(c.conclusion), required: c.isRequired }
      : { id: c.context, name: checkName(c.context), runId: null, done: !['PENDING', 'EXPECTED'].includes(c.state), failed: ['FAILURE', 'ERROR'].includes(c.state), required: c.isRequired });
  return { viewer: data.viewer.login, pr, checks, checksComplete: !contexts || contexts.totalCount <= contexts.nodes.length,
    threadsComplete: pr.reviewThreads.totalCount <= pr.reviewThreads.nodes.length, incomplete };
}

const short = s => (s ?? '').trim().replace(/\s+/g, ' ').slice(0, 600);
const isBot = login => /cursor|bugbot/i.test(login ?? '');
// GraphQL names a GitHub App's bot by its slug (`cursor`), with __typename Bot.
const REVIEW_BOTS = new Set(['cursor', 'devin-ai-integration']);
const reviewBot = author => author?.__typename === 'Bot' && REVIEW_BOTS.has((author.login ?? '').toLowerCase());

// What changed since `seen`, in the order the implementer should care about it.
function diff({ viewer, pr, checks, checksComplete, threadsComplete }, seen) {
  const mine = login => !includeMine && login === viewer;
  const sameHead = seen.head === pr.headRefOid;
  const seenFailed = new Set(sameHead ? seen.failed : []);
  const failed = checks.filter(c => c.failed);
  // A state file from before v2 holds capped names; match those by label once, so an update doesn't replay them.
  const newFailed = failed.filter(c => !seenFailed.has(c.id) && !(seen.v !== 2 && seenFailed.has(c.name)))
    .sort((a, b) => Number(b.required) - Number(a.required));
  const allGreen = checksComplete && checks.length > 0 && checks.every(c => c.done && !c.failed);
  const unresolved = pr.reviewThreads.nodes.filter(t => !t.isResolved).length;
  // Ready to merge can come from a thread being resolved, which adds no comment, so it is a change of its own.
  // Never on a draft, or when older threads weren't read and could still be unresolved.
  const ready = allGreen && !pr.isDraft && threadsComplete && pr.reviewDecision === 'APPROVED' && unresolved === 0 && pr.mergeable !== 'CONFLICTING';
  const seenIds = new Set(seen.ids);
  const reviews = pr.reviews.nodes.filter(r => !seenIds.has(r.id) && !mine(r.author?.login) && (r.state !== 'COMMENTED' || r.body.trim()));
  const comments = pr.comments.nodes.filter(c => !seenIds.has(c.id) && !mine(c.author?.login));
  const threadComments = pr.reviewThreads.nodes.flatMap(t => t.comments.nodes
    .filter(c => !seenIds.has(c.id) && !mine(c.author?.login))
    .map(c => ({ thread: t.id, resolved: t.isResolved, path: esc(t.path), line: t.line, author: c.author?.login, association: c.authorAssociation, reviewBot: reviewBot(c.author), bugbot: isBot(c.author?.login),
      relay: wrap(c.author?.login, `thread on ${t.path}${t.line ? `:${t.line}` : ''}`, short(c.body)) })));
  const changes = {};
  // A failed check carries its name as a ready relay block, and for a GitHub Actions run the command
  // that fetches its failing log, with the repository named, since the laptop is often in another repo.
  if (newFailed.length) changes.failedChecks = newFailed.map(c => ({
    name: esc(c.name), required: c.required, relay: wrap('ci', 'failed check', c.name),
    ...(Number.isInteger(c.runId) ? { runId: c.runId, logCommand: `gh run view ${c.runId} --repo ${owner}/${name} --log-failed` } : {}),
  }));
  if (allGreen && !(sameHead && seen.green)) changes.allGreen = true;
  if (pr.mergeable === 'CONFLICTING' && !(sameHead && seen.conflict)) changes.conflict = true;
  if (pr.reviewDecision === 'APPROVED' && seen.decision !== 'APPROVED') changes.approved = true;
  if (ready && !(sameHead && seen.ready)) changes.readyToMerge = true;
  if (reviews.length) changes.reviews = reviews.map(r => ({ author: r.author?.login, association: r.authorAssociation, reviewBot: reviewBot(r.author), state: r.state, relay: wrap(r.author?.login, `review (${r.state})`, short(r.body)) }));
  if (comments.length) changes.comments = comments.map(c => ({ author: c.author?.login, association: c.authorAssociation, reviewBot: reviewBot(c.author), relay: wrap(c.author?.login, 'comment', short(c.body)) }));
  if (threadComments.length) changes.threadComments = threadComments;
  // The distinct heads each check name has failed on, across heads. A head counts once per name,
  // however many same-named checks fail on it or however often one is rerun there.
  // No prototype: a check named `constructor` or `__proto__` is a key like any other.
  const failRounds = Object.create(null);
  for (const [id, heads] of Object.entries(seen.failRounds ?? {})) if (Array.isArray(heads)) failRounds[id] = heads;
  for (const c of failed) {
    const heads = failRounds[c.id] ?? [];
    if (!heads.includes(pr.headRefOid)) failRounds[c.id] = [...heads, pr.headRefOid].slice(-MAX_FAIL_ROUNDS);
  }
  const next = {
    v: 2,
    registered: true,
    pr: prKey,
    startedAt: seen.startedAt,
    reports: seen.reports ?? 0,
    failRounds,
    head: pr.headRefOid,
    failed: failed.map(c => c.id),
    green: allGreen,
    conflict: pr.mergeable === 'CONFLICTING',
    decision: pr.reviewDecision,
    ready,
    // The person's own items stay unseen when skipped, so a later --include-mine run still reports them.
    ids: [...pr.reviews.nodes, ...pr.comments.nodes, ...pr.reviewThreads.nodes.flatMap(t => t.comments.nodes)]
      .filter(x => !mine(x.author?.login)).map(x => x.id),
  };
  return { changes, next };
}

function status({ pr, checks, incomplete }) {
  return {
    url: pr.url, state: pr.state, isDraft: pr.isDraft, head: pr.headRefOid, mergeable: pr.mergeable,
    reviewDecision: pr.reviewDecision,
    checks: { total: checks.length, pending: checks.filter(c => !c.done).length, failed: checks.filter(c => c.failed).map(c => c.name) },
    unresolvedThreads: pr.reviewThreads.nodes.filter(t => !t.isResolved).length,
    ...(incomplete.length ? { incomplete } : {}),
  };
}

const empty = { head: null, failed: [], green: false, conflict: false, decision: null, ready: false, ids: [], reports: 0, failRounds: {} };
const MAX_REPORTS = 12;
const MAX_FAIL_ROUNDS = 3;
const REGISTRATION_MS = 24 * 3600_000;
// The directory is this script's own: refuse a symlink in place of it or of the file.
function ownDir() {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(stateDir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${stateDir} is not a plain directory`);
  chmodSync(stateDir, 0o700);
}
// Write the whole file or none of it: a temp file beside it, then a rename over it.
function writeState(state) {
  const tmp = `${statePath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, statePath);
}
function loadSeen() {
  const notStarted = `${owner}/${name}#${number} isn't started: run \`pr-watch.mjs start ${owner}/${name} ${number}\`, which asks the person`;
  try {
    ownDir();
    const st = lstatSync(statePath, { throwIfNoEntry: false });
    if (mode === 'start') {
      // Starting a PR already started (again after a compact, say) keeps its state: what was reported
      // and the loop-limit counts. Only a PR with no valid state begins fresh, from the PR as it stands.
      if (st && !st.isFile()) throw new Error(`${statePath} is not a plain file`);
      let state = null;
      // Only the parse decides whether the state is valid: a write that fails below is an error, never
      // a reason to start fresh and lose the counts.
      if (st) try { state = JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* not valid: start fresh */ }
      const kept = state?.registered === true && state.pr === prKey;
      // The person confirmed this PR again: renew its registration, keeping everything else.
      const next = kept ? { ...empty, ...state, startedAt: Date.now() } : { ...empty, registered: true, pr: prKey, startedAt: Date.now() };
      writeState(next);
      return next;
    }
    if (!st) throw new Error(notStarted);
    if (!st.isFile()) throw new Error(`${statePath} is not a plain file`);
    let state;
    // Never echo the file: a state that doesn't parse can't show it was started, so it needs a start.
    try { state = JSON.parse(readFileSync(statePath, 'utf8')); } catch { throw new Error(notStarted); }
    if (state?.registered !== true || state.pr !== prKey) throw new Error(notStarted);
    // A registration lasts a day from its last start: a PR confirmed long ago, in another session, isn't
    // a yes for this one. Starting it again (the person confirms) renews it and keeps its state.
    if (!Number.isFinite(state.startedAt) || Date.now() - state.startedAt > REGISTRATION_MS) {
      throw new Error(`${prKey}'s watch was started over a day ago: run \`pr-watch.mjs start ${owner}/${name} ${number}\` again, which asks the person`);
    }
    return { ...empty, ...state };
  } catch (e) {
    console.error(`pr-watch: ${e.message}`);
    process.exit(1);
  }
}
const seen = loadSeen();
const started = Date.now();
function ended(snap) {
  // A merged or closed PR is done: drop its registration, so no later watch reads it without a new start.
  try { writeState({ ...seen, registered: false }); } catch { /* best effort */ }
  console.log(JSON.stringify({ ended: snap.pr.state, status: status(snap) }, null, 2));
  process.exit(2);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
let errors = 0;

for (;;) {
  // The registration's day is checked on every poll, not just at the start, so a watch left running
  // stops reading the PR when it lapses.
  if (Date.now() - seen.startedAt > REGISTRATION_MS) {
    console.error(`pr-watch: ${prKey}'s watch was started over a day ago: run \`pr-watch.mjs start ${owner}/${name} ${number}\` again, which asks the person`);
    process.exit(5);
  }
  let snap;
  try {
    snap = read();
    errors = 0;
  } catch (e) {
    if (++errors >= 5) { console.error(`pr-watch: ${e.message}`); process.exit(1); }
    await sleep(Math.min(interval * 2 ** errors, 15 * 60_000));
    continue;
  }
  if (snap.pr.state !== 'OPEN') ended(snap);
  if (Object.keys(diff(snap, seen).changes).length) {
    // Let a burst settle (a Bugbot pass posts several threads, a CI run fails several checks), then
    // report it as one; a failure on a head pushed over in the meantime is gone from the re-read.
    await sleep(settle);
    try { snap = read(); } catch { /* report what the first read saw */ }
    if (snap.pr.state !== 'OPEN') ended(snap);
    const { changes, next } = diff(snap, seen);
    if (Object.keys(changes).length) {
      next.reports += 1;
      const stuck = Object.entries(next.failRounds).filter(([, heads]) => heads.length >= MAX_FAIL_ROUNDS).map(([id]) => esc(checkName(id)));
      const limit = next.reports >= MAX_REPORTS || stuck.length
        ? { reports: next.reports, ...(next.reports >= MAX_REPORTS ? { maxReports: MAX_REPORTS } : {}), ...(stuck.length ? { failingOn3Heads: stuck } : {}) }
        : null;
      ownDir();
      writeState(next);
      console.log(JSON.stringify({ changes, ...(limit ? { limit } : {}), status: status(snap), state: statePath }, null, 2));
      process.exit(limit ? 4 : 0);
    }
  }
  if (maxWait && Date.now() - started > Number(maxWait) * 1000) {
    console.log(JSON.stringify({ changes: null, status: status(snap) }, null, 2));
    process.exit(3);
  }
  await sleep(interval);
}
