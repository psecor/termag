'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ANCHOR_BYTES, CHUNK_BYTES, RAW_MAX_BYTES, SHRINK_LINE_BYTES, createHistoryCache, entryAt, historyBefore, historyForward, historyTail, historyTailAsync, linesBackward, linesForward, uuidAt, wholeLinesFrom } = require('./transcript-lines');

test('each reader is declared once: a merge that kept both sides\' copies is caught here', () => {
  // A hand-resolved merge once left two `linesBackward` declarations: the second silently
  // shadowed the shared `backwardChunk` reader the async path uses. Duplicate declarations
  // parse and run, so only a source check catches it.
  const src = fs.readFileSync(path.join(__dirname, 'transcript-lines.js'), 'utf8');
  for (const name of ['linesBackward', 'linesBackwardAsync', 'linesForward', 'historyForward', 'historyTail', 'historyTailAsync', 'historyBefore', 'lastNewlineEnd']) {
    const declared = src.match(new RegExp(`^(?:async )?function\\*? ${name}\\(`, 'gm')) || [];
    assert.equal(declared.length, 1, `${name} is declared once`);
  }
});

const tmpFile = (text) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-lines-'));
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, text);
  return file;
};
const strs = it => [...it].map(b => b.toString('utf8'));
/** fs.promises, with every read's offset and length recorded. */
const countingFs = () => {
  const reads = [];
  return {
    reads,
    stat: file => fs.promises.stat(file),
    open: async (file, flags) => {
      const fh = await fs.promises.open(file, flags);
      return {
        stat: () => fh.stat(),
        close: () => fh.close(),
        read: (buf, off, len, pos) => { reads.push({ pos, len }); return fh.read(buf, off, len, pos); },
      };
    },
  };
};

test('backward: whole lines newest first, without a line still being written or one an offset cuts', () => {
  const file = tmpFile('one\ntwo\nthree\npart');
  assert.deepEqual(strs(linesBackward(file)), ['three', 'two', 'one']);
  assert.deepEqual(strs(linesBackward(file, { end: 8 })), ['two', 'one'], 'end on a line boundary');
  assert.deepEqual(strs(linesBackward(file, { end: 6 })), ['one'], 'end inside "two"');
  assert.deepEqual(strs(linesBackward(file, { start: 2 })), ['three', 'two'], 'start inside "one"');
  assert.deepEqual(strs(linesBackward(file, { start: 4 })), ['three', 'two'], 'start on a line boundary');
  assert.deepEqual(strs(linesBackward(path.join(path.dirname(file), 'missing'))), []);
});

test('forward: whole lines oldest first, from an offset, without the line it cuts or an unfinished one', () => {
  const file = tmpFile('one\ntwo\nthree\npart');
  assert.deepEqual(strs(linesForward(file)), ['one', 'two', 'three']);
  assert.deepEqual(strs(linesForward(file, { start: 2 })), ['two', 'three']);
  assert.deepEqual(strs(linesForward(file, { start: 4 })), ['two', 'three']);
});

test('a line longer than a read chunk comes back whole, both ways', () => {
  const long = 'x'.repeat(CHUNK_BYTES * 2 + 123);
  const file = tmpFile(`a\n${long}\nb\n`);
  assert.deepEqual(strs(linesBackward(file)).map(l => l.length), [1, long.length, 1]);
  assert.deepEqual(strs(linesForward(file)).map(l => l.length), [1, long.length, 1]);
});

test('history tail: the newest lines that fit, oldest first', () => {
  const file = tmpFile('line one\nline two\nline three\n');
  assert.equal(historyTail(file, { maxBytes: 1000 }), 'line one\nline two\nline three\n');
  assert.equal(historyTail(file, { maxBytes: 15 }), 'line three\n');
  assert.equal(historyTail(file, { maxBytes: 1000, end: 18 }), 'line one\nline two\n');
  assert.equal(historyTail(path.join(path.dirname(file), 'missing'), { maxBytes: 100 }), '');
});

test('history tail: a line too large for the budget is shrunk, and the lines before it stay', () => {
  const data = 'A'.repeat(SHRINK_LINE_BYTES * 8);
  const big = { type: 'user', message: { content: [{ type: 'image', source: { type: 'base64', data } }, { type: 'text', text: 'what is it?' }] } };
  const lines = [{ type: 'user', message: { content: 'first' } }, big, { type: 'assistant', message: { content: 'a cat' } }];
  const file = tmpFile(lines.map(l => `${JSON.stringify(l)}\n`).join(''));
  const shrink = e => ({ ...e, message: { content: e.message.content.map(p => p.type === 'image' ? { type: 'image', source: { type: 'termag', id: 'x' } } : p) } });
  const out = historyTail(file, { maxBytes: 64 * 1024, shrink }).trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(out.map(e => e.type), ['user', 'user', 'assistant']);
  assert.equal(out[0].message.content, 'first');
  assert.deepEqual(out[1].message.content[0], { type: 'image', source: { type: 'termag', id: 'x' } });

  // No shrink that helps, or a line that does not parse: that line goes, the others stay.
  assert.deepEqual(historyTail(file, { maxBytes: 64 * 1024 }).trim().split('\n').map(l => JSON.parse(l).type), ['user', 'assistant']);
  const broken = tmpFile(`"first"\n{${'x'.repeat(SHRINK_LINE_BYTES + 1)}\n"last"\n`);
  assert.equal(historyTail(broken, { maxBytes: 1024 }), '"first"\n"last"\n');
});

