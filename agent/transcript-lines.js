'use strict';

// Whole lines of a Claude Code transcript, read in chunks. A message with
// images is one JSONL line holding their base64 (several MB each), so a
// byte-window read can split it, and a window smaller than the line loses
// it and every line before it. These readers hand out whole lines, and
// `historyTail` shrinks an oversized one before counting it.
//
// The backward readers exist twice, over the same state machine: the sync one
// (`linesBackward`) for a one-off page, and the async one (`linesBackwardAsync`)
// for the chat history the agent rebuilds on every poll, which must not block
// the agent's event loop. `historyTailAsync` reads that tail from a cache of
// the lines the last read examined (`createHistoryCache`), so a file that only
// grew parses just the bytes it grew by, and one that did not change at all
// parses nothing.

const fs = require('node:fs');

const CHUNK_BYTES = 1024 * 1024;
// No line is read past this: four images at the Messages API's cap are ~21 MB of base64.
const LINE_MAX_BYTES = 48 * 1024 * 1024;
// A longer line is parsed and shrunk before it counts against the budget.
const SHRINK_LINE_BYTES = 256 * 1024;
// How much of the file one read may cover, whatever it keeps.
const RAW_MAX_BYTES = 192 * 1024 * 1024;
// What a cached line costs besides its text: the record itself (start, rawLen,
// keep, text, event) and its slot in the list. A line `keeps` says no to holds
// no text, but enough of them still add up, so the cache bound counts this for
// every record it retains, skipped lines included.
const CACHED_LINE_BYTES = 64;

/** The backward reader's state: the line it is assembling out of earlier chunks. */
function newBackward() {
  return { carry: [], carryLen: 0, sawNewline: false, tooLong: false };
}

/**
 * The lines the chunk `buf` (whose first byte is at `base`) completes, newest
 * first, updating `state` for the chunks that come before it. A line longer
 * than LINE_MAX_BYTES is dropped, as is one `base` cuts.
 */
function backwardChunk(state, buf, base) {
  const out = [];
  let hi = buf.length;
  for (let i = buf.length - 1; i >= 0; i--) {
    if (buf[i] !== 0x0a) continue;
    if (state.sawNewline && !state.tooLong) {
      const line = Buffer.concat([buf.subarray(i + 1, hi), ...state.carry]);
      if (line.length) out.push({ line, start: base + i + 1 });
    }
    state.sawNewline = true;
    state.tooLong = false;
    state.carry = [];
    state.carryLen = 0;
    hi = i;
  }
  if (state.sawNewline && !state.tooLong && hi > 0) {
    state.carryLen += hi;
    if (state.carryLen > LINE_MAX_BYTES) { state.tooLong = true; state.carry = []; } else state.carry.unshift(buf.subarray(0, hi));
  }
  return out;
}

/**
 * Whole lines of `file` between byte offsets `start` and `end`, newest
 * first, as Buffers without their newline. A line cut by either offset is
 * left out, as is one longer than LINE_MAX_BYTES. `withStart`: each as
 * `{ line, start }`, with the byte offset the line starts at. `stats.read`,
 * when given, counts the bytes actually returned by `readSync` (a whole
 * chunk can be read for a few lines, and a caller that stops early leaves
 * the rest unread).
 */
function* linesBackward(file, { start = 0, end = Infinity, withStart = false, fsImpl = fs, stats = null } = {}) {
  let fd = null;
  try {
    fd = fsImpl.openSync(file, 'r');
    const size = fsImpl.fstatSync(fd).size;
    const stop = Math.max(0, Math.min(start, size));
    let pos = Math.max(stop, Math.min(end, size));
    // Bytes after the last newline before `end` are a line still being written.
    const state = newBackward();
    while (pos > stop) {
      const n = Math.min(CHUNK_BYTES, pos - stop);
      const buf = Buffer.alloc(n);
      fsImpl.readSync(fd, buf, 0, n, pos - n);
      if (stats) stats.read += n;
      pos -= n;
      for (const l of backwardChunk(state, buf, pos)) yield withStart ? l : l.line;
    }
    // The first line is whole only when it starts the file or follows a newline.
    if (state.sawNewline && !state.tooLong && state.carryLen > 0) {
      let whole = stop === 0;
      if (!whole) {
        const prev = Buffer.alloc(1);
        fsImpl.readSync(fd, prev, 0, 1, stop - 1);
        if (stats) stats.read += 1;
        whole = prev[0] === 0x0a;
      }
      if (whole) {
        const first = { line: Buffer.concat(state.carry), start: stop };
        yield withStart ? first : first.line;
      }
    }
  } catch {
    // Unreadable: no lines.
  } finally {
    if (fd != null) { try { fsImpl.closeSync(fd); } catch { /* already gone */ } }
  }
}

/**
 * `linesBackward` over fs.promises, so the agent's event loop keeps running
 * while a history read waits on the disk. `fsImpl` is a `fs.promises`-shaped
 * object: `open(file, 'r')` for a handle with `stat`, `read` and `close`.
 */
