// Maps an identity onto the monogram's data tables. Pure, so it is tested
// without a DOM.
import { pick, seededRng } from '../seed';
import { avatarSeed, type AvatarIdentity } from '../types';
import { MONOGRAM_GEOMETRY, MONOGRAM_PALETTE } from './data';

export interface MonogramLook {
  initials: string;
  fill: string;
  ink: string;
  /** A stable key for this look (tests and debugging). */
  key: string;
}

/** The first letter of the first two words, or the first two characters of one word. */
export function initialsOf(name: string, letters: 1 | 2): string {
  const words = name.trim().split(/[\s._\-/]+/).filter(Boolean);
  if (words.length === 0) return '?';
  const first = (w: string) => Array.from(w)[0] ?? '';
  let out = first(words[0]);
  if (letters === 2) out += words.length > 1 ? first(words[1]) : (Array.from(words[0])[1] ?? '');
  return out.toLocaleUpperCase();
}

export function monogramLook(identity: AvatarIdentity, size: number): MonogramLook {
  const seed = avatarSeed(identity);
  const colour = pick(seededRng(seed), MONOGRAM_PALETTE);
  const initials = initialsOf(identity.name, size < MONOGRAM_GEOMETRY.oneLetterBelow ? 1 : 2);
  return { initials, fill: colour.fill, ink: colour.ink, key: `${colour.id}:${initials}` };
}
