import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, ReactNode } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { DEFAULT_THEME, ThemeSettings, normalizeTheme } from './schema';
import { applyTheme, PREFERS_LIGHT_QUERY, systemPrefersLight } from './apply';
import { createSaveQueue } from './saveQueue';

interface ThemeContextValue {
  /** The theme in effect on screen: the preview while one is set, else the saved theme. */
  theme: ThemeSettings;
  /** The theme the server holds for this user. */
  saved: ThemeSettings;
  /** Show a theme without saving it (null ends the preview). Settings uses this while a colour is being picked. */
  preview: (theme: ThemeSettings | null) => void;
  /** Persist a theme; it becomes `saved` and any preview ends. Rejects with the API error. */
  save: (theme: ThemeSettings) => Promise<void>;
  saving: boolean;
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: DEFAULT_THEME,
  saved: DEFAULT_THEME,
  preview: () => {},
  save: async () => {},
  saving: false,
});

/**
 * Applies the signed-in user's theme as CSS custom properties on <html>, so
 * every route (workspace, dashboard, settings; login with the defaults) sees
 * the same variables. Mounted inside AuthProvider; the theme itself travels
 * on the user object, so a save updates it through AuthContext.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const { user, loading, updatePreferences } = useAuth();
  const storedTheme = user?.theme;
  const saved = useMemo(() => normalizeTheme(storedTheme), [storedTheme]);
  const [previewed, setPreviewed] = useState<ThemeSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const theme = previewed ?? saved;

  // Nothing is applied until /auth/me answers: index.html's pre-paint script
  // has already set the cached palette, and applying the defaults first would
  // flash dark. Signed out (login), the defaults apply but the cache is left
  // for the next sign-in.
  const signedIn = user != null;
  // Match my computer: re-apply when the device switches between light and dark.
  const systemLight = useSystemPrefersLight(theme.palette === 'system');
  useEffect(() => {
    if (loading) return;
    if (signedIn) applyTheme(theme, document.documentElement);
    else applyTheme(theme, document.documentElement, document, null);
  }, [theme, loading, signedIn, systemLight]);

  const preview = useCallback((next: ThemeSettings | null) => setPreviewed(next), []);

  // Saves go through one queue (theme/saveQueue.ts) so overlapping requests
  // settle in order and the preview is only dropped once the last one has.
  const updateRef = useRef(updatePreferences);
  updateRef.current = updatePreferences;
  const [queue] = useState(() => createSaveQueue<ThemeSettings>(
    next => updateRef.current({ theme: next }),
    () => { setPreviewed(null); setSaving(false); },
  ));
  const save = useCallback((next: ThemeSettings) => {
    setSaving(true);
    return queue.push(next);
  }, [queue]);

  // systemLight is a dependency so a device switch under Match my computer re-renders consumers
  // that resolve the palette themselves (the workspace's starfield, showStarfield).
  const value = useMemo(() => ({ theme, saved, preview, save, saving }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [theme, saved, preview, save, saving, systemLight]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export const useTheme = () => useContext(ThemeContext);

/** The device's light setting while `watch` is on (Match my computer), updated as it changes; null otherwise. */
function useSystemPrefersLight(watch: boolean): boolean | null {
  const [light, setLight] = useState<boolean | null>(() => (watch ? systemPrefersLight() : null));
  useEffect(() => {
    if (!watch || typeof window === 'undefined' || typeof window.matchMedia !== 'function') { setLight(null); return; }
    const mq = window.matchMedia(PREFERS_LIGHT_QUERY);
    const on = () => setLight(mq.matches);
    on();
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, [watch]);
  return light;
}