async function* linesBackwardAsync(file, { start = 0, end = Infinity, withStart = false, fsImpl = fs.promises, stats = null } = {}) {
  let fh = null;
  try {
    fh = await fsImpl.open(file, 'r');
    const size = (await fh.stat()).size;
    const stop = Math.max(0, Math.min(start, size));
    let pos = Math.max(stop, Math.min(end, size));
    const state = newBackward();
    while (pos > stop) {
      const n = Math.min(CHUNK_BYTES, pos - stop);
      const buf = Buffer.alloc(n);
      // A read may come back short; the chunk's bytes must still be the ones at
      // its offset, so fill it (a short file is the only way it ends early).
      const start = pos - n;
      let got = 0;
      while (got < n) {
        const { bytesRead } = await fh.read(buf, got, n - got, start + got);
        if (!bytesRead) break;
        got += bytesRead;
      }
      if (!got) break;
      if (stats) stats.read += got;
      pos = start;
      for (const l of backwardChunk(state, buf.subarray(0, got), start)) yield withStart ? l : l.line;
    }
    if (state.sawNewline && !state.tooLong && state.carryLen > 0) {
      let whole = stop === 0;
      if (!whole) {
        const prev = Buffer.alloc(1);
        const { bytesRead } = await fh.read(prev, 0, 1, stop - 1);
        if (stats) stats.read += bytesRead;
        whole = bytesRead === 1 && prev[0] === 0x0a;
      }
      if (whole) {
        const first = { line: Buffer.concat(state.carry), start: stop };
        yield withStart ? first : first.line;
      }
    }
  } catch {
    // Unreadable: no lines.
  } finally {
    if (fh != null) { try { await fh.close(); } catch { /* already gone */ } }
  }
}


/**
 * Whole lines of `file` between byte offsets `start` and `end`, oldest first,
 * as Buffers without their newline. A line either offset splits is left out,
 * as is one longer than LINE_MAX_BYTES; reading stops after RAW_MAX_BYTES.
 * `withStart`: each as `{ line, start }`, with the byte offset the line
 * starts at. `progress.end` moves to the byte offset just past the newest
 * newline read, lines left out included, so a caller reading forward can
 * resume where this one got to, and `progress.capped` says the raw budget, not
 * `end`, stopped the read, so lines after it were never read. `stats.read`, when
 * given, counts the bytes actually returned by `readSync` (whole chunks, as
 * linesBackward does).
 */
function* linesForward(file, { start = 0, end = Infinity, withStart = false, progress = null, fsImpl = fs, stats = null, rawMax = RAW_MAX_BYTES } = {}) {
  let fd = null;
  try {
    fd = fsImpl.openSync(file, 'r');
    const size = fsImpl.fstatSync(fd).size;
    let pos = Math.max(0, Math.min(start, size));
    let skip = false;
    if (pos > 0) {
      const prev = Buffer.alloc(1);
      fsImpl.readSync(fd, prev, 0, 1, pos - 1);
      if (stats) stats.read += 1;
      skip = prev[0] !== 0x0a;
    }
    const stop = Math.max(pos, Math.min(end, size));
    const limit = Math.min(stop, pos + rawMax);
    let carry = [];
    let carryLen = 0;
    let carryStart = pos;
    while (pos < limit) {
      const chunk = pos;
      const n = Math.min(CHUNK_BYTES, limit - pos);
      const buf = Buffer.alloc(n);
      fsImpl.readSync(fd, buf, 0, n, pos);
      if (stats) stats.read += n;
      pos += n;
      let lo = 0;
      for (let i = 0; i < n; i++) {
        if (buf[i] !== 0x0a) continue;
        if (progress) progress.end = chunk + i + 1;
        if (!skip && carryLen + (i - lo) <= LINE_MAX_BYTES) {
          const line = Buffer.concat([...carry, buf.subarray(lo, i)]);
          if (line.length) yield withStart ? { line, start: carryLen ? carryStart : chunk + lo } : line;
        }
        skip = false;
        carry = [];
        carryLen = 0;
        lo = i + 1;
        carryStart = chunk + lo;
      }
      if (lo < n && !skip) {
        if (!carryLen) carryStart = chunk + lo;
        carryLen += n - lo;
        if (carryLen > LINE_MAX_BYTES) { skip = true; carry = []; carryLen = 0; } else carry.push(buf.subarray(lo));
      }
    }
    // Stopped at the raw budget: the file has lines after `limit` this read never reached.
    if (progress && limit < stop) progress.capped = true;
  } catch {
    // Unreadable: no more lines.
  } finally {
    if (fd != null) { try { fsImpl.closeSync(fd); } catch { /* already gone */ } }
  }
}

/** The byte offset just past the last newline of `file` before `end`, or 0. */
function lastNewlineEnd(file, end = Infinity, { fsImpl = fs } = {}) {
  let fd = null;
  try {
    fd = fsImpl.openSync(file, 'r');
    const size = fsImpl.fstatSync(fd).size;
    let pos = Math.max(0, Math.min(end, size));
    const buf = Buffer.alloc(CHUNK_BYTES);
    while (pos > 0) {
      const n = Math.min(CHUNK_BYTES, pos);
      fsImpl.readSync(fd, buf, 0, n, pos - n);
      const nl = buf.subarray(0, n).lastIndexOf(0x0a);
      if (nl >= 0) return pos - n + nl + 1;
      pos -= n;
    }
    return 0;
  } catch {
    return 0;
  } finally {
    if (fd != null) { try { fsImpl.closeSync(fd); } catch { /* already gone */ } }
  }
}


/**
 * One line of a history read, as the read counts it. `keep` is false for a
 * line `keeps` says no to, one that does not parse, or (with `shrink`) one
 * that cannot be shrunk; such a line costs its raw bytes but no budget.
 * `text` is the line as it goes into the JSONL, `event` the parsed event when
 * this parse already made one (null for a small line read without `keeps`,
 * which the entry builder parses itself).
 */
