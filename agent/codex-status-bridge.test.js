'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { RpcClient, trackPrMilestones, mergedPrUrl, effectiveCwd } = require('./codex-status-bridge');

test('Codex sends the W3C parent in the JSON-RPC envelope and leaves unrelated requests alone', async () => {
  const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
  const sent = [];
  const rpc = new RpcClient({ send: text => sent.push(JSON.parse(text)) }, () => {});
  const traced = rpc.request('turn/start', { threadId: 'thread-1' }, traceparent);
  const plain = rpc.request('thread/list', {});
  assert.deepEqual(sent, [
    { jsonrpc: '2.0', id: 1, method: 'turn/start', params: { threadId: 'thread-1' }, trace: { traceparent } },
    { jsonrpc: '2.0', id: 2, method: 'thread/list', params: {} },
  ]);
  rpc.handleMessage('{"id":1,"result":{}}');
  rpc.handleMessage('{"id":2,"result":[]}');
  await Promise.all([traced, plain]);
});

test('a request the app server never answers times out instead of wedging the caller', async () => {
  const rpc = new RpcClient({ send: () => {} }, () => {});
  await assert.rejects(rpc.request('thread/turns/list', {}, undefined, 10), /timed out after 10ms/);
  // A late answer for a timed-out id is ignored rather than resolved twice.
  assert.doesNotThrow(() => rpc.handleMessage('{"id":1,"result":{"data":[]}}'));
});

test('Codex pane reports successful PR commands from the turn that just ended', async () => {
  const calls = [];
  const milestones = [];
  const pr = 'https://github.com/org/repo/pull/17';
  const shellItem = (command, aggregatedOutput, exitCode = 0) => ({
    type: 'commandExecution',
    status: 'completed',
    command: `/bin/zsh -lc '${command}'`,
    commandActions: [{ type: 'unknown', command }],
    aggregatedOutput,
    exitCode,
  });
  const turn = {
    id: 'new-turn',
    completedAt: Math.floor(Date.now() / 1000) + 60,
    items: [
      shellItem('gh pr create --draft', pr),
      shellItem('/home/u/.local/bin/termag-pr-create title.txt body.md', pr.replace('17', '18')),
      shellItem('cd repo && gh pr merge 17 --squash', `✓ Squashed and merged pull request org/repo#17 (see ${pr.replace('17', '16')})`),
      shellItem('gh pr create', `a pull request already exists: ${pr}`, 1),
      shellItem('gh pr merge 19 --auto', '✓ Pull request org/repo#19 will be automatically merged'),
      shellItem('gh pr view 17', pr),
      { ...shellItem('gh pr create', pr), status: 'declined' },
    ],
  };
  const verified = [];
  const observer = trackPrMilestones({
    request: async (method, params) => {
      calls.push({ method, ...params });
      return { data: [{ id: 'queued-turn', completedAt: null, items: [] }, turn] };
    },
  }, milestone => milestones.push(milestone), {
    // No gh in the test: only the items the classifier could not settle reach it.
    verifyMerged: async (item) => { verified.push(item.command); return null; },
  });
  const note = (type, threadId = 'pane-thread') => observer({
    method: 'thread/status/changed', params: { threadId, status: { type } },
  });
  await note('idle');
  await note('active');
  await note('active');
  await note('idle', 'another-thread');
  await note('idle');
  await note('idle');
  assert.deepEqual(calls, [{ method: 'thread/turns/list', threadId: 'pane-thread', limit: 10, itemsView: 'full' }]);
  assert.deepEqual(milestones, [
    { kind: 'pr_created', url: pr },
    { kind: 'pr_created', url: pr.replace('17', '18') },
    { kind: 'pr_merged', url: pr },
  ]);
  assert.deepEqual(verified, [
    "/bin/zsh -lc 'gh pr merge 19 --auto'",
    "/bin/zsh -lc 'gh pr view 17'",
  ], 'only what the classifier could not settle is verified');

  await note('active');
  await note('idle');
  assert.equal(milestones.length, 3, 'does not report the same turn twice');
  turn.id = 'old-turn';
  turn.completedAt = 0;
  await note('active');
  await note('idle');
  assert.equal(milestones.length, 3, 'does not replay the previous turn after an incomplete one');
});

test('Codex pane confirms a merge from the PR itself when the CLI printed nothing', async () => {
  const pr = 'https://github.com/org/repo/pull/17';
  // gh's merge success line is TTY-only; Codex's shell tool has none, so a
  // merge that worked leaves no output for the classifier to read.
  const turn = {
    id: 'new-turn',
    completedAt: Math.floor(Date.now() / 1000) + 60,
    items: [{
      type: 'commandExecution',
      status: 'completed',
      command: "/bin/zsh -lc 'cd repo && gh pr merge 17 --squash'",
      aggregatedOutput: null,
      exitCode: 0,
    }],
  };
  const milestones = [];
  const observer = trackPrMilestones({ request: async () => ({ data: [turn] }) }, milestone => milestones.push(milestone), {
    verifyMerged: async () => ({ kind: 'pr_merged', url: pr }),
  });
  const note = type => observer({ method: 'thread/status/changed', params: { threadId: 'pane-thread', status: { type } } });
  await note('active');
  await note('idle');
  assert.deepEqual(milestones, [{ kind: 'pr_merged', url: pr }]);
});

// Pin the clock so the retry runs seconds after the failed window: the turn it
// names is then in the past, as a real completed turn is, and the retry has to
// rely on the failed window rather than a new one swallowing the turn.
async function atFixedTime(run) {
  const realNow = Date.now;
  const start = 1_800_000_000_000;
  let clock = start;
  Date.now = () => clock;
  try {
    await run({ start, advance: ms => { clock += ms; } });
  } finally {
    Date.now = realNow;
  }
}

