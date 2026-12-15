import { describe, expect, it } from 'vitest';
import { startsInLab, type StartInLabInputs } from './startInLab';

const bareLanding: StartInLabInputs = { landing: true, legacyRoute: false, pathname: '/', search: '', hash: '', startInLab: true, toPhone: false };

describe('startsInLab', () => {
  it('sends a page load at the bare address to Lab for a person who chose it', () => {
    expect(startsInLab(bareLanding)).toBe(true);
  });

  it('leaves the chat alone for a person who has not chosen it, or who cannot (the flag is off)', () => {
    expect(startsInLab({ ...bareLanding, startInLab: false })).toBe(false);
    expect(startsInLab({ ...bareLanding, startInLab: undefined })).toBe(false);
  });

  it('leaves a move to / inside the app alone: only a page load is a landing', () => {
    expect(startsInLab({ ...bareLanding, landing: false })).toBe(false);
  });

  it('leaves a chat link, and an address with a query or a hash, where it was going', () => {
    expect(startsInLab({ ...bareLanding, pathname: '/p/p1' })).toBe(false);
    expect(startsInLab({ ...bareLanding, search: '?ws=feature' })).toBe(false);
    expect(startsInLab({ ...bareLanding, hash: '#top' })).toBe(false);
  });

  it("leaves the chat's old address (/chat) in the chat: its redirect to / is not a load of the bare address", () => {
    expect(startsInLab({ ...bareLanding, legacyRoute: true })).toBe(false);
  });

  it('leaves a phone in the chat, since its Lab would send it straight back', () => {
    expect(startsInLab({ ...bareLanding, toPhone: true })).toBe(false);
  });
});