function readTailLine(buf, { keeps, shrink }) {
  let e = null;
  let text;
  if (keeps) {
    try { e = JSON.parse(buf.toString('utf8')); } catch { return { keep: false }; }
    if (!keeps(e)) return { keep: false };
    if (buf.length <= SHRINK_LINE_BYTES) text = buf.toString('utf8');
    else { try { e = shrink(e); text = JSON.stringify(e); } catch { return { keep: false }; } }
  } else if (buf.length <= SHRINK_LINE_BYTES) {
    text = buf.toString('utf8');
  } else {
    try { e = shrink(JSON.parse(buf.toString('utf8'))); text = JSON.stringify(e); } catch { return { keep: false }; }
  }
  return { keep: true, text, event: e };
}

/**
 * One history read's budgets and output, fed lines newest first: `line` for a
 * Buffer just read, `take` for a `{ start, rawLen, keep, text, event }` a
 * cache kept (they count the same). `examined` is every line looked at, newest
 * first, in that cached record shape; `stopped` says the budget ran out.
 * `pageMax`, `pageNewer` and `anchor` are `historyTail`'s paging rules: a line
 * that does not fit is only the read stopping when a kept line is one the
 * browser can page from, and is shrunk to the room left or skipped for its
 * size otherwise, so a page never ends on a divider alone.
 */
function tailAccumulator({ maxBytes, pageMax = null, pageNewer = false, anchor = null, rawMaxBytes = RAW_MAX_BYTES, shrink = e => e, keeps, report }) {
  const kept = [];
  const examined = [];
  let used = 0;
  let raw = 0;
  let stopped = false;
  // Whether a kept line is one paging can start from (see `anchor`). Every kept
  // line is until the caller says otherwise, and one that does not parse is
  // taken as one rather than proving it is not.
  let anchored = false;
  // A line over its budget is cut even when the read goes on past it: it is
  // then a hole for paging, which `report.cut` says.
  const cut = () => { if (report) report.cut = true; };
  const stop = () => { cut(); stopped = true; };
  // A page's own budget is the most this file can be read with; a line past it
  // is one no read can return, so it cannot be left for paging to reach.
  const wholePage = Math.max(maxBytes, pageMax ?? 0);
  // The line's event, for the shrink to a budget. A small line read without
  // `keeps` has none; parsing its kept text is the parse the entry builder
  // would have done, so it costs nothing the read would not have paid anyway.
  const eventOf = rec => {
    if (rec.event) return rec.event;
    try { return JSON.parse(rec.text); } catch { return null; }
  };
  // `rec`'s line shrunk to `budget`, or null when it cannot be.
  const shrunkTo = (rec, budget) => {
    const e = eventOf(rec);
    if (!e) return null;
    try {
      const event = shrink(e, budget);
      const text = JSON.stringify(event);
      return { text, bytes: Buffer.byteLength(text) + 1, event };
    } catch { return null; }
  };
  const accept = rec => {
    // The first line examined is the newest one before `end`: where it ends is
    // the resume boundary a delta cursor sends, whatever the budgets kept and
    // wherever the read stopped, and it costs no extra read to know.
    if (report && report.end === undefined) report.end = rec.start + rec.rawLen + 1;
    raw += rec.rawLen + 1;
    // The line that runs the raw budget out is examined too: a cached read
    // replays lines to reproduce this stop, and without it the stop would not
    // come back, so every poll of an unchanged file would read it all again.
    examined.push(rec);
    if (raw > rawMaxBytes) { stop(); return; }
    if (!rec.keep) return;
    let line = rec.text;
    let bytes = Buffer.byteLength(line) + 1;
    let event = rec.event;
    if (bytes > maxBytes) {
      // Shrunk to the budget it is read under, not only above SHRINK_LINE_BYTES:
      // a smaller line can still be over a page's leftover, and a tool_result's
      // head and reference fit where its whole body does not.
      const shrunk = shrunkTo(rec, maxBytes);
      if (shrunk && shrunk.bytes < bytes) ({ text: line, bytes, event } = shrunk);
    }
    if (bytes > maxBytes) {
      cut();
      // A whole page holds it: stop here, so the next page starts at this line
      // rather than walking back from an older one and never seeing it. Only
      // when an entry newer than it can page from: one of the lines this read
      // kept that `anchor` allows, or one the caller's page already holds
      // (`pageNewer`). With neither the next page could not start, and the
      // line is skipped for its size as before, so the page still shows the
      // lines before it.
      if (bytes <= wholePage && (anchored || pageNewer)) stopped = true;
      return;
    }
    if (used + bytes > maxBytes) {
      cut();
      // It fits a page but not the room the lines above it left. Stopping here
      // is only paging's business when a kept line is one paging can start
      // from (`anchor`, or the caller's page); otherwise the page would end on
      // a divider with nothing to page from, so the line is shrunk to the room
      // left, or skipped for its size, and the page goes on to the lines before
      // it.
      if (anchored || pageNewer) { stopped = true; return; }
      const left = maxBytes - used;
      const shrunk = left > 0 ? shrunkTo(rec, left) : null;
      if (!shrunk || shrunk.bytes >= bytes || shrunk.bytes > left) return;
      ({ text: line, bytes, event } = shrunk);
    }
    used += bytes;
    // One that does not parse is taken as one paging can start from rather than
    // proving it is not.
    const one = event ?? eventOf(rec);
    kept.push({ ...rec, text: line, event });
    if (!anchor || one == null || anchor(one)) anchored = true;
  };
  return {
    get stopped() { return stopped; },
    get examined() { return examined; },
    line(buf, start) {
      const r = readTailLine(buf, { keeps, shrink });
      accept({ start, rawLen: buf.length, keep: r.keep, text: r.text, event: r.event });
    },
    take(rec) { accept(rec); },
    result() {
      const out = kept.slice().reverse();
      return { jsonl: out.length ? `${out.map(r => r.text).join('\n')}\n` : '', parsed: out.map(r => r.event) };
    },
  };
}