test('history tail: a line dropped for its size says the page has a hole (report.cut)', () => {
  // `shrink` is what keeps a big line; with nothing to shrink it to, the line
  // goes and the page is not the whole of what it covers.
  const big = `${JSON.stringify({ uuid: 'b', pad: 'x'.repeat(SHRINK_LINE_BYTES * 2) })}\n`;
  const file = tmpFile(`{"uuid":"a"}\n${big}{"uuid":"c"}\n`);
  for (const maxBytes of [1024, SHRINK_LINE_BYTES]) {
    const report = {};
    assert.equal(historyTail(file, { maxBytes, report }), '{"uuid":"a"}\n{"uuid":"c"}\n');
    assert.equal(report.cut, true, `a dropped line is not a whole page (${maxBytes})`);
  }
  // A budget the shrunken line fits leaves `cut` unset.
  const shrink = e => ({ ...e, pad: 'small' });
  const report = {};
  assert.equal(historyTail(file, { maxBytes: 1024, shrink, report }), `{"uuid":"a"}\n${JSON.stringify({ uuid: 'b', pad: 'small' })}\n{"uuid":"c"}\n`);
  assert.equal(report.cut, undefined);
});

test('history before: a line dropped for its size is not a complete page', () => {
  const big = JSON.stringify({ uuid: 'b', pad: 'x'.repeat(SHRINK_LINE_BYTES * 2) });
  const file = tmpFile(`${JSON.stringify({ uuid: 'a' })}\n${big}\n${JSON.stringify({ uuid: 'c' })}\n`);
  const read = historyBefore(file, { before: 'c', maxBytes: 1024 });
  assert.equal(read.found, true);
  assert.equal(read.complete, false, 'the page has a hole in it');
  assert.equal(read.jsonl, `${JSON.stringify({ uuid: 'a' })}\n`);
});

test('history tail: a line over the room a page has left stops the read, so paging starts at it', () => {
  // `maxBytes` is a leftover (the room the session above left), not a page:
  // a line a page holds must not be dropped between kept lines, which paging
  // walks back from and would never see.
  const lines = [
    { uuid: 'a', pad: 'x'.repeat(200) },
    { uuid: 'b', pad: 'x'.repeat(400 * 1024) },
    { uuid: 'c', pad: 'x'.repeat(200) },
  ].map(e => JSON.stringify(e));
  const file = tmpFile(lines.join('\n') + '\n');
  const left = Buffer.byteLength(lines[2]) + 1 + 1024;
  const report = {};
  const out = historyTail(file, { maxBytes: left, pageMax: 1 << 20, report });
  assert.deepEqual(out.trim().split('\n').map(l => JSON.parse(l).uuid), ['c'], 'stopped at the line over the leftover, not past it');
  assert.equal(report.cut, true);
  // The next page starts at c and has a page's budget: b is there, and a.
  const next = historyBefore(file, { before: 'c', maxBytes: 1 << 20, pageMax: 1 << 20 });
  assert.deepEqual(next.jsonl.trim().split('\n').map(l => JSON.parse(l).uuid), ['a', 'b']);
});

test('history tail: a line under SHRINK_LINE_BYTES is shrunk to the room a page has left, and kept', () => {
  const body = 'x'.repeat(64 * 1024);
  const big = { uuid: 'b', message: { content: [{ type: 'tool_result', content: body }] } };
  const lines = [{ uuid: 'a' }, big, { uuid: 'c' }].map(e => JSON.stringify(e));
  const file = tmpFile(lines.join('\n') + '\n');
  const shrink = e => ({ ...e, message: { content: e.message.content.map(p => ({ ...p, content: `${p.content.slice(0, 100)}…`, termag: { kind: 'tool-result' } })) } });
  const left = Buffer.byteLength(lines[2]) + 1 + 2048;
  const report = {};
  const out = historyTail(file, { maxBytes: left, pageMax: 1 << 20, shrink, report });
  const got = out.trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(got.map(e => e.uuid), ['a', 'b', 'c'], 'a 64 KiB line is shrunk, not skipped');
  assert.equal(got[1].message.content[0].termag.kind, 'tool-result');
  assert.equal(report.cut, undefined);
});

test('history tail: a newest line nothing newer pages from is dropped, and the page still shows the rest', () => {
  const big = JSON.stringify({ uuid: 'c', pad: 'x'.repeat(400 * 1024) });
  const file = tmpFile(`${JSON.stringify({ uuid: 'a' })}\n${big}\n`);
  const report = {};
  assert.equal(historyTail(file, { maxBytes: 1024, pageMax: 1 << 20, report }), `${JSON.stringify({ uuid: 'a' })}\n`);
  assert.equal(report.cut, true);
  // With an entry above it on the page, the same line is left for paging instead.
  const anchored = historyTail(file, { maxBytes: 1024, pageMax: 1 << 20, pageNewer: true });
  assert.equal(anchored, '');
});

test('history tail: a page of only dividers does not stop the read, and the messages before them are still there', () => {
  // A compaction leaves a boundary and its summary at the end of the session,
  // drawn as one divider and no entry of their own: a page of those alone has
  // no entry the next page's `before` can name, whatever it kept.
  const big = JSON.stringify({ type: 'user', uuid: 'b', message: { role: 'user', content: 'x'.repeat(400 * 1024) } });
  const lines = [
    JSON.stringify({ type: 'user', uuid: 'a', message: { role: 'user', content: 'hi' } }),
    big,
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'c1' }),
    JSON.stringify({ type: 'user', uuid: 's1', isCompactSummary: true }),
  ];
  const file = tmpFile(lines.join('\n') + '\n');
  const anchor = e => Boolean(e.uuid) && e.type !== 'system' && !e.isCompactSummary;
  const report = {};
  const out = historyTail(file, { maxBytes: 1024, pageMax: 1 << 20, anchor, report });
  assert.deepEqual(out.trim().split('\n').map(l => JSON.parse(l).uuid), ['a', 'c1', 's1'], 'the older message, and the divider above it');
  assert.equal(report.cut, true, 'the big line was left for paging to reach');
  // No anchor: the divider counts as one, and the read stops on the big line.
  const stopped = historyTail(file, { maxBytes: 1024, pageMax: 1 << 20, report: {} });
  assert.deepEqual(stopped.trim().split('\n').map(l => JSON.parse(l).uuid), ['c1', 's1'], 'a page of only the divider');
});

