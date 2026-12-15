import type { IUnicodeVersionProvider, Terminal } from '@xterm/xterm';
import { Unicode11Addon } from '@xterm/addon-unicode11';

// tmux owns the screen grid and draws each line by its own widths, so xterm 6
// counts cells as tmux 3.4 does: Unicode 11's widths, with tmux's rules for
// what joins the cell before it (screen_write_combine in screen-write.c,
// utf8_width in utf8.c, and utf8-combined.c). With Unicode 11 alone, 👍🏽 took
// four cells where tmux counts two, and the rest of its line drew two cells right.

const ZWJ = 0x200d;
const VS16 = 0xfe0f;
// tmux's UTF8_SIZE: a code point with a width that would take a cell past it
// starts a new cell. A zero-width one past it takes no cell in tmux, as joined.
const CELL_BYTES = 21;

// The regional indicators and the skin-tone modifiers.
const isModifier = (cp: number) => (cp >= 0x1f1e6 && cp <= 0x1f1ff) || (cp >= 0x1f3fb && cp <= 0x1f3ff);

// tmux's utf8_force_wide entries that Unicode 11 counts as one cell, less the modifiers.
const FORCE_WIDE = new Set([
  0x261d, 0x26f9, 0x270c, 0x270d, 0x1f3cb, 0x1f3cc, 0x1f574, 0x1f575, 0x1f590, 0x1f90c, 0x1f977,
  0x1fac3, 0x1fac4, 0x1fac5, 0x1faf0, 0x1faf1, 0x1faf2, 0x1faf3, 0x1faf4, 0x1faf5, 0x1faf6, 0x1faf7, 0x1faf8,
]);

const utf8Bytes = (cp: number) => (cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4);

// xterm reads charProperties as (state << 3) | (width << 1) | joins
// (UnicodeService.createPropertyValue) and hands it back as `preceding` for the
// next code point. The state here is the cell's byte count and whether it ends in a ZWJ.
const pack = (bytes: number, endsZwj: boolean, width: number, joins: boolean) =>
  (((bytes << 1) | (endsZwj ? 1 : 0)) << 3) | (width << 1) | (joins ? 1 : 0);

const ASCII = pack(1, false, 1, false);

// The addon exports only its addon, which registers the provider on activate.
function unicode11(): IUnicodeVersionProvider {
  let provider: IUnicodeVersionProvider | undefined;
  new Unicode11Addon().activate({ unicode: { register: (p: IUnicodeVersionProvider) => { provider = p; } } } as unknown as Terminal);
  return provider!;
}

export function tmuxWidths(): IUnicodeVersionProvider {
  const v11 = unicode11();
  const wcwidth = (cp: number) => (isModifier(cp) || FORCE_WIDE.has(cp) ? 2 : v11.wcwidth(cp));
  return {
    version: 'tmux',
    wcwidth,
    charProperties(cp: number, preceding: number): number {
      if (cp >= 0x20 && cp < 0x7f) return ASCII;
      const width = wcwidth(cp);
      const bytes = utf8Bytes(cp);
      const lastWidth = (preceding >> 1) & 3;
      const lastBytes = preceding >> 4;
      const lastEndsZwj = ((preceding >> 3) & 1) === 1;
      const joins = bytes > 1 && lastWidth > 0
        && (width === 0 || (lastBytes + bytes <= CELL_BYTES && (isModifier(cp) ? lastBytes > 1 : lastEndsZwj)));
      if (!joins) return pack(bytes, cp === ZWJ, width, false);
      const widens = lastWidth === 1 && (cp === VS16 || isModifier(cp));
      return pack(Math.min(lastBytes + bytes, CELL_BYTES + 1), cp === ZWJ, widens ? 2 : lastWidth, true);
    },
  };
}