test('a failed milestone report is retried before a fresh turn that finished meanwhile', async () => {
  await atFixedTime(async ({ start, advance }) => {
    const owedUrl = 'https://github.com/org/repo/pull/17';
    const freshUrl = 'https://github.com/org/repo/pull/18';
    const t = Math.floor(start / 1000);
    const shellItem = url => ({
      type: 'commandExecution',
      status: 'completed',
      command: "/bin/zsh -lc 'gh pr create --draft'",
      aggregatedOutput: url,
      exitCode: 0,
    });
    const owedTurn = { id: 'new-turn', completedAt: t + 2, items: [shellItem(owedUrl)] };
    const freshTurn = { id: 'fresh-turn', completedAt: t + 6, items: [shellItem(freshUrl)] };
    let turns = [owedTurn];
    const posted = [];
    let failed = false;
    // The retry's page holds both the turn it owes and a fresh completion, so
    // the owed turn has to be posted first and the fresh one after it.
    const observer = trackPrMilestones({ request: async () => ({ data: [...turns] }) }, async (milestone) => {
      if (!failed) { failed = true; throw new Error('status endpoint down'); }
      posted.push(milestone);
    }, { verifyMerged: async () => null });
    const note = type => observer({ method: 'thread/status/changed', params: { threadId: 'pane-thread', status: { type } } });
    await note('active');
    advance(3000);
    await assert.rejects(note('idle'), /status endpoint down/);
    // A fresh turn finishes before the retry.
    turns = [owedTurn, freshTurn];
    // The failed window survives, so the owed turn is still in it.
    advance(5000);
    await note('active');
    advance(1000);
    await note('idle');
    assert.deepEqual(posted, [{ kind: 'pr_created', url: owedUrl }, { kind: 'pr_created', url: freshUrl }]);
    assert.equal(posted.filter(milestone => milestone.url === owedUrl).length, 1, 'the owed turn posts exactly once');
  });
});

test('a failed turn read is retried on the next idle instead of lost', async () => {
  await atFixedTime(async ({ start, advance }) => {
    const pr = 'https://github.com/org/repo/pull/17';
    const turn = {
      id: 'new-turn',
      completedAt: Math.floor(start / 1000) + 2,
      items: [{ type: 'commandExecution', status: 'completed', command: "/bin/zsh -lc 'gh pr create --draft'", aggregatedOutput: pr, exitCode: 0 }],
    };
    const posted = [];
    let reads = 0;
    const observer = trackPrMilestones({
      request: async () => {
        reads += 1;
        if (reads === 1) throw new Error('app server gone');
        return { data: [turn] };
      },
    }, milestone => posted.push(milestone), { verifyMerged: async () => null });
    const note = type => observer({ method: 'thread/status/changed', params: { threadId: 'pane-thread', status: { type } } });
    await note('active');
    advance(3000);
    await assert.rejects(note('idle'), /app server gone/);
    advance(5000);
    await note('active');
    await note('idle');
    assert.deepEqual(posted, [{ kind: 'pr_created', url: pr }]);
  });
});

test('a retry posts the turn it owes before a newer turn that finished meanwhile', async () => {
  await atFixedTime(async ({ start, advance }) => {
    const mine = 'https://github.com/org/repo/pull/17';
    const newer = 'https://github.com/org/repo/pull/18';
    const shellItem = url => ({
      type: 'commandExecution', status: 'completed', command: "/bin/zsh -lc 'gh pr create --draft'", aggregatedOutput: url, exitCode: 0,
    });
    const first = { id: 'turn-a', completedAt: Math.floor(start / 1000) + 1, items: [shellItem(mine)] };
    const second = { id: 'turn-b', completedAt: Math.floor(start / 1000) + 4, items: [shellItem(newer)] };
    const turns = [first];
    const posted = [];
    let failed = false;
    const observer = trackPrMilestones({ request: async () => ({ data: [...turns].reverse() }) }, async (milestone) => {
      if (!failed) { failed = true; throw new Error('status endpoint down'); }
      posted.push(milestone);
    }, { verifyMerged: async () => null });
    const note = type => observer({ method: 'thread/status/changed', params: { threadId: 'pane-thread', status: { type } } });
    await note('active');
    advance(2000);
    await assert.rejects(note('idle'), /status endpoint down/);
    // The next turn runs and finishes before the retry.
    turns.push(second);
    advance(3000);
    await note('active');
    advance(1000);
    await note('idle');
    assert.deepEqual(posted, [{ kind: 'pr_created', url: mine }, { kind: 'pr_created', url: newer }]);
  });
});

test('overlapping idles post an owed turn exactly once without dropping milestones', async () => {
  // Idle notifications are not awaited by the caller, so a second one can
  // arrive while the first is still posting the turn it owes. Both must not
  // shift the same owed list: that duplicates a post and drops the rest.
  const created = { kind: 'pr_created', url: 'https://github.com/org/repo/pull/17' };
  const merged = { kind: 'pr_merged', url: 'https://github.com/org/repo/pull/18' };
  const shellItem = command => ({
    type: 'commandExecution', status: 'completed', command: `/bin/zsh -lc '${command}'`, aggregatedOutput: null, exitCode: 0,
  });
  const turn = {
    id: 'new-turn',
    completedAt: Math.floor(Date.now() / 1000) + 60,
    items: [shellItem('gh pr create --draft'), shellItem('gh pr merge 18 --squash')],
  };
  const posted = [];
  let releaseFirst;
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  let firstPosting;
  const inFirstPost = new Promise(resolve => { firstPosting = resolve; });
  const observer = trackPrMilestones({ request: async () => ({ data: [turn] }) }, async (milestone) => {
    posted.push(milestone);
    if (posted.length === 1) { firstPosting(); await gate; }
  }, { verifyMerged: async item => (item.command.includes('merge') ? merged : created) });
  const note = type => observer({ method: 'thread/status/changed', params: { threadId: 'pane-thread', status: { type } } });
  await note('active');
  const firstIdle = note('idle');
  await inFirstPost; // the first idle holds the owed turn's first milestone in flight
  const secondIdle = note('idle'); // overlapping idle, before the first settles
  releaseFirst();
  await Promise.all([firstIdle, secondIdle]);
  assert.deepEqual(posted, [created, merged]);
});