/**
 * The newest whole lines of `file` before byte offset `end` that fit in
 * `maxBytes`, as JSONL text, oldest first. A line over SHRINK_LINE_BYTES
 * is parsed and passed through `shrink` (which swaps its images' base64 for
 * references), and one that does not parse is skipped: the lines before it
 * are kept. `shrink` gets the line's event and the budget it must fit, so it
 * can cut what it must to keep the line. A line that does not fit — after
 * `shrink` has cut it to its head when that is the only way it can stay —
 * stops the read, and `report.cut` says older lines were left for paging to
 * start at; one no page can hold (`pageMax`, the most a whole page of this
 * file takes) is skipped instead, so nothing older is blocked behind it. A
 * line `keeps` (when given) says no to is skipped too, and costs nothing of
 * `maxBytes`. `maxBytes` may be less than a page (the room a paging read has
 * left), and then a line between the two is left for paging, never dropped
 * between kept lines (`historyBefore` walks back from the oldest kept entry,
 * so a skipped line newer than every kept one is one paging cannot reach) —
 * but only when an entry newer than it can page from: one this read kept, or
 * one the caller's page already holds (`pageNewer`). `anchor` (when given)
 * says which kept line the browser can page from: a divider or a compaction's
 * summary is drawn as no entry of its own, and a page of only those has
 * nothing for the next page to start at, whatever it kept. With no such entry,
 * the line is the newest on the page and paging has nowhere to start, so it is
 * skipped and the page shows the lines before it rather than coming back
 * empty. The same holds for a line over the room the kept lines left: shrunk
 * to that room, and otherwise stopped at or skipped by that rule, so a divider
 * alone never ends a page. `report.raw` is how many bytes it read from the
 * file (whole read chunks, so it includes what it skipped or stopped before
 * using) and `report.kept` how many of them are in the returned text, for the
 * orchestrator's chat spans. `report.end`, for the orchestrator's chat spans
 * too, is the byte offset just past the newest complete line at or before
 * `end` — where a later read of what was appended resumes from, whatever the
 * budget kept. With `parsed`, the result is `{ jsonl, parsed }`:
 * `parsed` is each line's event when the read parsed it, so the entry builder
 * need not parse it again.
 */
function historyTail(file, { end = Infinity, maxBytes, pageMax = null, pageNewer = false, anchor = null, rawMaxBytes = RAW_MAX_BYTES, shrink = e => e, keeps = null, report = null, parsed = false, fsImpl = fs } = {}) {
  const acc = tailAccumulator({ maxBytes, pageMax, pageNewer, anchor, rawMaxBytes, shrink, keeps, report });
  const io = { read: 0 };
  for (const { line, start } of linesBackward(file, { end, withStart: true, fsImpl, stats: io })) {
    acc.line(line, start);
    if (acc.stopped) break;
  }
  const out = acc.result();
  if (report) {
    report.raw = io.read;
    report.kept = Buffer.byteLength(out.jsonl);
    // No line examined (an empty or unreadable file): nothing to resume after.
    if (report.end === undefined) report.end = 0;
  }
  return parsed ? out : out.jsonl;
}

/** Whole lines of a just-opened file from `from` to `to`, oldest first, as `{ line, start }`; empty lines included. */
async function* linesBetween(fh, from, to, stats = null) {
  let pos = from;
  let carry = [];
  let carryLen = 0;
  let carryStart = from;
  let skip = false;
  while (pos < to) {
    const n = Math.min(CHUNK_BYTES, to - pos);
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, pos);
    if (!bytesRead) return;
    if (stats) stats.read += bytesRead;
    let lo = 0;
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] !== 0x0a) continue;
      if (!skip) yield { line: Buffer.concat([...carry, buf.subarray(lo, i)]), start: carryStart };
      skip = false;
      carry = [];
      carryLen = 0;
      carryStart = pos + i + 1;
      lo = i + 1;
    }
    if (lo < bytesRead && !skip) {
      carryLen += bytesRead - lo;
      if (carryLen > LINE_MAX_BYTES) { skip = true; carry = []; carryLen = 0; } else carry.push(buf.subarray(lo));
    }
    pos += bytesRead;
  }
}

/**
 * Run `fn` alone for `key`, after any read of that key already running: two
 * callers must not each act on the same state across their awaits.
 */
