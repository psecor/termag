// The monogram as a still image: an SVG data: URI that needs no canvas or
// WebGL, so it is the still every renderer falls back to.
import type { AvatarStillProps } from '../types';
import { MONOGRAM_GEOMETRY, MONOGRAM_STATES, MONOGRAM_STILL_RINGS } from './data';
import { monogramLook } from './look';

const escapeXml = (s: string) => s.replace(/[<>&"']/g, c => `&#${c.charCodeAt(0)};`);

export function monogramSvg({ identity, state, size }: AvatarStillProps): string {
  const look = monogramLook(identity, size);
  const st = MONOGRAM_STATES[state];
  const ring = Math.max(MONOGRAM_GEOMETRY.ringMinPx, size * MONOGRAM_GEOMETRY.ring);
  const c = size / 2;
  const r = c - ring / 2;
  const face = c - ring - size * MONOGRAM_GEOMETRY.gap;
  const circumference = 2 * Math.PI * r;
  const dash = st.arc >= 1 ? '' : ` stroke-dasharray="${(circumference * st.arc).toFixed(2)} ${circumference.toFixed(2)}"`;
  const f = (n: number) => +n.toFixed(2);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">`,
    `<circle cx="${f(c)}" cy="${f(c)}" r="${f(r)}" fill="none" stroke="${MONOGRAM_STILL_RINGS[state]}" stroke-width="${f(ring)}"${dash} transform="rotate(-90 ${f(c)} ${f(c)})"/>`,
    `<g><circle cx="${f(c)}" cy="${f(c)}" r="${f(face)}" fill="${look.fill}"/>`,
    `<text x="50%" y="50%" dominant-baseline="central" text-anchor="middle" fill="${look.ink}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif" font-weight="600" font-size="${f(size * MONOGRAM_GEOMETRY.font)}">${escapeXml(look.initials)}</text></g>`,
    '</svg>',
  ].join('');
}

export function monogramStill(props: AvatarStillProps): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(monogramSvg(props))}`;
}