test('a PR opened while an earlier merge is being verified is still posted exactly once', async () => {
  // Merge verification can wait up to 10s on `gh pr view`. Turns B and C can
  // finish and go idle meanwhile; their reads must not both settle on C, or B's
  // PR never reaches its workstream.
  await atFixedTime(async ({ start, advance }) => {
    const t = Math.floor(start / 1000);
    const pr = n => `https://github.com/org/repo/pull/${n}`;
    const shellItem = (command, aggregatedOutput = null) => ({
      type: 'commandExecution', status: 'completed', command: `/bin/zsh -lc '${command}'`, aggregatedOutput, exitCode: 0,
    });
    const turnA = { id: 'turn-a', completedAt: t + 1, items: [shellItem('gh pr merge 16 --squash')] };
    const turnB = { id: 'turn-b', completedAt: t + 3, items: [shellItem('gh pr create --draft', pr(18))] };
    const turnC = { id: 'turn-c', completedAt: t + 5, items: [shellItem('ls')] };
    const completed = [];
    const reads = [];
    const posted = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let startedVerify;
    const verifying = new Promise(resolve => { startedVerify = resolve; });
    const observer = trackPrMilestones({
      // The app server lists the newest `limit` turns; slice models that page.
      request: async (method, params) => {
        reads.push({ method, params });
        return { data: completed.slice(-(params.limit ?? 2)) };
      },
    }, milestone => posted.push(milestone), {
      verifyMerged: async () => {
        startedVerify();
        await gate;
        return { kind: 'pr_merged', url: pr(16) };
      },
    });
    const note = type => observer({ method: 'thread/status/changed', params: { threadId: 'pane-thread', status: { type } } });

    completed.push(turnA);
    await note('active'); // window opens at t
    advance(1000);
    const idleA = note('idle'); // reads A, then blocks verifying its merge
    await verifying;

    completed.push(turnB);
    advance(1000);
    await note('active');
    advance(1000);
    const idleB = note('idle'); // B queued behind A's merge verification

    completed.push(turnC);
    advance(1000);
    await note('active');
    advance(1000);
    const idleC = note('idle'); // C queued too

    release();
    await Promise.all([idleA, idleB, idleC]);
    assert.deepEqual(posted, [
      { kind: 'pr_merged', url: pr(16) },
      { kind: 'pr_created', url: pr(18) },
    ]);
    assert.equal(posted.filter(milestone => milestone.url === pr(18)).length, 1, 'the middle turn posts its PR once');
    // Each idle captures its own read, and every read must reach back to its
    // turn even when a later page is what comes back.
    assert.equal(reads.length, 3);
    assert.ok(reads.every(read => read.method === 'thread/turns/list'));
    assert.ok(reads.every(read => read.params.limit > 1 && read.params.threadId === 'pane-thread'));
  });
});

test('a queued turn finishing in its predecessor\'s second still posts its PR', async () => {
  // The active window starts at a whole second, so a turn that starts in the
  // second its predecessor finished shares that number. While the predecessor
  // is still under merge verification it is neither owed nor settled; both
  // idles used to select it and the second capture was dropped.
  await atFixedTime(async ({ start, advance }) => {
    const t = Math.floor(start / 1000);
    const pr = n => `https://github.com/org/repo/pull/${n}`;
    const shellItem = command => ({
      type: 'commandExecution', status: 'completed', command: `/bin/zsh -lc '${command}'`, aggregatedOutput: null, exitCode: 0,
    });
    const turnA = { id: 'turn-a', completedAt: t + 1, items: [shellItem('gh pr merge 16 --squash')] };
    const turnB = { id: 'turn-b', completedAt: t + 2, items: [shellItem('gh pr create --draft')] };
    const completed = [];
    const posted = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let startedVerify;
    const verifying = new Promise(resolve => { startedVerify = resolve; });
    const observer = trackPrMilestones({
      request: async (method, params) => ({ data: completed.slice(-(params.limit ?? 2)) }),
    }, milestone => posted.push(milestone), {
      verifyMerged: async (item) => {
        if (!item.command.includes('merge')) return { kind: 'pr_created', url: pr(18) };
        startedVerify();
        await gate;
        return { kind: 'pr_merged', url: pr(16) };
      },
    });
    const note = type => observer({ method: 'thread/status/changed', params: { threadId: 'pane-thread', status: { type } } });

    completed.push(turnA);
    await note('active'); // window opens at t
    advance(1000); // t+1, turn A's completion second
    const idleA = note('idle'); // reads A, then blocks verifying its merge
    await verifying;

    completed.push(turnB);
    // B starts in A's completion second, so its window rounds back to t+1 and
    // its page still contains A while A's verification is pending.
    await note('active');
    advance(1000);
    const idleB = note('idle');

    release();
    await Promise.all([idleA, idleB]);
    assert.deepEqual(posted, [
      { kind: 'pr_merged', url: pr(16) },
      { kind: 'pr_created', url: pr(18) },
    ]);
    assert.equal(posted.filter(milestone => milestone.url === pr(18)).length, 1, 'the queued turn posts its PR exactly once');
  });
});

