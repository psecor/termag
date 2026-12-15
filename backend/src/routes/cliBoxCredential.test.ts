import { describe, it, expect } from 'vitest';
import { boxCredentialMayChange } from './cliBoxCredential';
import type { CliCredential } from './cliApi';

const device: CliCredential = {
  kind: 'device', sessionId: 's1', deviceName: 'mbp',
  expiresAt: new Date('2026-11-04T01:00:00Z'), maxExpiresAt: new Date('2026-11-05T00:00:00Z'),
};
const box: CliCredential = { kind: 'box', boxId: 'i-devbox' };
const unbound: CliCredential = { kind: 'box', boxId: null };

describe('boxCredentialMayChange', () => {
  it('lets a sign-in change any of its owner\'s boxes, whatever made them', () => {
    for (const parent of ['i-devbox', 'i-elsewhere', null, undefined]) {
      expect(boxCredentialMayChange(device, parent)).toBe(true);
    }
  });

  it('lets a box change a box it created', () => {
    expect(boxCredentialMayChange(box, 'i-devbox')).toBe(true);
  });

  it('refuses a box on itself, a box another box made, a box a person made and a box that is not there', () => {
    // Its own box's parent is whatever made it, never the box itself.
    expect(boxCredentialMayChange(box, 'i-other-box')).toBe(false);
    expect(boxCredentialMayChange(box, null)).toBe(false);
    expect(boxCredentialMayChange(box, undefined)).toBe(false);
  });

  it('refuses a box token bound to no box, even on a parentless box', () => {
    expect(boxCredentialMayChange(unbound, null)).toBe(false);
    expect(boxCredentialMayChange(unbound, undefined)).toBe(false);
  });
});
