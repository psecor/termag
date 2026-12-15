import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Button } from '@launchpad-ui/components';
import { instancesApi } from '../services/api';
import { boxFeed } from '../services/boxFeed';
import { listNeedsReload, startBoxError, startBoxOffer, startOwnBox } from '../chat/startBox';
import { LP_THEME } from '../launchpad/theme';
import type { InstanceStatus } from '../types';

export interface StartBoxNoticeProps {
  /** The view's box. */
  instanceId: string | null | undefined;
  /** Its status as the view knows it, for a box not in the caller's own list (someone else's). */
  status?: InstanceStatus | string | null;
  boxName?: string | null;
  /** Whose box it is, for "Only <owner> can start this box.". */
  ownerName?: string | null;
  collaborator?: boolean;
  className?: string;
  /** What to draw when there is nothing to offer (the box is up, going down, or gone): the view's own words. */
  fallback?: React.ReactNode;
  /** The view starts the box its own way (the SDK chat's start, which then waits for its history); else the box menu's start. */
  onStart?: () => void;
}

/**
 * A view's way to start its own parked box (chat/startBox.ts): "<box> is stopped." with Start box, then
 * "Waking <box>…" until it is up; someone else's box says only its owner can start it. Draws nothing for a box
 * that is up (or its `fallback`). The caller gates it on box-wake-on-action-enabled and keeps boxFeed running.
 */
export function StartBoxNotice({ instanceId, status, boxName, ownerName, collaborator, className, fallback = null, onStart }: StartBoxNoticeProps) {
  const boxes = useSyncExternalStore(boxFeed.subscribe, boxFeed.getSnapshot);
  const loaded = useSyncExternalStore(boxFeed.subscribe, boxFeed.hasLoaded);
  const own = instanceId ? boxes.find(b => b.id === instanceId) ?? (loaded ? null : undefined) : undefined;
  const offer = startBoxOffer({ own, status, boxName, ownerName, collaborator });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A new box, or the box moved on: an old refusal no longer applies.
  useEffect(() => { setError(null); }, [instanceId, own?.status]);
  // The view saw it down (or going down) and the list still says up: read the list again, so the rest of the app
  // catches up too, and a stop still landing is followed until it does.
  const behind = own != null && listNeedsReload(own, status);
  useEffect(() => { if (behind) void boxFeed.reload().catch(() => {}); }, [behind]);

  if (offer.kind === 'none') return <>{fallback}</>;
  const start = async (boxId: string) => {
    if (onStart) { onStart(); return; }
    setBusy(true); setError(null);
    try {
      await startOwnBox(boxId, {
        start: id => instancesApi.start(id),
        upsert: boxFeed.upsert,
        reload: boxFeed.reload,
        current: id => boxFeed.getSnapshot().find(b => b.id === id),
      });
    } catch (err) {
      setError(startBoxError(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    // LP_THEME: LaunchPad's colours from termag's theme wherever this is drawn (Lab, the phone, the unrefreshed chat).
    <div className={`start-box-notice ${LP_THEME}${className ? ` ${className}` : ''}`} role="status" aria-live="polite" data-offer={offer.kind}>
      {offer.kind === 'start' ? (
        <>
          <span className="start-box-text">{offer.asleep}</span>
          <Button size="small" variant="primary" isDisabled={busy} onPress={() => { void start(offer.boxId); }}>
            {busy ? 'Starting…' : 'Start box'}
          </Button>
          {error && <span className="start-box-error" role="alert">{error}</span>}
        </>
      ) : (
        <span className="start-box-text">{offer.text}</span>
      )}
    </div>
  );
}