test('a merge named only inside a heredoc body is a file write, not a merge', async () => {
  const command = [
    "cat > notes.md <<'EOF'",
    'cd repo && gh pr merge 17 --squash',
    'EOF',
  ].join('\n');
  const turn = {
    id: 'doc-turn',
    completedAt: Math.floor(Date.now() / 1000) + 60,
    items: [{
      type: 'commandExecution', status: 'completed',
      command: `/bin/zsh -lc '${command}'`, aggregatedOutput: '', exitCode: 0,
    }],
  };
  const posted = [];
  let verified = 0;
  const observer = trackPrMilestones({ request: async () => ({ data: [turn] }) }, milestone => posted.push(milestone), {
    verifyMerged: async () => {
      verified += 1;
      return { kind: 'pr_merged', url: 'https://github.com/org/repo/pull/17' };
    },
  });
  const note = type => observer({ method: 'thread/status/changed', params: { threadId: 'pane-thread', status: { type } } });
  await note('active');
  await note('idle');
  assert.equal(verified, 0, 'a file write never reaches the merge verifier');
  assert.deepEqual(posted, []);
});

test('merge verification views the PR the command named and counts only MERGED', async () => {
  const pr = 'https://github.com/org/repo/pull/17';
  const item = command => ({ command: `/bin/zsh -lc '${command}'`, cwd: '/w/pane', aggregatedOutput: '' });
  const calls = [];
  const merged = async (args, options) => {
    calls.push({ args, options });
    return { stdout: JSON.stringify({ state: 'MERGED', url: pr }) };
  };
  assert.deepEqual(await mergedPrUrl(item('gh pr merge 17 --squash'), merged), { kind: 'pr_merged', url: pr });
  assert.deepEqual(calls[0], { args: ['pr', 'view', '17', '--json', 'state,url'], options: { cwd: '/w/pane', timeout: 10000 } });
  // No selector: the current branch's PR, as merge's own default.
  await mergedPrUrl(item('gh pr merge --squash'), merged);
  assert.deepEqual(calls[1].args, ['pr', 'view', '--json', 'state,url']);
  // A named repo is carried over, and a flag's value is never taken for the PR.
  await mergedPrUrl(item('gh pr merge --repo o/r --subject "Merge 3 things" -d'), merged);
  assert.deepEqual(calls[2].args, ['pr', 'view', '--repo', 'o/r', '--json', 'state,url']);
  // A merge that cd'd into another checkout is viewed there, not where the shell started.
  await mergedPrUrl(item('cd repo && gh pr merge 17 --squash'), merged);
  assert.deepEqual(calls[3], { args: ['pr', 'view', '17', '--json', 'state,url'], options: { cwd: '/w/pane/repo', timeout: 10000 } });
  await mergedPrUrl(item('cd repo && cd sub && gh pr merge 17'), merged);
  assert.equal(calls[4].options.cwd, '/w/pane/repo/sub');
  // An --auto merge only queues one, so the PR is still open.
  const open = async () => ({ stdout: JSON.stringify({ state: 'OPEN', url: pr }) });
  assert.equal(await mergedPrUrl(item('gh pr merge --auto'), open), null);
  // Someone else's merge reads so in the output, and is not this call's milestone.
  assert.equal(await mergedPrUrl({ ...item('gh pr merge 17'), aggregatedOutput: '! Pull request o/r#17 was already merged' }, merged), null);
  // A merge named only in a heredoc body is documentation: never viewed.
  const beforeHeredoc = calls.length;
  assert.equal(await mergedPrUrl({ ...item("cat > n.md <<'EOF'\ncd r && gh pr merge 17\nEOF"), aggregatedOutput: '' }, merged), null);
  assert.equal(calls.length, beforeHeredoc, 'a heredoc body never reaches gh');
  // Not a merge at all.
  assert.equal(await mergedPrUrl(item('gh pr view 17'), merged), null);
});

test('here-strings are not heredocs and a hyphenated delimiter still closes', async () => {
  const pr = 'https://github.com/org/repo/pull/17';
  const item = command => ({ command: `/bin/zsh -lc '${command}'`, cwd: '/w/pane', aggregatedOutput: '' });
  const calls = [];
  const merged = async (args) => {
    calls.push(args);
    return { stdout: JSON.stringify({ state: 'MERGED', url: pr }) };
  };
  // `<<<` sends a string to stdin and reads no body, so the merge after it ran.
  assert.deepEqual(await mergedPrUrl(item('cat <<<"x"\ncd repo && gh pr merge 17 --squash'), merged), { kind: 'pr_merged', url: pr });
  assert.deepEqual(calls.at(-1), ['pr', 'view', '17', '--json', 'state,url'], 'the here-string keeps the merge in view');
  // The delimiter is the whole word `PR-BODY`, not `PR`; its terminator closes
  // the body and the real merge after it is still seen.
  const body = [
    "cat > /tmp/merge.txt <<'PR-BODY'",
    'squash summary',
    'PR-BODY',
    'gh pr checks 17 && gh pr merge 17 --squash --body-file /tmp/merge.txt',
  ].join('\n');
  assert.deepEqual(await mergedPrUrl(item(body), merged), { kind: 'pr_merged', url: pr });
  assert.deepEqual(calls.at(-1), ['pr', 'view', '17', '--json', 'state,url']);
  // An opener with no terminator feeds the rest of the command to the writer
  // instead of running it, so a merge spelled out there never ran.
  const beforeUnterminated = calls.length;
  assert.equal(await mergedPrUrl(item("cat > /tmp/n.md <<'EOF'\ncd repo && gh pr merge 17"), merged), null);
  assert.equal(calls.length, beforeUnterminated, 'an unterminated heredoc body never reaches gh');
  // A plain `<<` needs the word alone; an indented look-alike is body text, so
  // a merge written in the body is still documentation.
  const indented = [
    "cat > /tmp/body.md <<'PR-BODY'",
    '    PR-BODY',
    'gh pr merge 17 --squash',
    'PR-BODY',
  ].join('\n');
  const beforeIndented = calls.length;
  assert.equal(await mergedPrUrl({ ...item(indented), aggregatedOutput: '' }, merged), null);
  assert.equal(calls.length, beforeIndented, 'an indented look-alike does not end the body');
});

