import { beforeEach, describe, expect, it } from 'vitest';
import { forgetAllHeld, heldFor, heldPreview, heldSegments, heldSendable, joinHeld, resetHeldForTests, setHeld, steerWay, subscribeHeld, workingHint, type HeldMessage } from './heldMessages';

const msg = (id: string, text: string, extra: Partial<HeldMessage> = {}): HeldMessage => ({ id, text, images: [], files: [], boxFiles: [], ...extra });

class MemStore {
  map = new Map<string, string>();
  get length() { return this.map.size; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, v); }
  removeItem(k: string) { this.map.delete(k); }
}

describe('steerWay', () => {
  const idle = { running: false, liveTurn: false, stopRequested: false, compacting: false };
  const working = { ...idle, running: true };

  it('sends as usual when nothing runs', () => {
    expect(steerWay(idle, true)).toBe('send');
  });

  it('sends into a live Claude turn, which reads it after its next tool call', () => {
    expect(steerWay({ ...working, liveTurn: true }, true)).toBe('send');
  });

  it('never stops a turn that takes nothing mid-turn: the message is the next turn', () => {
    expect(steerWay(working, true)).toBe('next');
    expect(steerWay({ ...working, liveTurn: true }, false)).toBe('next');
    expect(steerWay({ ...working, liveTurn: true, compacting: true }, true)).toBe('next');
    expect(steerWay({ ...working, liveTurn: true, stopRequested: true }, true)).toBe('next');
  });
});

describe('workingHint', () => {
  it('keeps the old words without the flag', () => {
    expect(workingHint(null, 'next', false)).toBe('sent after this turn');
    expect(workingHint(null, 'send', true)).toBe('it reads this at its next step');
  });

  it('says where a steer goes, and that Queue holds it', () => {
    expect(workingHint('steer', 'send', true)).toBe('it reads this at its next step');
    expect(workingHint('steer', 'next', false)).toBe('sent after this turn');
    expect(workingHint('queue', 'send', true)).toBe('queued until this turn ends');
  });

  it('names an agent that takes nothing mid-turn, never offering a steer it cannot do', () => {
    expect(workingHint('steer', 'next', false, 'Cursor')).toBe("Cursor can't take messages mid-turn: sent after this turn");
    expect(workingHint('queue', 'next', false, 'Cursor')).toBe('queued until this turn ends');
  });
});

describe('joinHeld and heldPreview', () => {
  it('joins held messages in order, a blank line between, with all their attachments', () => {
    const img = { id: 'i', mediaType: 'image/png', data: 'x', src: 's', name: 'a.png' };
    const joined = joinHeld([msg('a', ' do X instead '), msg('b', 'and also Y', { images: [img] }), msg('c', '  ')]);
    expect(joined.text).toBe('do X instead\n\nand also Y');
    expect(joined.images).toEqual([img]);
  });

  it('shows the first line, cut, or what an attachments-only message carries', () => {
    expect(heldPreview(msg('a', 'first line\nsecond'))).toBe('first line');
    expect(heldPreview(msg('a', 'x'.repeat(200)), 10)).toBe(`${'x'.repeat(9)}…`);
    expect(heldPreview(msg('a', '', { lost: 2 }))).toBe('2 attachments');
  });
});

describe('heldSegments', () => {
  it('keeps a /goal command its own message, and ordinary neighbours together, in order', () => {
    const a = msg('a', 'check the README');
    const b = msg('b', 'and the docs');
    const g = msg('g', '/goal Run the tests');
    const texts = (list: HeldMessage[]) => heldSegments(list).map(s => s.map(m => m.text));
    expect(texts([a, b])).toEqual([['check the README', 'and the docs']]);
    expect(texts([a, g])).toEqual([['check the README'], ['/goal Run the tests']]);
    expect(texts([g, a])).toEqual([['/goal Run the tests'], ['check the README']]);
    expect(texts([a, g, b])).toEqual([['check the README'], ['/goal Run the tests'], ['and the docs']]);
    // Only a leading slash command is a goal; one mentioned mid-sentence is ordinary text.
    expect(texts([msg('x', 'Explain /goal clear')])).toEqual([['Explain /goal clear']]);
  });
});

describe('the held list', () => {
  beforeEach(() => resetHeldForTests());

  it('keeps each chat its own list, tells subscribers, and empties', () => {
    const store = new MemStore();
    let calls = 0;
    const off = subscribeHeld(() => { calls++; });
    setHeld('p|main', [msg('a', 'one'), msg('b', 'two')], store);
    expect(heldFor('p|main', store).map(m => m.text)).toEqual(['one', 'two']);
    expect(heldFor('p|other', store)).toEqual([]);
    setHeld('p|main', [], store);
    expect(heldFor('p|main', store)).toEqual([]);
    expect(store.map.size).toBe(0);
    expect(calls).toBe(2);
    off();
  });

  it('keeps the text across a reload, and says which attachments were not kept', () => {
    const store = new MemStore();
    const img = { id: 'i', mediaType: 'image/png', data: 'x', src: 's', name: 'a.png' };
    setHeld('p|main', [msg('a', 'one', { images: [img] }), msg('b', 'two')], store);
    resetHeldForTests();
    const back = heldFor('p|main', store);
    expect(back.map(m => [m.id, m.text, m.lost])).toEqual([['a', 'one', 1], ['b', 'two', undefined]]);
    expect(back[0].images).toEqual([]);
  });

  it('keeps each person their own list, and forgets every list on sign-out', () => {
    const store = new MemStore();
    store.setItem('unrelated', 'x');
    setHeld('u1|p|main', [msg('a', 'mine')], store);
    expect(heldFor('u2|p|main', store)).toEqual([]);
    forgetAllHeld(store);
    expect(heldFor('u1|p|main', store)).toEqual([]);
    expect([...store.map.keys()]).toEqual(['unrelated']);
  });

  it('says which held messages have anything to send', () => {
    expect(heldSendable(msg('a', 'text'))).toBe(true);
    expect(heldSendable(msg('a', '', { lost: 1 }))).toBe(false);
  });

  it('reads a broken stored list as empty', () => {
    const store = new MemStore();
    store.setItem('termag.chat.held.p|main', '{nope');
    expect(heldFor('p|main', store)).toEqual([]);
  });
});