test('history tail: a paste over the room dividers left is skipped, not used to end a divider-only page', () => {
  // The compaction is the last thing in the session, and a paste under a page's
  // budget but over the room its divider left used to stop the read: the page
  // came back as the divider alone with `more` set, and nothing above it for
  // `firstUuid` to page from, so the messages before it were unreachable.
  const anchor = e => Boolean(e.uuid) && e.type !== 'system' && !e.isCompactSummary;
  const lines = [
    JSON.stringify({ type: 'user', uuid: 'a', message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ type: 'user', uuid: 'b', message: { role: 'user', content: 'x'.repeat(4000) } }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'c1' }),
    JSON.stringify({ type: 'user', uuid: 's1', isCompactSummary: true }),
  ];
  const file = tmpFile(lines.join('\n') + '\n');
  const maxBytes = 4096;
  assert.ok(Buffer.byteLength(lines[1]) <= maxBytes, 'the paste fits a page of its own');
  const report = {};
  const out = historyTail(file, { maxBytes, pageMax: 1 << 20, anchor, report });
  assert.deepEqual(out.trim().split('\n').map(l => JSON.parse(l).uuid), ['a', 'c1', 's1'], 'the divider, and the message before the paste');
  assert.equal(report.cut, true, 'the paste was left out');
  // With a real entry kept above the paste, the page ends at it so paging starts there.
  const withEntry = tmpFile([...lines, JSON.stringify({ type: 'user', uuid: 'e1', message: { role: 'user', content: 'later' } })].join('\n') + '\n');
  const stopped = historyTail(withEntry, { maxBytes, pageMax: 1 << 20, anchor, report: {} });
  assert.deepEqual(stopped.trim().split('\n').map(l => JSON.parse(l).uuid), ['c1', 's1', 'e1'], 'stopped at the paste for paging to reach');
});

test('history before: a line over the room the page has left stops the read, so the next page starts at it', () => {
  const lines = [
    { uuid: 'a' },
    { uuid: 'b', pad: 'x'.repeat(300 * 1024) },
    { uuid: 'c', pad: 'x'.repeat(200) },
  ].map(e => JSON.stringify(e));
  const file = tmpFile(lines.join('\n') + '\n');
  const left = Buffer.byteLength(lines[2]) + 1 + 512;
  const read = historyBefore(file, { before: 'c', maxBytes: left, pageMax: 1 << 20 });
  assert.equal(read.jsonl, '', 'stopped at b rather than skipping it and returning a');
  assert.equal(read.complete, false);
  // A page of its own holds it.
  const next = historyBefore(file, { maxBytes: 1 << 20, pageMax: 1 << 20 });
  assert.deepEqual(next.jsonl.trim().split('\n').map(l => JSON.parse(l).uuid), ['a', 'b', 'c']);
});

test('history before: finding `before` at the edge of the search budget still leaves the page its own', () => {
  const lines = ['a', 'b', 'c', 'd'].map(uuid => JSON.stringify({ uuid, pad: 'x'.repeat(100) }));
  const file = tmpFile(lines.join('\n') + '\n');
  // The search reads d then c: exactly its budget, as historyTail's read stopping at c would.
  const rawMax = Buffer.byteLength(lines[3]) + Buffer.byteLength(lines[2]) + 2;
  const read = historyBefore(file, { before: 'c', maxBytes: 1 << 20, rawMax });
  assert.equal(read.found, true);
  assert.equal(read.complete, true);
  assert.equal(read.raw, rawMax);
  assert.deepEqual(read.jsonl.trim().split('\n').map(l => JSON.parse(l).uuid), ['a', 'b']);
  assert.equal(historyBefore(file, { before: 'c', maxBytes: 1 << 20, rawMax, readMax: 10 }).complete, false);
  assert.equal(historyBefore(file, { before: 'b', maxBytes: 1 << 20, rawMax }).found, false);
});

test('history before: a page of only dividers does not stop the read, so the older lines are reached', () => {
  // `before` sits below a compaction, and a paste between them is over the room
  // the divider left: a page that stopped there is the divider alone, which the
  // browser's firstUuid skips, so it would ask for the same page again.
  const anchor = e => Boolean(e.uuid) && e.type !== 'system' && !e.isCompactSummary;
  const lines = [
    JSON.stringify({ type: 'user', uuid: 'a', message: { role: 'user', content: 'older' } }),
    JSON.stringify({ type: 'user', uuid: 'b', message: { role: 'user', content: 'x'.repeat(4000) } }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'c1' }),
    JSON.stringify({ type: 'user', uuid: 's1', isCompactSummary: true }),
    JSON.stringify({ type: 'user', uuid: 'n1', message: { role: 'user', content: 'newer' } }),
  ];
  const file = tmpFile(lines.join('\n') + '\n');
  const maxBytes = 4096;
  const read = historyBefore(file, { before: 'n1', maxBytes, pageMax: 1 << 20, anchor });
  assert.deepEqual(read.jsonl.trim().split('\n').map(l => JSON.parse(l).uuid), ['a', 'c1', 's1'], 'the divider, and the message before the paste');
  assert.equal(read.found, true);
  assert.equal(read.complete, false, 'the paste is a hole in the page');
  // With an entry kept above the paste — here the paste itself, below the
  // divider — the page ends at the next line for paging to reach.
  const anchored = historyBefore(file, { before: 'c1', maxBytes, pageMax: 1 << 20, anchor });
  assert.deepEqual(anchored.jsonl.trim().split('\n').map(l => JSON.parse(l).uuid), ['b'], 'stopped above the older message');
  assert.equal(anchored.complete, false);
});

test('history before: a page the caller already holds an entry above stops at the line it cannot hold', () => {
  // Reading an older session for a page that already has an entry from a newer
  // one: stopping at the paste leaves the browser something to page from, so
  // the paste is reached with a page's own budget instead of being skipped.
  const lines = [
    JSON.stringify({ uuid: 'a' }),
    JSON.stringify({ uuid: 'b', pad: 'x'.repeat(4000) }),
  ];
  const file = tmpFile(lines.join('\n') + '\n');
  const anchor = e => Boolean(e.uuid);
  const skipped = historyBefore(file, { maxBytes: 100, pageMax: 1 << 20, anchor });
  assert.deepEqual(skipped.jsonl.trim().split('\n').map(l => JSON.parse(l).uuid), ['a'], 'no anchor above: skipped for its size');
  const stopped = historyBefore(file, { maxBytes: 100, pageMax: 1 << 20, anchor, pageNewer: true });
  assert.equal(stopped.jsonl, '', 'an anchor above: the page ends at the paste');
  assert.equal(stopped.complete, false);
});

