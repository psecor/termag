import { iconChoiceOf, iconSrc } from './projectIcons';

export interface SessionIconRow {
  iconChoice?: string | null;
  iconEmoji?: string | null;
  iconId?: string | null;
  icon?: { mimeType: string; data: Uint8Array } | null;
}

export function sessionIconOf(row: SessionIconRow) {
  const choice = iconChoiceOf({ iconChoice: row.iconChoice ?? null, iconEmoji: row.iconEmoji, iconId: row.icon ? row.iconId ?? null : null });
  if (choice.choice === 'letter') return { choice: 'auto' as const, imageId: null, src: null };
  return { ...choice, src: choice.choice === 'image' && row.icon ? iconSrc(row.icon) : null };
}
