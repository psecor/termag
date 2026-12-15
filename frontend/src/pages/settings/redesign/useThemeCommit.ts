import { useCallback, useRef, useState } from 'react';
import { useTheme } from '../../../theme/ThemeProvider';
import type { ThemeSettings } from '../../../theme/schema';
import { apiError } from '../AppearanceSection';

/**
 * Saving the theme from the redesigned Appearance and Lab sections: the save,
 * its error, and a hook for a pending debounced save to cancel, so a save
 * supersedes a colour drag still waiting (as in today's AppearanceSection).
 */
export function useThemeCommit() {
  const { theme, saved, preview, save, saving } = useTheme();
  const [error, setError] = useState('');
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelPending = useCallback(() => {
    if (pending.current) clearTimeout(pending.current);
    pending.current = null;
  }, []);
  const commit = useCallback(async (next: ThemeSettings) => {
    cancelPending();
    setError('');
    try {
      await save(next);
    } catch (err) {
      setError(apiError(err, 'Failed to save appearance'));
    }
  }, [save, cancelPending]);
  return { theme, saved, preview, saving, error, setError, commit, pending, cancelPending };
}