test('history tail and before: a line `keeps` says no to is skipped and costs no budget', () => {
  const lines = [{ uuid: 'a' }, { skip: 'x'.repeat(200) }, { uuid: 'b' }, { uuid: 'c' }].map(e => JSON.stringify(e));
  const file = tmpFile(lines.join('\n') + '\n');
  const keeps = e => !e.skip;
  const maxBytes = Buffer.byteLength(lines[0]) + Buffer.byteLength(lines[2]) + Buffer.byteLength(lines[3]) + 3;
  const report = {};
  assert.equal(historyTail(file, { maxBytes, keeps, report }), `${lines[0]}\n${lines[2]}\n${lines[3]}\n`);
  assert.equal(report.cut, undefined);
  const read = historyBefore(file, { before: 'c', maxBytes: maxBytes - Buffer.byteLength(lines[3]) - 1, keeps });
  assert.equal(read.complete, true);
  assert.equal(read.jsonl, `${lines[0]}\n${lines[2]}\n`);
});

test('entryAt: the line whose own uuid is `id`, newest first, before `end`', () => {
  const lines = [
    { uuid: 'a', message: { content: 'first' } },
    { uuid: 'b', message: { content: 'second' } },
    { uuid: 'c', message: { content: 'third' } },
  ].map(e => JSON.stringify(e));
  const file = tmpFile(lines.join('\n') + '\n');
  assert.deepEqual(entryAt(file, 'b'), { uuid: 'b', message: { content: 'second' } });
  // Only the newest one: a uuid said again by a later line answers with that line.
  const said = tmpFile([{ uuid: 'a', v: 1 }, { uuid: 'a', v: 2 }].map(e => JSON.stringify(e)).join('\n') + '\n');
  assert.equal(entryAt(said, 'a').v, 2);
  // `end` excludes the lines at or after it, as the running turn's prefix does.
  const atC = Buffer.byteLength(lines[0]) + Buffer.byteLength(lines[1]) + 2;
  assert.equal(entryAt(file, 'c', { end: atC }), null);
  assert.deepEqual(entryAt(file, 'b', { end: atC }), { uuid: 'b', message: { content: 'second' } });
  assert.equal(entryAt(file, 'b', { end: 2 }), null);
  assert.equal(entryAt(file, 'nope'), null);
  assert.equal(entryAt(file, ''), null);
  assert.equal(entryAt(file, null), null);
});

