/**
 * Project icons' images: the pure checks an
 * image passes before it's stored, whether it was read from a repository or
 * uploaded. Its type comes from its bytes, never a file name or a header; an
 * SVG is checked against an allowlist (projectIconSvg.ts) and refused, not
 * repaired, when anything is outside it. The orchestrator never serves an icon
 * from a URL of its own: a project's icons travel inline, as data: URIs in the
 * project view its owner reads (iconSrc), drawn only in an <img>.
 */
/// <reference lib="es2022.intl" />
import { createHash } from 'node:crypto';
import { checkSvg, looksLikeSvg } from './projectIconSvg';

/**
 * The most an icon's image may be: a favicon is a few KiB (termag's own are 0.4 to 4), and every icon a
 * project shows travels inline in its owner's project list, so a larger app icon is simply not a candidate.
 */
export const ICON_MAX_BYTES = 32 * 1024;

export type IconMime = 'image/svg+xml' | 'image/png' | 'image/x-icon' | 'image/gif' | 'image/jpeg' | 'image/webp';

const startsWith = (b: Uint8Array, bytes: readonly number[], at = 0) => bytes.every((x, i) => b[at + i] === x);
const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

/** What an image is, from its first bytes; null for anything that isn't one of the six. */
export function sniffIcon(b: Uint8Array): IconMime | null {
  if (b.length >= 8 && startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  // ICO: reserved 0, type 1, then at least one image.
  if (b.length >= 6 && startsWith(b, [0, 0, 1, 0]) && (b[4] | (b[5] << 8)) > 0) return 'image/x-icon';
  if (b.length >= 6 && (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a')) return 'image/gif';
  if (b.length >= 3 && startsWith(b, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'image/webp';
  if (looksLikeSvg(b)) return 'image/svg+xml';
  return null;
}

/** A PNG's size from its header, or null when it's not a PNG with one. */
export function pngSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 24 || !startsWith(b, [0x89, 0x50, 0x4e, 0x47]) || ascii(b, 12, 16) !== 'IHDR') return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/**
 * An icon as the browser draws it: a data: URI, inline in the view that names it. An SVG's names UTF-8, the
 * encoding checkIcon read it in: a MIME charset outranks an XML declaration, so the browser reads its bytes
 * as the allowlist did.
 */
export function iconSrc(icon: { mimeType: string; data: Uint8Array }): string {
  const type = icon.mimeType === 'image/svg+xml' ? 'image/svg+xml;charset=utf-8' : icon.mimeType;
  return `data:${type};base64,${Buffer.from(icon.data).toString('base64')}`;
}

export type CheckedIcon = { ok: true; mimeType: IconMime; sha256: string; data: Buffer } | { ok: false; error: string };

/** The checks every stored icon passes: its size, its type from its bytes, and an SVG's allowlist. */
export function checkIcon(input: Uint8Array): CheckedIcon {
  if (input.length === 0) return { ok: false, error: 'The image is empty' };
  if (input.length > ICON_MAX_BYTES) return { ok: false, error: `Keep the image to ${ICON_MAX_BYTES / 1024} KB` };
  const mimeType = sniffIcon(input);
  if (!mimeType) return { ok: false, error: 'That is not a PNG, ICO, GIF, JPEG, WebP or SVG image' };
  const data = Buffer.from(input);
  if (mimeType === 'image/svg+xml') {
    // Bytes that aren't UTF-8 (another charset, a UTF-16 BOM) are refused, never read one way here and another
    // in the browser. The decoder drops a UTF-8 BOM.
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); } catch { return { ok: false, error: 'The SVG is not UTF-8 text' }; }
    const svg = checkSvg(text);
    if (!svg.ok) return { ok: false, error: `The SVG has ${svg.why}` };
  }
  return { ok: true, mimeType, sha256: createHash('sha256').update(data).digest('hex'), data };
}

// ── The choice ──────────────────────────────────────────────────────────────

/** What a project shows: automatic (each repository's detected icon, else its letter), the letters, or an image. */
export type IconChoice = 'auto' | 'letter' | 'image' | 'emoji';

/** The stored iconChoice as the API says it: null is automatic, and an image that's gone is automatic too. */
export function iconChoiceOf(row: { iconChoice: string | null; iconId: string | null; iconEmoji?: string | null }): { choice: IconChoice; imageId: string | null; emoji?: string } {
  if (row.iconChoice === 'emoji' && row.iconEmoji) return { choice: 'emoji', imageId: null, emoji: row.iconEmoji };
  if (row.iconChoice === 'letter') return { choice: 'letter', imageId: null };
  if (row.iconChoice === 'image' && row.iconId) return { choice: 'image', imageId: row.iconId };
  return { choice: 'auto', imageId: null };
}

export type IconChoicePlan =
  | { ok: true; iconChoice: string | null; iconId: string | null; iconEmoji?: string }
  | { ok: false; error: string };

/** A PUT …/icon body: `{ choice: 'auto' | 'letter' }` or `{ choice: 'image', iconId }`. */
export function planIconChoice(body: unknown): IconChoicePlan {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (b.choice === 'emoji') {
    const emoji = b.emoji;
    if (typeof emoji !== 'string' || !emoji || emoji.length > 64
      || [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(emoji)].length !== 1
      || !(/\p{Extended_Pictographic}/u.test(emoji) || /^\p{Regional_Indicator}{2}$/u.test(emoji) || /^[0-9#*]\uFE0F?\u20E3$/u.test(emoji))) {
      return { ok: false, error: 'Pick a single emoji' };
    }
    return { ok: true, iconChoice: 'emoji', iconId: null, iconEmoji: emoji };
  }
  if (b.choice === 'auto') return { ok: true, iconChoice: null, iconId: null };
  if (b.choice === 'letter') return { ok: true, iconChoice: 'letter', iconId: null };
  if (b.choice === 'image') {
    if (typeof b.iconId !== 'string' || !b.iconId.trim() || b.iconId.length > 64) return { ok: false, error: 'Name the image: iconId' };
    return { ok: true, iconChoice: 'image', iconId: b.iconId.trim() };
  }
  return { ok: false, error: "choice is 'auto', 'letter' or 'image'" };
}