test('a << inside quotes, an escape or arithmetic is not a heredoc opener', async () => {
  const pr = 'https://github.com/org/repo/pull/17';
  const item = command => ({
    command: `/bin/zsh -lc '${command}'`,
    commandActions: [{ type: 'unknown', command }],
    cwd: '/w/pane',
    aggregatedOutput: '',
  });
  const calls = [];
  const merged = async (args) => {
    calls.push(args);
    return { stdout: JSON.stringify({ state: 'MERGED', url: pr }) };
  };
  // `<<` spelled inside a quoted git message is text, not an opener, so the
  // merge on the next line still ran.
  assert.deepEqual(await mergedPrUrl(item('git commit -m "Document <<EOF syntax"\ncd r && gh pr merge 17 --squash'), merged), { kind: 'pr_merged', url: pr });
  assert.deepEqual(await mergedPrUrl(item("git commit -m 'Document <<EOF syntax'\ncd r && gh pr merge 17 --squash"), merged), { kind: 'pr_merged', url: pr });
  // An escaped `<` is a literal, not the operator.
  assert.deepEqual(await mergedPrUrl(item('echo \\<\\<EOF\ncd r && gh pr merge 17 --squash'), merged), { kind: 'pr_merged', url: pr });
  // `1<<8` inside an arithmetic expansion is a shift, not a heredoc opener.
  assert.deepEqual(await mergedPrUrl(item('echo $((1<<8))\ncd r && gh pr merge 17 --squash'), merged), { kind: 'pr_merged', url: pr });
  assert.deepEqual(await mergedPrUrl(item('((n << 2))\ncd r && gh pr merge 17 --squash'), merged), { kind: 'pr_merged', url: pr });
  // A word-start `#` begins a comment, so the `<<EOF` in it is never an opener.
  assert.deepEqual(await mergedPrUrl(item('echo hi # note about <<EOF\ncd r && gh pr merge 17 --squash'), merged), { kind: 'pr_merged', url: pr });
  // A `#` inside a word is literal text: the real opener after it still strips.
  const beforeWord = calls.length;
  assert.equal(await mergedPrUrl(item("echo a#b <<'EOF'\ncd r && gh pr merge 9\nEOF"), merged), null);
  assert.equal(calls.length, beforeWord, 'a # inside a word does not hide the opener');
  // An escaped space belongs to the filename word, so the `#` right after it
  // is not a comment and the real opener later on the line still strips.
  const beforeEscapedSpace = calls.length;
  assert.equal(await mergedPrUrl(item("cat foo\\ #bar <<'EOF'\ncd r && gh pr merge 9\nEOF"), merged), null);
  assert.equal(calls.length, beforeEscapedSpace, 'an escaped space before # does not hide the opener');
  // Quotes span newlines: the closing quote on the opener line is a close, not
  // a new open, so the real heredoc after it still strips its body.
  const multiline = [
    'git commit -m "Add a CLI example',
    'with a dry-run note" <<\'EOF\'',
    'cd r && gh pr merge 9',
    'EOF',
  ].join('\n');
  const beforeMultiline = calls.length;
  assert.equal(await mergedPrUrl(item(multiline), merged), null);
  assert.equal(calls.length, beforeMultiline, 'a heredoc after a multiline quote still strips its body');
  // Command substitution runs a nested shell even inside double quotes: a
  // heredoc there is real, so its body is stripped and the later merge ran.
  const nestedParen = [
    'echo "$(cat <<\'EOF\'',
    'cd r && gh pr merge 9 --squash',
    'EOF',
    ')"',
    'cd r && gh pr merge 17 --squash',
  ].join('\n');
  assert.deepEqual(await mergedPrUrl(item(nestedParen), merged), { kind: 'pr_merged', url: pr });
  assert.deepEqual(calls.at(-1), ['pr', 'view', '17', '--json', 'state,url'], 'the body merge is not the one viewed');
  // Backticks are a nested shell regardless of the surrounding quote.
  const nestedBacktick = [
    'echo "`cat <<\'EOF\'',
    'cd r && gh pr merge 9 --squash',
    'EOF',
    '`"',
    'cd r && gh pr merge 17 --squash',
  ].join('\n');
  assert.deepEqual(await mergedPrUrl(item(nestedBacktick), merged), { kind: 'pr_merged', url: pr });
  assert.deepEqual(calls.at(-1), ['pr', 'view', '17', '--json', 'state,url'], 'the body merge is not the one viewed');
  // Frames carry across lines too: the later `)"` must close the substitution
  // and its quote, or it would open a quote and hide the real heredoc after it.
  const multilineSubstitution = [
    'echo "$(cat',
    ')"',
    "cat > f <<'EOF'",
    'cd r && gh pr merge 9 --squash',
    'EOF',
    'cd r && gh pr merge 17 --squash',
  ].join('\n');
  assert.deepEqual(await mergedPrUrl(item(multilineSubstitution), merged), { kind: 'pr_merged', url: pr });
  assert.deepEqual(calls.at(-1), ['pr', 'view', '17', '--json', 'state,url'], 'the body merge is not the one viewed');
  // The same with backticks.
  const multilineBacktick = [
    'echo "`cat',
    '`"',
    "cat > f <<'EOF'",
    'cd r && gh pr merge 9 --squash',
    'EOF',
    'cd r && gh pr merge 17 --squash',
  ].join('\n');
  assert.deepEqual(await mergedPrUrl(item(multilineBacktick), merged), { kind: 'pr_merged', url: pr });
  assert.deepEqual(calls.at(-1), ['pr', 'view', '17', '--json', 'state,url'], 'the body merge is not the one viewed');
  // A real heredoc in the same shape is still stripped: the body never ran.
  const before = calls.length;
  assert.equal(await mergedPrUrl(item("cat > f <<'EOF'\ncd r && gh pr merge 9\nEOF"), merged), null);
  assert.equal(calls.length, before, 'a real heredoc body still never reaches gh');
});