function serialByKey(locks, key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(() => {}, () => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return next;
}

/** The bytes one cached record retains, as `maxRetainedBytes` counts them. */
const retainedOf = r => CACHED_LINE_BYTES + (r.keep ? Buffer.byteLength(r.text) + 1 : 0);

/** The bytes a cached read retains, as `maxRetainedBytes` counts them: every record, and the text of the ones it kept. */
const retainedBytes = recs => recs.reduce((n, r) => n + retainedOf(r), 0);

// The bytes a cached read ends on, which a read against a file that was
// truncated and regrown between two stats no longer finds: long enough that
// new content on old offsets changes them, short enough to read every poll.
const ANCHOR_BYTES = 256;

/** The bytes of `file` in `[end - ANCHOR_BYTES, end)`, or null when they cannot be read. */
async function readAnchor(file, end, fsImpl, stats = null) {
  const start = Math.max(0, end - ANCHOR_BYTES);
  const len = end - start;
  if (!len) return Buffer.alloc(0);
  let fh = null;
  try {
    fh = await fsImpl.open(file, 'r');
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const { bytesRead } = await fh.read(buf, got, len - got, start + got);
      if (!bytesRead) break;
      got += bytesRead;
    }
    if (stats) stats.read += got;
    return got === len ? buf : null;
  } catch {
    return null;
  } finally {
    if (fh) { try { await fh.close(); } catch { /* already gone */ } }
  }
}

/** Whether `file` still holds the bytes `entry` ends on: a truncate and regrow replaces them. */
async function anchorHolds(file, entry, fsImpl, stats) {
  const anchor = await readAnchor(file, entry.size, fsImpl, stats);
  return Boolean(anchor && anchor.equals(entry.anchor));
}

/**
 * The parsed lines of the transcript files chat history reads, one entry per
 * file, so a re-read parses only the bytes a file grew by. `run` serializes a
 * key's reads (two history RPCs must not each append the same bytes), and the
 * entries are bounded by count and by the bytes they retain: a read's text
 * (at most its budget, 8 MiB for chat history) plus a record for every line it
 * examined, the skipped ones included, so `maxRetainedBytes` defaults to twice
 * that and a whole entry fits; one that grows past that anyway, or does not
 * fit at all, is not cached, and its read is simply made again.
 */
function createHistoryCache({ maxEntries = 3, maxRetainedBytes = 16 * 1024 * 1024 } = {}) {
  const entries = new Map();
  const locks = new Map();
  return {
    maxRetainedBytes,
    /** Run `fn` alone for `key`, after any read of that key already running. */
    run(key, fn) { return serialByKey(locks, key, fn); },
    get(key) {
      const entry = entries.get(key);
      if (entry) { entries.delete(key); entries.set(key, entry); }
      return entry;
    },
    set(key, entry) {
      entries.delete(key);
      entries.set(key, entry);
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    },
    delete(key) { entries.delete(key); },
    clear() { entries.clear(); },
  };
}

/**
 * `historyTail`'s read, from the cache: the file's identity (inode, size,
 * mtime, ctime) and the bytes the cached read ends on say whether the lines
 * already parsed still apply, and a file that only grew is parsed from the
 * last complete line the cache covers. A cache that cannot answer (the entry
 * was too large to keep, or the file shrank, was rewritten or was replaced)
 * falls back to reading the file again, exactly as `historyTail` does, and
 * keeps what that read examined.
 */
async function cachedTail(file, opts, cache, cacheKey, fsImpl, stats) {
  const { end, shrink, keeps } = opts;
  let st;
  try { st = await fsImpl.stat(file); } catch { return { jsonl: '', parsed: [] }; }
  const to = Math.min(st.size, Number.isFinite(end) ? end : st.size);
  let entry = cache.get(cacheKey);
  if (entry && (entry.dev !== st.dev || entry.ino !== st.ino || entry.statSize > st.size)) entry = null;
  // A stat that saw no growth but a different mtime or ctime is a rewrite in
  // place, not an append. ctime cannot be set back from user space, so it
  // catches one whose mtime was; the stat size (not the complete-line
  // coverage) catches one under an unfinished last line.
  if (entry && entry.statSize === st.size && (entry.mtimeMs !== st.mtimeMs || entry.ctimeMs !== st.ctimeMs)) entry = null;
  // A truncate and a regrow between two reads never shows the smaller size:
  // the bytes the cache ends on do, if they are no longer the file's.
  if (entry && st.size !== entry.statSize && !(await anchorHolds(file, entry, fsImpl, stats))) entry = null;
  if (entry && to > entry.size) {
    try {
      const from = entry.size;
      // Parse the gap only while what it adds fits under the bound: a gap that
      // could not is read again as a plain read instead, so one growth cannot
      // put more in the cache's memory than the cache is allowed to hold.
      const added = await parseBetween(file, from, to, { shrink, keeps, maxRetained: cache.maxRetainedBytes - entry.retained }, fsImpl, stats);
      if (!added.over) {
        entry.lines.push(...added.records);
        entry.size = added.size;
        entry.statSize = st.size;
        entry.mtimeMs = st.mtimeMs;
        entry.ctimeMs = st.ctimeMs;
        entry.retained += added.retained;
      }
      // An entry that only ever grows would keep a long chat's whole transcript.
      if (added.over || entry.retained > cache.maxRetainedBytes) { cache.delete(cacheKey); entry = null; }
      else if (entry.size !== from) {
        const anchor = await readAnchor(file, entry.size, fsImpl, stats);
        if (anchor) entry.anchor = anchor;
        else { cache.delete(cacheKey); entry = null; }
      }
    } catch {
      entry = null;
    }
  }
  if (entry) {
    const acc = tailAccumulator(opts);
    let i = entry.lines.length - 1;
    for (; i >= 0; i--) {
      const rec = entry.lines[i];
      if (rec.start + rec.rawLen + 1 > to) continue;
      acc.take(rec);
      if (acc.stopped) break;
    }
    if (acc.stopped || (i < 0 && entry.complete)) return acc.result();
  }
  const acc = tailAccumulator(opts);
  for await (const { line, start } of linesBackwardAsync(file, { end: to, withStart: true, fsImpl, stats })) {
    acc.line(line, start);
    if (acc.stopped) break;
  }
  // Every line examined is one the next read needs: the kept ones, and the one
  // the budget stopped on, without which a re-read could never stop in the same
  // place. A read that stopped examined at most its budget plus that line; one
  // that examines more than the bound is not worth keeping, and is read again.
  const lines = acc.examined.slice().reverse();
  const retained = retainedBytes(lines);
  const newest = lines[lines.length - 1];
  const size = newest ? newest.start + newest.rawLen + 1 : 0;
  const anchor = retained <= cache.maxRetainedBytes ? await readAnchor(file, size, fsImpl, stats) : null;
  if (anchor) {
    cache.set(cacheKey, {
      dev: st.dev,
      ino: st.ino,
      statSize: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size,
      complete: !acc.stopped,
      retained,
      anchor,
      lines,
    });
  } else {
    cache.delete(cacheKey);
  }
  return acc.result();
}

