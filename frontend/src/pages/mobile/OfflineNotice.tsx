import React, { useEffect } from 'react';
import { StartBoxNotice } from '../../components/StartBoxNotice';
import { boxFeed } from '../../services/boxFeed';
import { canStartBox } from '../../utils/boxPower';
import type { Instance } from '../../types';

/**
 * A box on its way up (the open starts a parked one, useStartParkedBoxOnOpen): an offline pane says it's waking, by name.
 * Not a parked box: one that parked while the conversation stayed open isn't being started.
 */
export const COMING_BACK: ReadonlySet<string> = new Set(['starting', 'awaiting-agent']);

type PaneBox = Pick<Instance, 'id' | 'name' | 'kind' | 'status' | 'ec2InstanceId'>;

/** The line above the last capture while the box's agent is offline: waking by name, or just offline. */
export function OfflineNotice({ box }: { box: PaneBox | null }) {
  const waking = box != null && COMING_BACK.has(box.status) ? box.name : null;
  return <div className="m-notice m-notice-warn">{waking ? `Waking ${waking}… Showing the last capture.` : "The box's agent is offline. Showing the last capture."}</div>;
}

/** How often an offline conversation reads the box list again while the list still says the box is up. */
export const BEHIND_RELOAD_MS = 30_000;

/**
 * Start box for a phone conversation whose box's agent is offline (box-wake-on-action-enabled), drawn just
 * above the composer, where the reader is (the transcript keeps them at its bottom). Opening the conversation
 * already starts a parked box (useStartParkedBoxOnOpen), so this is for one that parked while the conversation stayed
 * open. The box list polls only while a box settles, so it can still say `ready` for a box the idle stop parked (or
 * one that parked while the phone's socket was down): while offline it's read again now and every BEHIND_RELOAD_MS
 * until it says otherwise (an EC2 box only). Draws nothing unless the list says the caller's box is stopped or hibernated.
 */
export function OfflineStartBox({ box }: { box: PaneBox | null }) {
  // Only a box termag can start (EC2): a self-managed host's list entry would never offer one (Devin on #2381).
  const behind = box?.status === 'ready' && box.kind === 'ec2' && !!box.ec2InstanceId;
  useEffect(() => {
    if (!behind) return;
    void boxFeed.reload().catch(() => {});
    const t = setInterval(() => { void boxFeed.reload().catch(() => {}); }, BEHIND_RELOAD_MS);
    return () => clearInterval(t);
  }, [behind]);
  if (!box || !canStartBox(box)) return null;
  return <StartBoxNotice instanceId={box.id} className="m-start-box" />;
}