test('arithmetic and substitutions spanning lines do not unmask a heredoc body', async () => {
  const pr = 'https://github.com/org/repo/pull/17';
  const item = command => ({
    command: `/bin/zsh -lc '${command}'`,
    commandActions: [{ type: 'unknown', command }],
    cwd: '/w/pane',
    aggregatedOutput: '',
  });
  const calls = [];
  const merged = async (args) => {
    calls.push(args);
    return { stdout: JSON.stringify({ state: 'MERGED', url: pr }) };
  };
  // A `$(( ... ))` spanning the newline: the `))` on the second line is
  // arithmetic, not the close of the enclosing `$( ... )`, so the double quote
  // stays suspended and the heredoc opener after the arithmetic is still found.
  const arithmeticBody = [
    'echo "$(cat $(( 1 +',
    "2 )) <<'EOF'",
    'cd r && gh pr merge 9 --squash',
    'EOF',
    ')"',
  ].join('\n');
  const beforeArithmetic = calls.length;
  assert.equal(await mergedPrUrl(item(arithmeticBody), merged), null);
  assert.equal(calls.length, beforeArithmetic, 'a body after multiline arithmetic is still stripped');
  // The real merge after the same shape still classifies.
  const arithmeticThenReal = [
    'echo "$(cat $(( 1 +',
    "2 )) <<'EOF'",
    'cd r && gh pr merge 9 --squash',
    'EOF',
    ')"',
    'cd r && gh pr merge 17 --squash',
  ].join('\n');
  assert.deepEqual(await mergedPrUrl(item(arithmeticThenReal), merged), { kind: 'pr_merged', url: pr });
  assert.deepEqual(calls.at(-1), ['pr', 'view', '17', '--json', 'state,url'], 'the body merge is not the one viewed');
  // A heredoc whose body ends inside `$( ... )` leaves the substitution and
  // its quote open, so the second heredoc after the closer is still stripped.
  const nestedContinuation = [
    'echo "$(cat <<\'EOF\'',
    'example',
    'EOF',
    ')" <<\'EOF2\'',
    'cd r && gh pr merge 9 --squash',
    'EOF2',
  ].join('\n');
  const beforeNested = calls.length;
  assert.equal(await mergedPrUrl(item(nestedContinuation), merged), null);
  assert.equal(calls.length, beforeNested, 'a second heredoc after a substitution still strips its body');
});

test('a PR create after a quoted or commented << in the same command is still reported', async () => {
  const pr = 'https://github.com/org/repo/pull/17';
  const commands = [
    'git commit -m "Document <<EOF syntax"\ngh pr create --fill',
    "git commit -m 'Document <<EOF syntax'\ngh pr create --fill",
    'echo "Document <<EOF syntax"\ngh pr create --fill',
    'echo hi # note about <<EOF\ngh pr create --fill',
  ];
  for (const command of commands) {
    const turn = {
      id: 'lookalike-turn',
      completedAt: Math.floor(Date.now() / 1000) + 60,
      items: [{
        type: 'commandExecution', status: 'completed', exitCode: 0,
        command: `/bin/zsh -lc '${command}'`,
        commandActions: [{ type: 'unknown', command }],
        aggregatedOutput: pr,
      }],
    };
    const posted = [];
    const observer = trackPrMilestones({ request: async () => ({ data: [turn] }) }, milestone => posted.push(milestone), {
      verifyMerged: async () => null,
    });
    const note = type => observer({ method: 'thread/status/changed', params: { threadId: 'pane-thread', status: { type } } });
    await note('active');
    await note('idle');
    assert.deepEqual(posted, [{ kind: 'pr_created', url: pr }], command);
  }
});

test('the merge is viewed in the directory the command cd\'d into', async () => {
  const base = '/w/pane';
  assert.equal(effectiveCwd('cd repo && gh pr merge 17 --squash', base), '/w/pane/repo');
  assert.equal(effectiveCwd('cd repo && cd sub && gh pr merge 17', base), '/w/pane/repo/sub');
  assert.equal(effectiveCwd('cd "dir with space" && gh pr merge 17', base), '/w/pane/dir with space');
  assert.equal(effectiveCwd("cd 'dir with space'; gh pr merge 17", base), '/w/pane/dir with space');
  assert.equal(effectiveCwd('cd /other/checkout && gh pr merge 17', base), '/other/checkout');
  assert.equal(effectiveCwd('cd ~/proj && gh pr merge 17', base), path.join(os.homedir(), 'proj'));
  // No cd: the shell's own directory.
  assert.equal(effectiveCwd('gh pr merge 17 --squash', base), base);
  assert.equal(effectiveCwd('gh pr merge 17 --squash', undefined), undefined);
  // A directory only the shell knew leaves the last one the command named.
  assert.equal(effectiveCwd('cd repo && cd "$WHERE" && gh pr merge 17', base), '/w/pane/repo');
  assert.equal(effectiveCwd('cd "$WHERE" && gh pr merge 17', base), base);
  assert.equal(effectiveCwd('cd - && gh pr merge 17', base), base);
  // A cd after other commands is not the leading chain and is not guessed at.
  assert.equal(effectiveCwd('git fetch && cd repo && gh pr merge 17', base), base);
});