test('entryAt: the uuid must be the line\'s own field, not a substring of another line or of its text', () => {
  // `"uuid":"a"` is inside `"uuid":"aa"`'s bytes: the pre-check must not take it for a hit.
  const file = tmpFile([
    { uuid: 'aa', message: { content: 'x' } },
    { uuid: 'b', message: { content: { tool_use_id: 'a' } } },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  assert.equal(entryAt(file, 'a'), null);
  const quoted = tmpFile(`${JSON.stringify({ uuid: 'c', message: { content: 'says "uuid":"d"' } })}\n${JSON.stringify({ uuid: 'd', message: { content: 'real' } })}\n`);
  assert.deepEqual(entryAt(quoted, 'd'), { uuid: 'd', message: { content: 'real' } });
});

test('entryAt: a line that does not parse is not a hit, and the read stops at RAW_MAX_BYTES', () => {
  const broken = tmpFile('{not json\n' + JSON.stringify({ uuid: 'b' }) + '\n');
  assert.deepEqual(entryAt(broken, 'b'), { uuid: 'b' });
  // The file's first line is `old`; after it, lines of 'x' far past the window.
  // Reading back from the end for RAW_MAX_BYTES must not get to it.
  const first = Buffer.from(`${JSON.stringify({ uuid: 'old' })}\n`);
  const fake = size => {
    const read = [];
    return {
      read,
      openSync: () => 7,
      fstatSync: () => ({ size }),
      // A newline a chunk apart, so each line counts its bytes against the window.
      readSync: (fd, buf, off, len, pos) => {
        buf.fill(0x78, 0, len);
        for (let i = (CHUNK_BYTES - (pos % CHUNK_BYTES)) % CHUNK_BYTES; i < len; i += CHUNK_BYTES) buf[i] = 0x0a;
        if (pos === 0) first.copy(buf, 0, 0, Math.min(len, first.length));
        read.push(len);
        return len;
      },
      closeSync: () => {},
    };
  };
  const within = fake(1024);
  assert.deepEqual(entryAt('/x', 'old', { fsImpl: within }), { uuid: 'old' }, 'inside the window');
  const past = fake(RAW_MAX_BYTES + 1024);
  assert.equal(entryAt('/x', 'old', { fsImpl: past }), null, 'past it');
  const readBytes = past.read.reduce((sum, len) => sum + len, 0);
  assert.ok(readBytes <= RAW_MAX_BYTES + CHUNK_BYTES, `reads no more than its window (${readBytes})`);
});

test('uuidAt: the uuid of the line starting at an offset, and null for anything that is not a line start', () => {
  const lines = ['one', 'two', 'three'].map(uuid => JSON.stringify({ uuid }));
  const file = tmpFile(lines.join('\n') + '\n');
  const at = lines.reduce((offsets, line, i) => [...offsets, (offsets[i] ?? 0) + Buffer.byteLength(line) + 1], [0]);
  assert.equal(uuidAt(file, at[1]), 'two');
  const mid = tmpFile(`${JSON.stringify({ uuid: 'a' })}\n`);
  assert.equal(uuidAt(mid, 2), null, 'inside the line');
  assert.equal(uuidAt(mid, -1), null);
  assert.equal(uuidAt(mid, 1.5), null);
});

test('history tail: report.raw is what readSync returned, not just the lines it kept', () => {
  // ~1 KiB lines, so one read chunk holds hundreds of them while the tail keeps one or two.
  const lines = Array.from({ length: 1200 }, (_, i) => JSON.stringify({ n: i, pad: 'x'.repeat(1024) }));
  const file = tmpFile(`${lines.join('\n')}\n`);
  let readBytes = 0;
  const fsImpl = {
    openSync: (...a) => fs.openSync(...a),
    fstatSync: (...a) => fs.fstatSync(...a),
    closeSync: (...a) => fs.closeSync(...a),
    readSync: (...a) => { const n = fs.readSync(...a); readBytes += n; return n; },
  };
  const report = {};
  const text = historyTail(file, { maxBytes: 2048, report, fsImpl });
  assert.ok(text.length > 0, 'the tail kept a line');
  assert.equal(report.kept <= 2048, true, 'kept stays within its budget');
  assert.ok(report.raw >= CHUNK_BYTES, 'a whole chunk was read for the tail');
  assert.equal(report.raw, readBytes, 'the published count is the bytes read from the file');
});

test('history tail: the descriptor is closed even when the read fails', () => {
  const closed = [];
  const failing = {
    openSync: () => 42,
    fstatSync: () => ({ size: 10 }),
    readSync: () => { throw new Error('EIO'); },
    closeSync: fd => closed.push(fd),
  };
  assert.equal(historyTail('/x', { maxBytes: 100, fsImpl: failing }), '');
  assert.deepEqual(closed, [42]);
});

test('wholeLinesFrom: the exact bytes up to the last newline that fits, never a line still being written', () => {
  const file = tmpFile('one\ntwo\nthree\npart');
  const read = (start, maxBytes) => {
    const r = wholeLinesFrom(file, { start, maxBytes });
    return [r.size, r.data.toString('utf8')];
  };
  assert.deepEqual(read(0, 1000), [18, 'one\ntwo\nthree\n']);
  assert.deepEqual(read(0, 9), [18, 'one\ntwo\n']);
  assert.deepEqual(read(4, 1000), [18, 'two\nthree\n']);
  assert.deepEqual(read(14, 1000), [18, ''], 'only a partial line left');
  assert.deepEqual(read(18, 1000), [18, ''], 'at the end');
  // A first line longer than the window is read whole.
  assert.deepEqual(read(8, 2), [18, 'three\n']);
  const bytes = 'é\n'.repeat(3);
  const multi = tmpFile(bytes);
  assert.equal(wholeLinesFrom(multi, { start: 0, maxBytes: 4 }).data.length, 3, 'bytes, not characters');
});

test('wholeLinesFrom: a line over the line limit is skipped by its length, not read and not thrown on', () => {
  const long = 'x'.repeat(CHUNK_BYTES * 2 + 5);
  const file = tmpFile(`one\n${long}\ntwo\n`);
  const r = wholeLinesFrom(file, { start: 4, maxBytes: 8, lineMax: 64 });
  assert.equal(r.data.length, 0);
  assert.equal(r.skipped, long.length + 1, 'its bytes and its newline, across read chunks');
  assert.equal(wholeLinesFrom(file, { start: 4 + r.skipped, maxBytes: 8, lineMax: 64 }).data.toString(), 'two\n', 'the read after it goes on');
  assert.equal(wholeLinesFrom(file, { start: 0, maxBytes: 100, lineMax: 64 }).data.toString(), 'one\n', 'lines before it are read as usual');

  const unfinished = tmpFile(`one\n${long}`);
  const still = wholeLinesFrom(unfinished, { start: 4, maxBytes: 8, lineMax: 64 });
  assert.deepEqual([still.data.length, still.skipped], [0, undefined], 'a long line still being written is waited for');
});

test('forward: `end` stops before a line still being written, `withStart` gives each line its offset, `progress` the resume point', () => {
  const file = tmpFile('one\ntwo\nthree\npart');
  assert.deepEqual(strs(linesForward(file, { end: 8 })), ['one', 'two']);
  assert.deepEqual(strs(linesForward(file, { end: 6 })), ['one'], 'end inside "two"');
  assert.deepEqual([...linesForward(file, { withStart: true })].map(l => [l.line.toString(), l.start]), [['one', 0], ['two', 4], ['three', 8]]);

  const progress = {};
  const good = tmpFile('one\ntwo\n');
  assert.deepEqual(strs(linesForward(good, { progress })), ['one', 'two']);
  assert.equal(progress.end, 8, 'just past the newest newline read');
  fs.appendFileSync(good, 'three\n');
  assert.deepEqual(strs(linesForward(good, { start: progress.end })), ['three'], 'resuming from it reads what was appended');
  assert.deepEqual(strs(linesForward(good, { start: progress.end })), ['three'], 'and a line still being written is left for next time');
});

test('history tail: `report.end` is where the newest line read ends, and `cut` says the budget stopped it', () => {
  const file = tmpFile('line one\nline two\nline three\n');
  const report = {};
  assert.equal(historyTail(file, { maxBytes: 15, report }), 'line three\n');
  assert.equal(report.cut, true);
  assert.equal(report.end, 29, 'past "line three\\n"');
  const all = {};
  assert.equal(historyTail(file, { maxBytes: 1000, report: all }), 'line one\nline two\nline three\n');
  assert.equal(all.cut, undefined);
  assert.equal(all.end, 29);

  const partial = tmpFile('one\ntwo\npart');
  const p = {};
  assert.equal(historyTail(partial, { maxBytes: 100, report: p }), 'one\ntwo\n');
  assert.equal(p.end, 8, 'never past the line still being written');
  const empty = {};
  assert.equal(historyTail(tmpFile(''), { maxBytes: 100, report: empty }), '');
  assert.equal(empty.end, 0);

  // A line `keeps` turns down costs no budget, and `end` moves past it all the same.
  const lines = ['a', 'b', 'c'].map(u => `${JSON.stringify({ uuid: u })}\n`).join('');
  const skip = {};
  assert.equal(historyTail(tmpFile(lines), { maxBytes: 100, keeps: () => false, report: skip }), '');
  assert.equal(skip.end, Buffer.byteLength(lines));
});

test('history forward: what was appended after an offset, oldest first, and a budget that stops it says so', () => {
  const a = `${JSON.stringify({ uuid: 'a' })}\n`;
  const b = `${JSON.stringify({ uuid: 'b' })}\n`;
  const c = `${JSON.stringify({ uuid: 'c' })}\n`;
  const file = tmpFile(a + b);
  const report = {};
  assert.equal(historyForward(file, { start: Buffer.byteLength(a), maxBytes: 1000, report }), b);
  assert.equal(report.cut, undefined);
  assert.equal(report.end, Buffer.byteLength(a + b));
  assert.equal(historyForward(file, { start: report.end, maxBytes: 1000 }), '', 'nothing appended: nothing to send');
  fs.appendFileSync(file, c);
  const more = {};
  assert.equal(historyForward(file, { start: report.end, maxBytes: 1000, report: more }), c);
  assert.equal(more.end, Buffer.byteLength(a + b + c));

  // A budget that cannot hold the next line stops before it, never past it.
  const tight = {};
  assert.equal(historyForward(file, { start: 0, maxBytes: Buffer.byteLength(a) + 2, report: tight }), a);
  assert.equal(tight.cut, true);
  assert.equal(tight.end, Buffer.byteLength(a));

  // `keeps` turns a line down and costs it nothing, as in historyTail.
  const keeps = {};
  const all = a + b + c;
  assert.equal(historyForward(tmpFile(all), { maxBytes: 1000, keeps: e => e.uuid !== 'b', report: keeps }), a + c);
  assert.equal(keeps.end, Buffer.byteLength(all), 'and the read still resumes past it');

  // `end` leaves out a line still being written.
  const partial = {};
  assert.equal(historyForward(tmpFile('one\ntwo\npart'), { end: 6, maxBytes: 100, report: partial }), 'one\n');
  assert.equal(partial.end, 4);
});

test('history forward: the raw budget stopping the read is a cut, not a complete delta', () => {
  const a = `${JSON.stringify({ uuid: 'a' })}\n`;
  const file = tmpFile(a + `${JSON.stringify({ uuid: 'b' })}\n`);
  // Enough reply budget for everything, and a raw budget that runs out inside the second line: the reader never got
  // it, so the delta is incomplete and the caller must fall back whole.
  const report = {};
  assert.equal(historyForward(file, { maxBytes: 1000, rawMax: Buffer.byteLength(a) + 4, report }), a);
  assert.equal(report.cut, true);
  // The lines it did read are still exactly what was appended: a cut changes where the caller resumes, not content.
  assert.equal(report.end, Buffer.byteLength(a));
  const roomy = {};
  assert.equal(historyForward(file, { maxBytes: 1000, rawMax: 1000, report: roomy }), a + `${JSON.stringify({ uuid: 'b' })}\n`);
  assert.equal(roomy.cut, undefined, 'a read that reached the end is not a cut');
});

test('historyTailAsync: the same answer as historyTail, and a re-read parses only what the file gained', async () => {
  const file = tmpFile('line one\nline two\nline three\n');
  const cache = createHistoryCache();
  const opts = { maxBytes: 15, cache, cacheKey: 'k' };
  assert.equal(await historyTailAsync(file, opts), historyTail(file, { maxBytes: 15 }));
  assert.equal(await historyTailAsync(file, opts), 'line three\n');

  // Nothing changed: the second read does no IO beyond the stat.
  const quiet = countingFs();
  const again = await historyTailAsync(file, { ...opts, fsImpl: quiet });
  assert.equal(again, 'line three\n');
  assert.deepEqual(quiet.reads, []);

  // Grown by one line: only the bytes past what the last read covered are read.
  const size = fs.statSync(file).size;
  fs.appendFileSync(file, 'line four\n');
  const spy = countingFs();
  const grown = await historyTailAsync(file, { ...opts, fsImpl: spy });
  assert.equal(grown, historyTail(file, { maxBytes: 15 }));
  assert.equal(grown, 'line four\n');
  assert.ok(spy.reads.some(r => r.pos === size), `the appended bytes are read from the old size: ${JSON.stringify(spy.reads)}`);
  // Two small anchor reads beside it: the bytes the last read ended on, to see the file was not truncated and regrown.
  assert.ok(spy.reads.every(r => r.pos >= size || r.len <= ANCHOR_BYTES), `only the appended bytes and a bounded anchor are read: ${JSON.stringify(spy.reads)}`);
});

test('historyTailAsync: reads that come back short still cover the whole file', async () => {
  const lines = Array.from({ length: 20 }, (_, i) => JSON.stringify({ uuid: `u${i}`, text: 'z'.repeat(i * 30) }));
  const file = tmpFile(lines.join('\n') + '\n');
  for (const maxBytes of [200, 1 << 20]) {
    for (const n of [1, 7, CHUNK_BYTES - 1]) {
      const short = {
        stat: file => fs.promises.stat(file),
        open: async (f, flags) => {
          const fh = await fs.promises.open(f, flags);
          return {
            stat: () => fh.stat(),
            close: () => fh.close(),
            // Never more than `n` bytes, the way a slow or partial read returns.
            read: async (buf, off, len, pos) => {
              const r = await fh.read(buf, off, Math.min(len, n), pos);
              return { bytesRead: Math.min(r.bytesRead, n) };
            },
          };
        },
      };
      assert.equal(await historyTailAsync(file, { maxBytes, cache: createHistoryCache(), cacheKey: `short${n}`, fsImpl: short }), historyTail(file, { maxBytes }), `n=${n} maxBytes=${maxBytes}`);
    }
  }
});

test('historyTailAsync: identical to historyTail as a file grows, over every budget and end offset', async () => {
  const file = tmpFile('');
  const cache = createHistoryCache();
  const keeps = e => e.keep;
  const shrink = e => ({ ...e, text: e.text.slice(0, 8) });
  const parts = [];
  for (let i = 0; i < 30; i++) {
    parts.push(JSON.stringify({ uuid: `u${i}`, n: i, keep: i % 4 !== 0, text: 'x'.repeat((i % 5) * 40) }));
  }
  for (const part of parts) {
    // Cut lines in the middle sometimes, so a read ends inside one.
    fs.appendFileSync(file, `${part}\n${part.slice(0, 7)}`.slice(0, part.length * (part.length % 3 === 0 ? 1 : 2)));
    if (part.length % 4 !== 0) fs.appendFileSync(file, '\n');
    const size = fs.statSync(file).size;
    for (const end of [Infinity, Math.floor(size / 2), size - 1]) {
      for (const maxBytes of [120, 900, 1 << 20]) {
        for (const [keep, useKeeps] of [[keeps, true], [null, false]]) {
          const opts = { end, maxBytes, keeps: keep, shrink, parsed: true };
          // One key per reader: what a line is depends on `keeps`, as it does per engine in chat-runner.
          const cacheKey = `grow\0${useKeeps}`;
          const want = historyTail(file, opts);
          const got = await historyTailAsync(file, { ...opts, cache, cacheKey });
          assert.deepEqual(got, want, `end=${end} maxBytes=${maxBytes} keeps=${useKeeps}`);
          const rc = {};
          const rg = {};
          assert.equal(historyTail(file, { ...opts, report: rc }).jsonl, (await historyTailAsync(file, { ...opts, report: rg, cache, cacheKey })).jsonl);
          // raw differs by design: the cached read reads only what the file gained.
          assert.deepEqual({ cut: rg.cut, kept: rg.kept }, { cut: rc.cut, kept: rc.kept }, 'the same report.cut and kept bytes');
        }
      }
    }
  }
});

test('historyTailAsync: a file rewritten in place or truncated is not answered from the cache', async () => {
  const file = tmpFile('aa\nbb\ncc\n');
  const cache = createHistoryCache();
  const opts = { maxBytes: 1000, cache, cacheKey: 'r' };
  assert.equal(await historyTailAsync(file, opts), 'aa\nbb\ncc\n');
  // Same size, different bytes: the mtime says it is not an append.
  fs.writeFileSync(file, 'xx\nyy\nzz\n');
  const when = new Date(Date.now() + 2000);
  fs.utimesSync(file, when, when);
  assert.equal(await historyTailAsync(file, opts), 'xx\nyy\nzz\n');
  // Truncated.
  fs.truncateSync(file, 6);
  assert.equal(await historyTailAsync(file, opts), historyTail(file, opts));
});

test('historyTailAsync: a cached read that cannot cover the answer reads the file again, and is still right', async () => {
  const file = tmpFile('');
  for (let i = 0; i < 50; i++) fs.appendFileSync(file, `${JSON.stringify({ i, text: 'y'.repeat(100) })}\n`);
  const cache = createHistoryCache({ maxRetainedBytes: 300 });
  for (const maxBytes of [250, 1 << 20, 400, 1 << 20, 1 << 20]) {
    assert.equal(await historyTailAsync(file, { maxBytes, cache, cacheKey: 't' }), historyTail(file, { maxBytes }));
  }
});

test('historyTailAsync: a read its budget stopped is answered from the cache, stop and all', async () => {
  const file = tmpFile('');
  for (let i = 0; i < 50; i++) fs.appendFileSync(file, `${JSON.stringify({ i, text: 'y'.repeat(60) })}\n`);
  const cache = createHistoryCache();
  const opts = { maxBytes: 400, cache, cacheKey: 'stopped' };
  const want = historyTail(file, { maxBytes: 400 });
  assert.equal(await historyTailAsync(file, opts), want);
  assert.ok(want.length > 0 && want.length < fs.statSync(file).size, 'the budget stopped it short of the file');
  const quiet = countingFs();
  assert.equal(await historyTailAsync(file, { ...opts, fsImpl: quiet }), want);
  assert.deepEqual(quiet.reads, [], 'the cached lines include the one it stopped on, so a re-read stops the same way');
});

test('historyTailAsync: a read its raw budget stopped is answered from the cache, stop and all', async () => {
  const file = tmpFile('');
  for (let i = 0; i < 50; i++) fs.appendFileSync(file, `${JSON.stringify({ i, text: 'y'.repeat(20) })}\n`);
  const cache = createHistoryCache();
  const opts = { maxBytes: 1 << 20, rawMaxBytes: 400, cache, cacheKey: 'rawStopped' };
  const want = historyTail(file, { maxBytes: opts.maxBytes, rawMaxBytes: opts.rawMaxBytes });
  assert.equal(await historyTailAsync(file, opts), want);
  assert.ok(want.length > 0 && want.length < fs.statSync(file).size, 'the raw budget stopped it short of the file');
  const quiet = countingFs();
  assert.equal(await historyTailAsync(file, { ...opts, fsImpl: quiet }), want);
  assert.deepEqual(quiet.reads, [], 'the line the raw budget ran out on is examined too, so a re-read stops the same way');
});

test('historyTailAsync: the bound counts the records of lines a read skipped, not only the text it kept', async () => {
  const file = tmpFile('');
  for (let i = 0; i < 10; i++) fs.appendFileSync(file, `${JSON.stringify({ i })}\n`);
  // Ten records and no text: the records alone are over this bound, so the
  // read is not cached rather than kept with memory the bound does not count.
  const cache = createHistoryCache({ maxRetainedBytes: 400 });
  const opts = { maxBytes: 1 << 20, cache, cacheKey: 'skipped', keeps: () => false };
  assert.equal(await historyTailAsync(file, opts), '');
  assert.equal(cache.get('skipped'), undefined, 'a read whose skipped lines pass the bound is not cached');
  assert.equal(await historyTailAsync(file, opts), '', 'and reading it again gives the same answer');
});

test('historyTailAsync: a gap whose skipped lines do not fit is not parsed into the entry', async () => {
  const file = tmpFile(`${JSON.stringify({ i: 0, text: 'start', keep: true })}\n`);
  const cache = createHistoryCache({ maxRetainedBytes: 600 });
  const opts = { maxBytes: 1 << 20, cache, cacheKey: 'gap', keeps: e => e.keep !== false };
  assert.equal(await historyTailAsync(file, opts), historyTail(file, opts));
  assert.ok(cache.get('gap'), 'the first read fits');
  for (let i = 1; i <= 20; i++) fs.appendFileSync(file, `${JSON.stringify({ i, keep: false })}\n`);
  assert.equal(await historyTailAsync(file, opts), historyTail(file, opts));
  assert.equal(cache.get('gap'), undefined, 'the grown entry would hold more records than the bound, so it is read again instead');
});

test('createHistoryCache: reads of one key run one at a time, in order', async () => {
  const cache = createHistoryCache();
  const order = [];
  const step = (name, ms) => cache.run('same', async () => {
    order.push(`start ${name}`);
    await new Promise(r => setTimeout(r, ms));
    order.push(`end ${name}`);
  });
  await Promise.all([step('a', 20), step('b', 1)]);
  assert.deepEqual(order, ['start a', 'end a', 'start b', 'end b']);
  await cache.run('other', async () => order.push('other'));
  assert.equal(order[3], 'end b', 'a different key does not wait for it');
});

test('historyTailAsync: a file truncated and regrown past the cached end is not answered from the cache', async () => {
  const line = (u, c) => `{"uuid":"${u}","text":"${'x'.repeat(20)}","c":"${c}"}`;
  const file = tmpFile(`${Array.from({ length: 12 }, (_, i) => line(`OLD${i}`, 'a')).join('\n')}\n`);
  const before = fs.statSync(file).size;
  const cache = createHistoryCache();
  const opts = { maxBytes: 1 << 20, cache, cacheKey: 'trunc' };
  assert.equal(await historyTailAsync(file, opts), historyTail(file, opts));
  // Truncated far below the cached end and regrown past it before any read sees
  // the smaller size: the stat alone looks like an append.
  fs.truncateSync(file, 10);
  fs.appendFileSync(file, `${Array.from({ length: 12 }, (_, i) => line(`NEW${i}`, 'b')).join('\n')}\n`);
  assert.ok(fs.statSync(file).size >= before, 'the regrown file is at least as long as the cached one');
  const got = await historyTailAsync(file, opts);
  assert.equal(got, historyTail(file, opts));
  assert.ok(!got.includes('OLD'), 'no line of the old file survives the regrow');
});

test('historyTailAsync: a same-size rewrite with its mtime put back is not answered from the cache', async () => {
  const line = (u, c) => `{"uuid":"${u}","text":"${'x'.repeat(30)}","c":"${c}"}`;
  const file = tmpFile(`${['AA0', 'AA1', 'AA2'].map(u => line(u, 'a')).join('\n')}\n`);
  const old = fs.statSync(file);
  const cache = createHistoryCache();
  const opts = { maxBytes: 1 << 20, cache, cacheKey: 'same' };
  assert.equal(await historyTailAsync(file, opts), historyTail(file, opts));
  // Let the clock move past the filesystem's timestamp tick, so the rewrite is
  // later than the stat the cache holds, as a real one would be.
  await new Promise(r => setTimeout(r, 30));
  fs.writeFileSync(file, `${['BB0', 'BB1', 'BB2'].map(u => line(u, 'b')).join('\n')}\n`);
  assert.equal(fs.statSync(file).size, old.size, 'the rewrite is the same size');
  fs.utimesSync(file, old.atimeMs / 1000, old.mtimeMs / 1000);
  assert.ok(Math.abs(fs.statSync(file).mtimeMs - old.mtimeMs) < 2, 'the mtime is back where it was');
  const got = await historyTailAsync(file, opts);
  assert.equal(got, historyTail(file, opts));
  assert.ok(!got.includes('AA'), 'the old lines are not served');
});

test('historyTailAsync: a rewrite under an unfinished last line is not answered from the cache', async () => {
  const file = tmpFile('{"uuid":"A0"}\n{"uuid":"A1"}\n{"uuid":"part');
  const size = fs.statSync(file).size;
  const cache = createHistoryCache();
  const opts = { maxBytes: 1 << 20, cache, cacheKey: 'part' };
  assert.equal(await historyTailAsync(file, opts), '{"uuid":"A0"}\n{"uuid":"A1"}\n');
  // Same length, different bytes, a newer mtime, and still an unfinished last
  // line: the cached end is not the stat size, so the size check alone misses it.
  fs.writeFileSync(file, '{"uuid":"B0"}\n{"uuid":"B1"}\n{"uuid":"part');
  assert.equal(fs.statSync(file).size, size, 'the rewrite is the same size');
  const when = new Date(Date.now() + 2000);
  fs.utimesSync(file, when, when);
  assert.equal(await historyTailAsync(file, opts), '{"uuid":"B0"}\n{"uuid":"B1"}\n');
});

test('historyTailAsync: an entry that grows past the rendered bound is re-bounded, not kept whole', async () => {
  const file = tmpFile('');
  const cache = createHistoryCache({ maxRetainedBytes: 1200 });
  const opts = { maxBytes: 200, cache, cacheKey: 'bound' };
  for (let i = 0; i < 5; i++) fs.appendFileSync(file, `${JSON.stringify({ i, text: 'y'.repeat(20) })}\n`);
  assert.equal(await historyTailAsync(file, opts), historyTail(file, opts));
  const cached = cache.get('bound');
  assert.ok(cached, 'a read within the bound is cached');
  const firstCount = cached.lines.length;
  for (let i = 5; i < 100; i++) fs.appendFileSync(file, `${JSON.stringify({ i, text: 'y'.repeat(20) })}\n`);
  assert.equal(await historyTailAsync(file, opts), historyTail(file, opts));
  const after = cache.get('bound');
  assert.ok(!after || after.lines.length <= firstCount + 2, `a growing entry is re-bounded: ${after && after.lines.length}`);
});
