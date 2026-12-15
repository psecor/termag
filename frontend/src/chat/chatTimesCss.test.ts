// A call's and a run's times (pages/chat/ChatTimes.tsx)
// are laid over the right of the head row and fade in on hover, so showing
// them moves nothing; only a running call's live counter always shows. jsdom
// does no layout, so this pins the rules in pages/chat/chat.css that do it;
// checked in Chromium (the PR's screenshots).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(join(__dirname, '../pages/chat/chat.css'), 'utf8');
/** The declarations of the first rule whose selector list is exactly `selector`, anchored to a line start. */
function rule(selector: string): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(^|\\n|\\})${esc}\\s*\\{([^}]*)\\}`).exec(css);
  return m ? m[2] : '';
}

describe('chat times', () => {
  const slot = rule('.sdk-tool-time, .sdk-run-time');

  it('takes no room in the row: absolutely placed in a positioned head', () => {
    expect(slot).toMatch(/position:\s*absolute/);
    expect(rule('.sdk-tool-head, .sdk-run-head')).toMatch(/position:\s*relative/);
    expect(slot).toMatch(/white-space:\s*nowrap/);
  });

  it('is quiet: muted, small, hidden until hover, except the live counter', () => {
    expect(slot).toMatch(/color:\s*var\(--text-muted\)/);
    expect(slot).toMatch(/font-size:\s*11px/);
    expect(slot).toMatch(/opacity:\s*0/);
    const shown = /([^}]*)\{\s*opacity:\s*1;\s*\}/g;
    const selectors = [...css.matchAll(shown)].map(m => m[1]).find(s => s.includes('.sdk-tool-time[data-live]')) ?? '';
    expect(selectors).toMatch(/\.sdk-tool:hover \.sdk-tool-time/);
    expect(selectors).toMatch(/\.sdk-run-head:hover \.sdk-run-time/);
  });

  it('is in the UI font, not monospace', () => {
    expect(slot).not.toMatch(/font-mono/);
    expect(rule('.sdk-reply-meta')).not.toMatch(/font-mono/);
  });
});

describe('message stamps', () => {
  it('beside a bubble, takes no room: absolutely placed in a positioned message, hidden until hover or focus', () => {
    expect(rule('.sdk-user')).toMatch(/position:\s*relative/);
    const beside = rule('.sdk-user > .sdk-stamp');
    expect(beside).toMatch(/position:\s*absolute/);
    expect(beside).toMatch(/right:\s*calc\(100% \+ 10px\)/);
    expect(beside).toMatch(/opacity:\s*0/);
    expect(beside).toMatch(/pointer-events:\s*none/);
    expect(rule('.sdk-user:hover > .sdk-stamp, .sdk-user:focus-within > .sdk-stamp')).toMatch(/opacity:\s*1/);
  });

  it('bridges the gap to its row, so the pointer can reach it and its full time', () => {
    expect(css).toMatch(/\.sdk-user > \.sdk-stamp::before,\s*\n\.sdk-transcript\[data-stamps='gutter'\] \.sdk-reply-meta \.sdk-stamp::before \{\s*\n\s*content: '';/);
    expect(css).toMatch(/\.sdk-user > \.sdk-stamp::before \{ left: 100%; width: 10px; \}/);
    expect(css).toMatch(/\.sdk-transcript\[data-stamps='gutter'\] \.sdk-reply-meta \.sdk-stamp::before \{ right: 100%; width: 16px; \}/);
  });

  it('leaves a phone’s bubble room for the stamp, stacked so a locale’s longer date still fits', () => {
    // Reserved whether or not the stamp is mounted, so a pending message does not narrow when its stamp mounts;
    // Mac threads (no stamps) keep the full 92%.
    expect(css).toContain('.sdk-transcript:not(.mt-transcript) > .sdk-user { max-width: calc(92% - 7rem); }');
    expect(css).not.toContain('.sdk-user:has(> .sdk-stamp)');
    expect(css).toContain('.sdk-user > .sdk-stamp .sdk-stamp-date { display: block; }');
  });

  it('keeps a phone’s standalone preview out from under the stamp: the stamp drops into a reserved strip below it', () => {
    // Only an attachment-only message: one that also draws a bubble is captioned, and its stamp sits beside that
    // bubble like any other message's, so it keeps the beside-bubble width rather than the preview's 92%.
    const alone = '.sdk-transcript:not(.mt-transcript) > .sdk-user:has(> .sdk-images, > .sdk-files):not(:has(> .sdk-user-bubble, > .sdk-session-message))';
    expect(css).toContain(`${alone} { max-width: 92%; padding-bottom: 28px; }`);
    expect(css).toContain(`${alone} > .sdk-stamp { right: 0; bottom: 0; text-align: right; }`);
    expect(css).not.toContain('.sdk-transcript:not(.mt-transcript) > .sdk-user:has(> .sdk-images, > .sdk-files) {');
  });

  it('sizes a captioned attachment’s preview to the narrower beside-stamp row, so it cannot overflow over the stamp', () => {
    // The beside-stamp column on a phone (calc(92% - 7rem), under 240 px at 390 px) is narrower than .sdk-image's own
    // cap, so the preview and file chips must take the row's width. min() keeps their existing caps when the row is
    // wider, so this can only shrink a thumbnail or chip, never grow it past 240 or 280 px.
    const row = '.sdk-transcript:not(.mt-transcript) > .sdk-user';
    expect(css).toContain(`${row} > .sdk-images:not(.sdk-image-stack),\n  ${row} > .sdk-files { width: 100%; max-width: 100%; min-width: 0; }`);
    expect(css).toContain(`${row} > .sdk-images:not(.sdk-image-stack) .sdk-image,\n  ${row} > .sdk-images:not(.sdk-image-stack) .sdk-image img { max-width: min(240px, 100%); }`);
    expect(css).toContain(`${row} > .sdk-files .sdk-file { max-width: min(280px, 100%); }`);
    // A stack keeps its definite 176 px (its absolute cards contribute nothing to the row, so a percentage width would
    // collapse it) and only caps its width to the row less its 26 px fan margins.
    expect(css).toContain(`${row} > .sdk-images.sdk-image-stack { width: 176px; max-width: calc(100% - 52px); height: auto; aspect-ratio: 176 / 216; }`);
    expect(css).not.toContain('width: min(176px, calc(100% - 52px))');
  });

  it('for a reply, goes out to the gutter only when the transcript says there is room, taking no pointer while hidden', () => {
    const gutter = rule(".sdk-transcript[data-stamps='gutter'] .sdk-reply-meta .sdk-stamp");
    expect(gutter).toMatch(/position:\s*absolute/);
    expect(gutter).toMatch(/left:\s*calc\(100% \+ 16px\)/);
    expect(gutter).toMatch(/pointer-events:\s*none/);
    expect(rule('.sdk-reply')).toMatch(/position:\s*relative/);
  });

  it('shows one at a time: a hovered message hides a focused one’s', () => {
    expect(css).toMatch(/\.sdk-transcript:has\(> :is\(\.sdk-user, \.sdk-reply\):hover\) > :is\(\.sdk-user, \.sdk-reply\):not\(:hover\) :is\(\.sdk-stamp, \.sdk-reply-meta\) \{\s*opacity:\s*0;/);
  });

  it('is small, in the UI font, never monospace', () => {
    expect(rule('.sdk-stamp')).toMatch(/font-size:\s*11px/);
    expect(rule('.sdk-stamp')).not.toMatch(/font-mono/);
  });
});
