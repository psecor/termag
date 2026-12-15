import { useSyncExternalStore } from 'react';
import { MOBILE_MEDIA_QUERY } from '../mobile/redirect';

/** A phone (coarse pointer at a phone width), not a narrow desktop window: where termag desktop can't exist. */
export function useIsPhoneDevice(): boolean {
  return useSyncExternalStore(
    cb => {
      const mq = typeof window.matchMedia === 'function' ? window.matchMedia(MOBILE_MEDIA_QUERY) : null;
      mq?.addEventListener('change', cb);
      return () => mq?.removeEventListener('change', cb);
    },
    () => typeof window.matchMedia === 'function' && window.matchMedia(MOBILE_MEDIA_QUERY).matches,
  );
}