test('trackPaneThread reports the pane\'s top-level thread once, and reads a resumed one that wakes', async () => {
  const { trackPaneThread } = require('./codex-status-bridge');
  const A = '01a232e5-c26c-7b90-a070-da8bc28acbb8';
  const B = '01a232e4-4fe8-73d0-9d10-3bd2ad8cfc9d';
  const SUB = '01a232e6-0000-7000-8000-000000000001';
  const reads = [];
  const described = {
    [B]: { id: B, ephemeral: false, parentThreadId: null, source: 'cli', cwd: '/w' },
    [SUB]: { id: SUB, ephemeral: false, parentThreadId: B, source: { subAgent: { thread_spawn: {} } } },
  };
  const rpc = { request: async (method, params) => { reads.push([method, params.threadId]); return { thread: described[params.threadId] }; } };
  const seen = [];
  const observe = trackPaneThread(rpc, (t) => seen.push(t));
  await observe({ method: 'thread/started', params: { thread: { id: A, ephemeral: false, parentThreadId: null, source: 'cli', cwd: '/w' } } });
  await observe({ method: 'thread/status/changed', params: { threadId: A, status: { type: 'active' } } });
  // A sub-agent's thread starting is not the pane's.
  await observe({ method: 'thread/started', params: { thread: described[SUB] } });
  await observe({ method: 'thread/status/changed', params: { threadId: SUB, status: { type: 'active' } } });
  // The pane resumed B (`codex resume`, /resume): the server says only that it woke.
  await observe({ method: 'thread/status/changed', params: { threadId: B, status: { type: 'idle' } } });
  await observe({ method: 'thread/status/changed', params: { threadId: B, status: { type: 'active' } } });
  assert.deepEqual(seen, [{ threadId: A, cwd: '/w' }, { threadId: B, cwd: '/w' }]);
  assert.deepEqual(reads, [['thread/read', B]]);
});

test('createStatusEmitter: a status endpoint that fails or hangs never throws, and later posts still go out in order (Bugbot on #2465)', async () => {
  const { createStatusEmitter } = require('./codex-status-bridge');
  const posted = [];
  const logs = [];
  let calls = 0;
  const post = async (_e, snap, _t, signal) => {
    calls += 1;
    if (calls === 1) throw new Error('POST failed with 500');
    if (calls === 2) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    posted.push(snap.status);
  };
  const emit = createStatusEmitter({ post, endpoint: 'http://status', token: null, timeoutMs: 30, log: (m) => logs.push(m) });
  await emit({ status: 'idle', n: 1 });
  await emit({ status: 'working', n: 2 });
  await emit({ status: 'idle', n: 3 });
  await emit({ status: 'idle', n: 3 });
  assert.deepEqual(posted, ['idle']);
  assert.equal(calls, 3, 'an unchanged snapshot is posted once');
  assert.equal(logs.length, 2);
  const off = createStatusEmitter({ post: async () => { throw new Error('never'); }, endpoint: 'http://s', enabled: false });
  await off({ status: 'idle' });
});

// The real bridge process against a stand-in `codex app-server` (no Codex needed).
function fakeCodexDir() {
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-'));
  const wsPath = require.resolve('ws');
  fs.writeFileSync(path.join(dir, 'codex'), `#!/usr/bin/env node
const { WebSocketServer } = require(${JSON.stringify(wsPath)});
const url = process.argv[process.argv.indexOf('--listen') + 1];
require('fs').writeFileSync(${JSON.stringify(path.join(dir, 'server.pid'))}, String(process.pid));
// FAKE_CODEX_LISTEN_DELAY_MS: a server slow to listen, as Codex's ~320 ms, only longer.
setTimeout(() => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: Number(new URL(url).port) });
  wss.on('connection', (ws) => ws.on('message', (m) => { const j = JSON.parse(m); if (j.id != null) ws.send(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: {} })); }));
}, Number(process.env.FAKE_CODEX_LISTEN_DELAY_MS || 0));
`, { mode: 0o755 });
  return dir;
}

function runBridge(dir, statusEndpoint, extra = [], env = {}) {
  const { spawn } = require('node:child_process');
  // No --listen-port: the bridge picks a free one, so parallel test files never collide.
  const child = spawn(process.execPath, [path.join(__dirname, 'codex-status-bridge.js'), '--session', 'ada-web-agent', '--cwd', dir, '--listen-only', '--status-endpoint', statusEndpoint, ...extra], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TERMAG_AGENT_TELEMETRY: path.join(dir, 'none.json'), ...env },
    stdio: ['pipe', 'pipe', 'pipe'], detached: true,
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  return { child, exited, output: () => out };
}

