/**
 * Mac-only desktop threads in the simple UI: the
 * threads a person's Macs copy to termag, listed "On <Mac name>" in the
 * sidebar, read here, and replied to with a message that waits until the Mac
 * pulls it. termag never reaches the Mac.
 */
import { useEffect, useState } from 'react';
import { isAxiosError } from 'axios';
import { desktopThreadsApi, type MacThread, type MacThreadReply } from '../services/api';

/** How often the sidebar reads the list again while the page is shown. */
export const MAC_LIST_POLL_MS = 20_000;

export interface MacGroup { id: string; name: string; awake: boolean; threads: MacThread[] }

/** The threads by Mac, in the order the list has them (newest first): one group per Mac, two of one name kept apart. */
export function groupByMac(threads: readonly MacThread[]): MacGroup[] {
  const groups = new Map<string, MacGroup>();
  for (const t of threads) {
    const g = groups.get(t.device.id) ?? { id: t.device.id, name: t.device.name, awake: t.device.awake, threads: [] };
    g.threads.push(t);
    groups.set(t.device.id, g);
  }
  return [...groups.values()];
}

/** What a reply the Mac hasn't started says about itself. */
export function replyLine(reply: Pick<MacThreadReply, 'state' | 'error'>, mac: { name: string; awake: boolean }): string {
  if (reply.state === 'failed') return `${mac.name} couldn't start it${reply.error ? `: ${reply.error}` : ''}`;
  if (reply.state === 'taken') return `${mac.name} has it and is starting it`;
  return mac.awake ? `Sending to ${mac.name}…` : `Waiting for ${mac.name}: it's asleep or offline`;
}

/** The person's Mac-only threads, read again every MAC_LIST_POLL_MS while shown; null while off (404) or not read yet. */
export function useMacThreads(): MacThread[] | null {
  const [threads, setThreads] = useState<MacThread[] | null>(null);
  useEffect(() => {
    let live = true;
    let off = false;
    const read = () => {
      if (off || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
      desktopThreadsApi.list().then(
        list => { if (live) setThreads(list); },
        (err: unknown) => {
          // Off for this person: nothing to show, and nothing to ask again.
          if (isAxiosError(err) && err.response?.status === 404) { off = true; if (live) setThreads(null); }
        },
      );
    };
    read();
    const timer = setInterval(read, MAC_LIST_POLL_MS);
    const onShow = () => { if (document.visibilityState === 'visible') read(); };
    document.addEventListener('visibilitychange', onShow);
    return () => { live = false; clearInterval(timer); document.removeEventListener('visibilitychange', onShow); };
  }, []);
  return threads;
}
