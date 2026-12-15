// A pane chat's earlier turns (chat/paneEarlier.ts): the transcript cut where the screen takes over.
import { describe, expect, it } from 'vitest';
import type { ChatItem } from './sdkChat';
import { earlierThanScreen, promptKey } from './paneEarlier';

const you = (key: string, text: string, midTurn = false): ChatItem => ({ kind: 'user', key, text, ...(midTurn ? { midTurn } : {}) });
const said = (key: string, text: string): ChatItem => ({ kind: 'text', key, text, streaming: false });

const transcript = [
  you('u1', 'Write the design doc for XAA'), said('a1', 'Here is the plan…'),
  you('u2', 'Now list the open questions,\nall of them'), said('a2', '1. The tenant id…'),
  you('u3', 'commit it'), said('a3', 'Committed.'),
];

describe('earlierThanScreen', () => {
  it("is everything before the screen's first prompt, matched loosely (the screen wraps and trims)", () => {
    const e = earlierThanScreen(transcript, ['now list the open   questions, all of']);
    expect(e.items.map(i => i.key)).toEqual(['u1', 'a1']);
    expect(e.overlaps).toBe(false);
  });

  it('cuts at the last time that prompt was sent, not an earlier one with the same words', () => {
    const again = [...transcript, you('u4', 'commit it'), said('a4', 'Nothing to commit.')];
    expect(earlierThanScreen(again, ['commit it']).items.map(i => i.key)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3']);
  });

  // Devin, #2372: both copies of a repeated prompt on screen. The newest alone would leave the first copy's turn
  // above the seam and below it.
  it('with a prompt repeated on screen, cuts at the copy the screen’s later prompts follow', () => {
    const again = [...transcript, you('u4', 'commit it'), said('a4', 'Nothing to commit.')];
    expect(earlierThanScreen(again, ['commit it', 'commit it']).items.map(i => i.key)).toEqual(['u1', 'a1', 'u2', 'a2']);
    // A later prompt the read doesn't have yet (the screen is ahead): the newest copy, as with one prompt.
    expect(earlierThanScreen(again, ['commit it', 'push it']).items.map(i => i.key)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3']);
  });

  // Devin and Bugbot, #2372: the screen repeats an older run of prompts after the read. The older copy lines up with
  // the screen's later prompt, but the turns after it aren't on screen, so the cut stays at the newest copy.
  it('never cuts at an older copy whose later turns are off the screen', () => {
    const read = [
      you('u1', 'continue'), said('a1', 'ok'), you('u2', 'check tests'), said('a2', 'green'),
      you('u3', 'Write the long explanation'), said('a3', 'Long…'), you('u4', 'continue'), said('a4', 'more'),
    ];
    expect(earlierThanScreen(read, ['continue', 'check tests']).items.map(i => i.key)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3']);
  });

  it("never cuts at a message taken in mid-turn, which isn't a prompt the screen shows as one", () => {
    const queued = [you('u1', 'first'), said('a1', 'ok'), you('q1', 'and also this', true), said('a2', 'done')];
    const e = earlierThanScreen(queued, ['and also this']);
    expect(e.items).toHaveLength(4);
    expect(e.overlaps).toBe(true);
  });

  it("with no prompt on screen (one reply fills it), is all of it, and says its end is on screen too", () => {
    const e = earlierThanScreen(transcript, []);
    expect(e.items.map(i => i.key)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3']);
    expect(e.overlaps).toBe(true);
  });

  it("with a prompt the transcript doesn't have (another session's), is all of it", () => {
    const other = earlierThanScreen(transcript, ['something else entirely']);
    expect(other.items).toHaveLength(6);
    // The screen moved on since the transcript was read: it says so, for a read of the rest.
    expect(other.behind).toBe(true);
    expect(earlierThanScreen(transcript, []).behind).toBe(false);
    expect(earlierThanScreen([], ['commit it'])).toEqual({ items: [], overlaps: false, behind: false });
  });

  // Devin, #2052: a short prompt on screen must match whole, not as the start of a longer one.
  it('matches a short prompt whole: "no" is not "now list files"', () => {
    const t = [you('u1', 'no'), said('a1', 'ok, stopping'), you('u2', 'now list files'), said('a2', 'a.ts b.ts')];
    expect(earlierThanScreen(t, ['no']).items.map(i => i.key)).toEqual([]);
    expect(earlierThanScreen(t, ['now list files']).items.map(i => i.key)).toEqual(['u1', 'a1']);
  });
});

// Devin, #2052: a slash command on screen is in the transcript as a command, so it can't be the cut, and one the screen
// shows above its first prompt is on screen, not earlier.
describe('earlierThanScreen and slash commands', () => {
  const cmd = (key: string, name: string): ChatItem => ({ kind: 'command', key, name, args: '', output: 'done', folded: [] });
  const t = [you('u1', 'Write the design doc'), said('a1', 'Done.'), cmd('c1', 'reload-plugins'), you('u2', 'List the open questions'), said('a2', '1. …')];

  it('cuts at the first prompt that isn\'t a command, and leaves out the commands the screen shows above it', () => {
    expect(earlierThanScreen(t, ['/reload-plugins', 'List the open questions']).items.map(i => i.key)).toEqual(['u1', 'a1']);
    // A command the screen doesn't show stays earlier.
    expect(earlierThanScreen(t, ['List the open questions']).items.map(i => i.key)).toEqual(['u1', 'a1', 'c1']);
  });

  it('with only commands on screen, is all of it but those commands', () => {
    const end = [you('u1', 'Write the design doc'), said('a1', 'Done.'), cmd('c1', 'model')];
    const e = earlierThanScreen(end, ['/model opus']);
    expect(e.items.map(i => i.key)).toEqual(['u1', 'a1']);
    expect(e.behind).toBe(false);
  });
});

describe('promptKey', () => {
  it('folds case and whitespace, and keeps a prompt’s start', () => {
    expect(promptKey('  Now  list\nthe ')).toBe('now list the');
    expect(promptKey('x'.repeat(200))).toHaveLength(80);
  });
});
