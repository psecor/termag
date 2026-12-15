// Characters a terminal draws differently from what a model or a program reads, or not at all: bidi
// overrides, zero-width and word joiners, tag characters, other format, private-use and separator
// characters, and C0/C1 controls (\r and ESC included; \n and \t are left alone). Shared by
// pr-watch.mjs, which spells them out, and ask-guard.mjs, which refuses a termag ask holding one, so
// the confirm and the box always see the same string.
export const HIDDEN = /[\p{Cf}\p{Co}\p{Zl}\p{Zp}\u{E0000}-\u{E007F}]|[\0-\x08\x0B-\x1F\x7F-\x9F]/gu;

export const visible = v => String(v ?? '').replace(HIDDEN, ch => `[U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`);