/**
 * The complete lines of `file` from `from` to `to`, parsed as a history read
 * parses them, stopping as soon as the records retain more than `maxRetained`
 * (`over`: the gap does not fit, so none of it is kept).
 */
async function parseBetween(file, from, to, { shrink, keeps, maxRetained = Infinity }, fsImpl, stats) {
  const fh = await fsImpl.open(file, 'r');
  try {
    const records = [];
    let retained = 0;
    let size = from;
    for await (const { line, start } of linesBetween(fh, from, to, stats)) {
      const rawLen = line.length;
      // Empty lines are invisible to the reader; a line over its limit is dropped.
      if (rawLen && rawLen <= LINE_MAX_BYTES) {
        const r = readTailLine(line, { shrink, keeps });
        const rec = { start, rawLen, keep: r.keep, text: r.text, event: r.event };
        records.push(rec);
        retained += retainedOf(rec);
      }
      size = start + rawLen + 1;
      if (retained > maxRetained) return { records, retained, size, over: true };
    }
    return { records, retained, size, over: false };
  } finally {
    try { await fh.close(); } catch { /* already gone */ }
  }
}

/**
 * `historyTail` over fs.promises. With `cache` (a `createHistoryCache`) and
 * `cacheKey` (this file's key in it), the lines a previous read examined are
 * reused: a file that only grew is parsed from where that read stopped, and
 * one that did not change parses nothing. Everything else — the budgets, the
 * shrinking, the output, `parsed`, `report.raw` and `report.kept` — is
 * `historyTail`'s; `report.raw` counts what this call read, which a cached
 * read keeps to the bytes the file grew by, and `report.kept` is the returned
 * text. `cacheKey` must tell apart the `keeps` and `shrink` a read passes
 * (chat-runner keys it by the chat, the file and the engine): a line's kept
 * form depends on both.
 */
async function historyTailAsync(file, { end = Infinity, maxBytes, pageMax = null, pageNewer = false, anchor = null, rawMaxBytes = RAW_MAX_BYTES, shrink = e => e, keeps = null, report = null, parsed = false, cache = null, cacheKey = null, fsImpl = fs.promises } = {}) {
  const opts = { end, maxBytes, pageMax, pageNewer, anchor, rawMaxBytes, shrink, keeps, report };
  const io = { read: 0 };
  const out = cache && cacheKey
    ? await cache.run(cacheKey, () => cachedTail(file, opts, cache, cacheKey, fsImpl, io))
    : await readTail(file, opts, fsImpl, io);
  if (report) {
    report.raw = io.read;
    report.kept = Buffer.byteLength(out.jsonl);
    if (report.end === undefined) report.end = 0;
  }
  return parsed ? out : out.jsonl;
}

/** `historyTail`'s read with no cache. */
async function readTail(file, opts, fsImpl, stats) {
  const acc = tailAccumulator(opts);
  for await (const { line, start } of linesBackwardAsync(file, { end: opts.end, withStart: true, fsImpl, stats })) {
    acc.line(line, start);
    if (acc.stopped) break;
  }
  return acc.result();
}

/**
 * The whole lines of `file` from byte offset `start` up to `end`, oldest
 * first, as JSONL text: the delta counterpart of historyTail, for a caller
 * that already has everything before `start`. Lines are shrunk, kept and
 * skipped as in historyTail. `report.cut` is set when a budget left lines
 * unread (the caller falls back to a whole read) — the 192 MiB raw budget
 * included, which `linesForward` stops at before this loop's own check can
 * see it — and `report.end` is the byte offset to resume from next time.
 * `report.raw`/`report.kept` are the bytes read from the file and kept in the
 * returned text, as historyTail's.
 */
