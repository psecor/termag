export interface EmojiEntry { char: string; short_names: string[]; name: string; category: string; sort_order: number }
export const EMOJI_CATEGORIES = ['Smileys & Emotion', 'People & Body', 'Animals & Nature', 'Food & Drink', 'Travel & Places', 'Activities', 'Objects', 'Symbols', 'Flags'];
let pending: Promise<EmojiEntry[]> | undefined;
// Keep in sync with planIconChoice in backend/src/services/projectIcons.ts.
export function isIconEmoji(emoji: string): boolean {
  return !!emoji && emoji.length <= 64
    && (typeof Intl.Segmenter !== 'function' || [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(emoji)].length === 1)
    && (/\p{Extended_Pictographic}/u.test(emoji) || /^\p{Regional_Indicator}{2}$/u.test(emoji) || /^[0-9#*]\uFE0F?\u20E3$/u.test(emoji));
}
export function loadEmoji(): Promise<EmojiEntry[]> {
  return pending ??= import('emoji-datasource/emoji.json').then(({ default: data }) => data.map(e => ({
    char: String.fromCodePoint(...e.unified.split('-').map(x => parseInt(x, 16))),
    short_names: e.short_names, name: e.name ?? e.short_name, category: e.category, sort_order: e.sort_order,
  })).filter(e => isIconEmoji(e.char)).sort((a, b) => a.sort_order - b.sort_order)).catch(err => { pending = undefined; throw err; });
}
export function matchesEmoji(e: EmojiEntry, query: string): boolean {
  const q = query.toLowerCase().replace(/:/g, '').trim();
  return !q || `${e.name} ${e.short_names.join(' ')}`.toLowerCase().includes(q);
}