async function until(fn, ms = 20000) {
  const t = Date.now();
  while (Date.now() - t < ms) { if (fn()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('the bridge says ready while its status endpoint hangs or errors (Bugbot on #2465)', async () => {
  const http = require('node:http');
  for (const mode of ['hang', 'error']) {
    const srv = http.createServer((req, res) => { if (mode === 'error') { res.statusCode = 500; res.end('no'); } });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const dir = fakeCodexDir();
    const b = runBridge(dir, `http://127.0.0.1:${srv.address().port}/termag/api/status`, ['--exit-with-stdin']);
    assert.ok(await until(() => b.output().includes('termag-codex-bridge ready\n')), `${mode}: ready printed`);
    assert.equal(b.child.exitCode, null, `${mode}: the bridge is still up`);
    process.kill(-b.child.pid, 'SIGKILL');
    await b.exited;
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('the bridge and its app server end when the agent holding its stdin goes away (Bugbot on #2465)', async () => {
  const fs = require('node:fs');
  const dir = fakeCodexDir();
  const b = runBridge(dir, 'http://127.0.0.1:9/none', ['--exit-with-stdin', '--no-post']);
  assert.ok(await until(() => b.output().includes('termag-codex-bridge ready')), 'ready');
  const serverPid = Number(fs.readFileSync(path.join(dir, 'server.pid'), 'utf8'));
  assert.ok(alive(serverPid));
  // The agent dies: nothing signals the bridge, only its stdin closes.
  b.child.stdin.end();
  assert.equal(await b.exited, 1);
  assert.ok(await until(() => !alive(serverPid), 7000), 'the app server is gone too');
});

test('createStatusEmitter: a slow endpoint never builds a backlog; only the newest waiting snapshot goes out', async () => {
  const { createStatusEmitter } = require('./codex-status-bridge');
  const posted = [];
  let release;
  const post = async (_e, snap) => { if (snap.n === 1) await new Promise((r) => { release = r; }); posted.push(snap.n); };
  const emit = createStatusEmitter({ post, endpoint: 'http://status', token: null, timeoutMs: 1000, log: () => {} });
  const first = emit({ status: 'working', n: 1 });
  const waiting = [2, 3, 4, 5].map((n) => emit({ status: 'working', n }));
  await Promise.all(waiting.slice(0, 3));
  release();
  await first;
  await waiting[3];
  assert.deepEqual(posted, [1, 5]);
});

test('createStatusEmitter: final drops what waits, aborts the post in flight, and still says not_running (Devin on #2465)', async () => {
  const { createStatusEmitter } = require('./codex-status-bridge');
  const posted = [];
  let aborted = false;
  const post = async (_e, snap, _t, signal) => {
    if (snap.status === 'working') {
      await new Promise((_, reject) => signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }));
    }
    posted.push(snap.status);
  };
  const emit = createStatusEmitter({ post, endpoint: 'http://status', token: null, timeoutMs: 60_000, finalGraceMs: 50, log: () => {} });
  void emit({ status: 'working', n: 1 });
  void emit({ status: 'waiting', n: 2 });
  const t = Date.now();
  await emit.final({ status: 'not_running' });
  assert.ok(Date.now() - t < 1000, 'not behind the 60 s post');
  assert.equal(aborted, true);
  assert.deepEqual(posted, ['not_running']);
  await emit({ status: 'idle' });
  assert.deepEqual(posted, ['not_running'], 'nothing after the last word');
});

test('a stopped bridge exits promptly, app server first, while its status endpoint hangs (Devin on #2465)', async () => {
  const http = require('node:http');
  const fs = require('node:fs');
  const srv = http.createServer(() => {});
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = fakeCodexDir();
  const b = runBridge(dir, `http://127.0.0.1:${srv.address().port}/termag/api/status`, ['--exit-with-stdin']);
  try {
    assert.ok(await until(() => b.output().includes('termag-codex-bridge ready\n')), 'ready');
    const serverPid = Number(fs.readFileSync(path.join(dir, 'server.pid'), 'utf8'));
    const t = Date.now();
    b.child.kill('SIGTERM');
    assert.equal(await b.exited, 0);
    assert.ok(Date.now() - t < 5000, `exited in ${Date.now() - t} ms, inside the agent's 6 s bound`);
    assert.equal(alive(serverPid), false, 'its app server is gone');
  } finally {
    try { process.kill(-b.child.pid, 'SIGKILL'); } catch {}
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('an agent that goes away while the bridge starts still takes its app server down (Devin on #2465)', async () => {
  const fs = require('node:fs');
  const dir = fakeCodexDir();
  const b = runBridge(dir, 'http://127.0.0.1:9/none', ['--exit-with-stdin', '--no-post'], { FAKE_CODEX_LISTEN_DELAY_MS: '60000' });
  try {
    assert.ok(await until(() => fs.existsSync(path.join(dir, 'server.pid'))), 'the app server started');
    const serverPid = Number(fs.readFileSync(path.join(dir, 'server.pid'), 'utf8'));
    assert.equal(b.output().includes('termag-codex-bridge ready'), false, 'not ready yet: its server does not listen');
    const t = Date.now();
    b.child.stdin.end();
    assert.equal(await b.exited, 1);
    assert.ok(Date.now() - t < 5000, `exited ${Date.now() - t} ms after its agent, not when the connect gives up (15 s)`);
    assert.ok(await until(() => !alive(serverPid), 7000), 'the app server is gone too');
  } finally {
    try { process.kill(-b.child.pid, 'SIGKILL'); } catch {}
  }
});

test('createStatusEmitter: an unchanged snapshot between posts never stalls the ones after it (Devin on #2465)', async () => {
  const { createStatusEmitter } = require('./codex-status-bridge');
  const posted = [];
  const emit = createStatusEmitter({ post: async (_e, snap) => { posted.push(snap.status); }, endpoint: 'http://status', token: null, log: () => {} });
  await emit({ status: 'idle' });
  await emit({ status: 'idle' });
  await emit({ status: 'working' });
  await emit({ status: 'waiting', waitingReason: 'approval' });
  assert.deepEqual(posted, ['idle', 'working', 'waiting']);
});

test('createStatusEmitter: final lets the post in flight answer before not_running goes out, so it never lands after (Devin on #2465)', async () => {
  const { createStatusEmitter } = require('./codex-status-bridge');
  const answered = [];
  let aborted = false;
  const post = async (_e, snap, _t, signal) => {
    signal?.addEventListener('abort', () => { aborted = true; });
    if (snap.status === 'working') await new Promise((r) => setTimeout(r, 100));
    answered.push(snap.status);
  };
  const emit = createStatusEmitter({ post, endpoint: 'http://status', token: null, finalGraceMs: 1000, log: () => {} });
  void emit({ status: 'working' });
  await emit.final({ status: 'not_running' });
  assert.deepEqual(answered, ['working', 'not_running']);
  assert.equal(aborted, false, 'a post that answers within the grace is not aborted');
});