function historyForward(file, { start = 0, end = Infinity, maxBytes, shrink = e => e, keeps = null, report = null, fsImpl = fs, rawMax = RAW_MAX_BYTES } = {}) {
  const kept = [];
  let used = 0;
  let raw = 0;
  const io = { read: 0 };
  // Where the lines this read consumed end. `progress` moves past every
  // newline read, but a budget can stop the read in the middle of a chunk,
  // and resuming past a line the caller never got would lose it.
  let consumed = start;
  const progress = { end: start };
  const stop = () => { if (report) report.cut = true; };
  for (const { line: buf, start: at } of linesForward(file, { start, end, progress, withStart: true, fsImpl, stats: io, rawMax })) {
    consumed = at + buf.length + 1;
    raw += buf.length + 1;
    if (raw > rawMax) { stop(); break; }
    let line;
    if (keeps) {
      let e;
      try { e = JSON.parse(buf.toString('utf8')); } catch { continue; }
      if (!keeps(e)) continue;
      // The budget is the reply's (`maxBytes`), as historyTail's reads give it, so a delta shrinks a
      // tool body to its head and reference the same way a whole read does, never re-sending it whole.
      if (buf.length <= SHRINK_LINE_BYTES) line = buf.toString('utf8');
      else { try { line = JSON.stringify(shrink(e, maxBytes)); } catch { continue; } }
    } else if (buf.length <= SHRINK_LINE_BYTES) {
      line = buf.toString('utf8');
    } else {
      try { line = JSON.stringify(shrink(JSON.parse(buf.toString('utf8')), maxBytes)); } catch { continue; }
    }
    const bytes = Buffer.byteLength(line) + 1;
    if (bytes > maxBytes) continue;
    if (used + bytes > maxBytes) { stop(); consumed = at; break; }
    used += bytes;
    kept.push(line);
  }
  // The reader hit its raw budget: the lines after it were never read, so this is not a complete delta.
  if (progress.capped) stop();
  // A read that finished resumes past every line it read, the skipped ones
  // included, so a cursor cannot get stuck on a line `keeps` turns down.
  if (report) {
    report.end = report.cut ? consumed : Math.max(consumed, progress.end);
    report.raw = io.read;
    report.kept = used;
  }
  return kept.length ? `${kept.join('\n')}\n` : '';
}

/**
 * The whole lines of `file` before the line whose uuid is `before` (or
 * before byte offset `end`), newest first back to where `maxLines` is
 * reached on a line `startsTurn` says begins a turn (or `maxBytes` runs
 * out), as JSONL text, oldest first. Lines are shrunk and left for paging as
 * in historyTail, `keeps` included. `rawMax` bounds the bytes the search for `before` reads
 * (`raw`: how many it did) and `readMax` the bytes read after it (`read`),
 * so finding a line as far back as historyTail reached still leaves the
 * page its own budget. `found`: the file
 * has that line; `complete`: no line was dropped for its size and the text
 * reaches the file's first line; `starts`: each kept line's uuid to the offset it starts at. A
 * null `before` reads from `end`. `anchor` (when given) says which kept line
 * the browser can page from, as in historyTail: stopping for paging on a page
 * of only dividers leaves the browser's next request naming the same entry, so
 * with no such line kept the read goes on past the line that would have
 * stopped it. `pageNewer` says the caller's page already holds such a line,
 * from a newer session it read for the same page: that one can be paged from
 * too, so a stop here is safe.
 */
function historyBefore(file, { before = null, end = Infinity, maxBytes, pageMax = null, pageNewer = false, rawMax = RAW_MAX_BYTES, readMax = RAW_MAX_BYTES, maxLines = Infinity, startsTurn = () => true, keeps = () => true, anchor = null, shrink = e => e, fsImpl = fs } = {}) {
  const kept = [];
  const starts = new Map();
  let used = 0;
  let raw = 0;
  let read = 0;
  let dropped = false;
  // Whether a kept line is one paging can start from (see `anchor`).
  let anchored = false;
  let found = before == null;
  // A page's own budget: a line past it is one no read can return, so it is a
  // hole rather than a line the next page can reach.
  const wholePage = Math.max(maxBytes, pageMax ?? 0);
  const needle = before == null ? null : Buffer.from(JSON.stringify(before));
  const out = complete => ({ found, complete: complete && !dropped, starts, raw, read, jsonl: kept.length ? `${kept.reverse().join('\n')}\n` : '' });
  for (const { line: buf, start } of linesBackward(file, { end, withStart: true, fsImpl })) {
    if (!found) {
      raw += buf.length + 1;
      if (raw > rawMax) return out(false);
      if (buf.includes(needle)) {
        try { found = JSON.parse(buf.toString('utf8')).uuid === before; } catch { /* not the line */ }
      }
      continue;
    }
    read += buf.length + 1;
    if (read > readMax) return out(false);
    let e;
    try { e = JSON.parse(buf.toString('utf8')); } catch { continue; }
    if (!keeps(e)) continue;
    let line;
    if (buf.length <= SHRINK_LINE_BYTES) {
      line = buf.toString('utf8');
    } else {
      try { e = shrink(e, maxBytes); line = JSON.stringify(e); } catch { continue; }
    }
    let bytes = Buffer.byteLength(line) + 1;
    if (bytes > maxBytes && buf.length <= SHRINK_LINE_BYTES) {
      // Shrunk to the budget it is read under, as historyTail does: the head
      // and reference of a body can fit where the whole of it does not.
      try {
        const shrunkEvent = shrink(e, maxBytes);
        const shrunk = JSON.stringify(shrunkEvent);
        const shrunkBytes = Buffer.byteLength(shrunk) + 1;
        if (shrunkBytes < bytes) { e = shrunkEvent; line = shrunk; bytes = shrunkBytes; }
      } catch { /* keep the line as it was */ }
    }
    if (bytes > maxBytes) {
      // A whole page holds it: stop the read at this line, so the next page
      // starts from an entry newer than it and reaches it with a page's budget.
      // With no kept line to page from, stopping would hand back a page of only
      // dividers and the browser would ask for this same one again.
      if (bytes <= wholePage && (!anchor || anchored || pageNewer)) return out(false);
      // No page does, or no line kept can be paged from: dropped for its size,
      // so it is a hole in this one, and the lines before it are kept.
      dropped = true;
      continue;
    }
    if (used + bytes > maxBytes) {
      if (!anchor || anchored || pageNewer) return out(false);
      // The room left only: shrunk to it as historyTail does, and skipped for
      // its size when that cannot keep it, so the page reaches the lines before.
      const left = maxBytes - used;
      let shrunkLine = null;
      if (left > 0) { try { shrunkLine = JSON.stringify(shrink(e, left)); } catch { /* keep the line as it was */ } }
      const shrunkBytes = shrunkLine == null ? bytes : Buffer.byteLength(shrunkLine) + 1;
      if (shrunkLine != null && shrunkBytes < bytes && shrunkBytes <= left) { line = shrunkLine; bytes = shrunkBytes; }
      else { dropped = true; continue; }
    }
    used += bytes;
    kept.push(line);
    if (!anchor || anchor(e)) anchored = true;
    if (e && typeof e.uuid === 'string') starts.set(e.uuid, start);
    if (kept.length >= maxLines && startsTurn(e) && (!anchor || anchored || pageNewer)) return out(false);
  }
  return out(true);
}

