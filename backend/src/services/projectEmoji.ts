import { WebClient } from '@slack/web-api';
import { ICON_MAX_BYTES, iconSrc, checkIcon } from './projectIcons';

export interface CustomEmoji { name: string; aliases: string[] }
type Client = Pick<WebClient, 'emoji'>;
const TTL = 60 * 60 * 1000;

export function createEmojiCatalog(client: () => Client | null | Promise<Client | null>) {
  let expires = 0;
  let entries = new Map<string, string>();
  let flight: Promise<CustomEmoji[]> | null = null;
  let list: CustomEmoji[] = [];
  let warned = false;
  const images = new Map<string, Promise<Uint8Array>>();
  async function load(): Promise<CustomEmoji[]> {
    if (Date.now() < expires) return list;
    if (flight) return flight;
    flight = (async () => {
      try {
        const slack = await client();
        if (!slack) throw new Error('unavailable');
        const result = await slack.emoji.list();
        if (!result.ok) throw new Error('unavailable');
        const raw = result.emoji ?? {};
        const resolve = (name: string, seen = new Set<string>()): string | null => {
          if (seen.has(name)) return null;
          seen.add(name);
          const value = raw[name];
          if (!value) return null;
          if (value.startsWith('alias:')) return resolve(value.slice(6), seen);
          try {
            const url = new URL(value);
            return url.protocol === 'https:' && url.hostname.endsWith('.slack-edge.com') && !url.username && !url.password ? url.href : null;
          } catch { return null; }
        };
        entries = new Map();
        const groups = new Map<string, CustomEmoji>();
        for (const name of Object.keys(raw)) {
          const url = resolve(name);
          if (!url) continue;
          entries.set(name, url);
          const existing = groups.get(url);
          if (existing) existing.aliases.push(name);
          else groups.set(url, { name, aliases: [] });
        }
        list = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        entries.clear();
        list = [];
        if (!warned) { console.warn('[PROJECT-EMOJI] Slack emoji unavailable; using standard emoji only'); warned = true; }
      }
      images.clear();
      expires = Date.now() + TTL;
      return list;
    })().finally(() => { flight = null; });
    return flight;
  }
  async function bytes(name: string): Promise<Uint8Array> {
    await load();
    const url = entries.get(name);
    if (!url) throw new Error('No such workspace emoji');
    if (!images.has(url)) {
      if (images.size >= 128) images.delete(images.keys().next().value!);
      const pending = (async () => {
        const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
        if (!response.ok || !response.body) throw new Error('Could not read workspace emoji');
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > ICON_MAX_BYTES) throw new Error('Workspace emoji is over 32 KB; choose a smaller emoji');
            chunks.push(value);
          }
        } finally { await reader.cancel(); }
        const data = Buffer.concat(chunks);
        const checked = checkIcon(data);
        if (!checked.ok || checked.mimeType === 'image/svg+xml' || checked.mimeType === 'image/x-icon') throw new Error('Workspace emoji is not a supported image');
        return data;
      })();
      images.set(url, pending);
      pending.catch(() => images.delete(url));
    }
    return images.get(url)!;
  }
  return { list: load, bytes, async image(name: string) {
    const data = await bytes(name);
    const checked = checkIcon(data);
    if (!checked.ok) throw new Error(checked.error);
    return iconSrc(checked);
  } };
}

let fallback: WebClient | undefined;
export const projectEmoji = createEmojiCatalog(async () => {
  if (!process.env.SLACK_BOT_TOKEN) return null;
  const { getSlackApp } = await import('../slack/app');
  return getSlackApp()?.client ?? (fallback ??= new WebClient(process.env.SLACK_BOT_TOKEN));
});