/**
 * The parsed line of `file` whose uuid is `id`, newest first back to `end`,
 * or null when it is not among the RAW_MAX_BYTES read from there.
 */
function entryAt(file, id, { end = Infinity, fsImpl = fs } = {}) {
  if (typeof id !== 'string' || !id) return null;
  const needle = Buffer.from(JSON.stringify(id));
  let raw = 0;
  for (const buf of linesBackward(file, { end, fsImpl })) {
    raw += buf.length + 1;
    if (raw > RAW_MAX_BYTES) return null;
    if (!buf.includes(needle)) continue;
    try { const e = JSON.parse(buf.toString('utf8')); if (e && e.uuid === id) return e; } catch { /* not the line */ }
  }
  return null;
}

/** The uuid of the line that starts at byte offset `start` of `file`, if one does. */
function uuidAt(file, start, { fsImpl = fs } = {}) {
  if (!Number.isInteger(start) || start < 0) return null;
  for (const buf of linesForward(file, { start, fsImpl })) {
    try { const e = JSON.parse(buf.toString('utf8')); return e && typeof e.uuid === 'string' ? e.uuid : null; } catch { return null; }
  }
  return null;
}

/**
 * The file's bytes from offset `start` up to the last newline that fits in
 * `maxBytes`, exactly as stored, so the orchestrator's copy stays byte for
 * byte the file (chat-transcript-read). A first line longer than `maxBytes`
 * is read whole up to `lineMax` (LINE_MAX_BYTES). A longer one is not read: `skipped` is
 * its length with its newline, so the caller can step past it, and `data` is
 * empty. Bytes after the last newline (a line still being written) are left
 * for the next read.
 */
function wholeLinesFrom(file, { start = 0, maxBytes, lineMax = LINE_MAX_BYTES, fsImpl = fs } = {}) {
  const fd = fsImpl.openSync(file, 'r');
  try {
    const size = fsImpl.fstatSync(fd).size;
    if (start >= size) return { size, data: Buffer.alloc(0) };
    let want = Math.min(size - start, maxBytes);
    for (;;) {
      const buf = Buffer.alloc(want);
      const n = fsImpl.readSync(fd, buf, 0, want, start);
      const cut = buf.subarray(0, n).lastIndexOf(0x0a);
      if (cut >= 0) return { size, data: buf.subarray(0, cut + 1) };
      if (start + n >= size) return { size, data: Buffer.alloc(0) };
      if (want >= lineMax) return { size, data: Buffer.alloc(0), ...lineEndAfter(fd, start, start + n, size, fsImpl) };
      want = Math.min(size - start, lineMax, want * 2);
    }
  } finally {
    try { fsImpl.closeSync(fd); } catch { /* already gone */ }
  }
}

/** `{ skipped }` up to and including the first newline at or after `from`, or nothing while the line is still being written. */
function lineEndAfter(fd, start, from, size, fsImpl) {
  const buf = Buffer.alloc(CHUNK_BYTES);
  for (let pos = from; pos < size;) {
    const n = fsImpl.readSync(fd, buf, 0, Math.min(CHUNK_BYTES, size - pos), pos);
    if (n <= 0) break;
    const nl = buf.subarray(0, n).indexOf(0x0a);
    if (nl >= 0) return { skipped: pos + nl + 1 - start };
    pos += n;
  }
  return {};
}

module.exports = { ANCHOR_BYTES, CHUNK_BYTES, LINE_MAX_BYTES, RAW_MAX_BYTES, SHRINK_LINE_BYTES, createHistoryCache, entryAt, historyBefore, historyForward, historyTail, historyTailAsync, lastNewlineEnd, linesBackward, linesBackwardAsync, linesForward, serialByKey, uuidAt, wholeLinesFrom };
