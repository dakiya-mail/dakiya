import { useCallback, useSyncExternalStore } from 'react';
import { setPrefs } from './prefs';

export type Theme = 'dark' | 'light';

function currentTheme(): Theme {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function watchTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
}

/**
 * The theme in effect, for components that draw differently per theme. It
 * follows the settings live, including when the theme follows the device.
 */
export function useCurrentTheme(): Theme {
  return useSyncExternalStore(watchTheme, currentTheme);
}

/** The theme in effect and a quick switch to the other one. The choice is kept with the other preferences. */
export function useTheme(): { theme: Theme; toggle: () => void } {
  const theme = useCurrentTheme();
  const toggle = useCallback(() => setPrefs({ theme: currentTheme() === 'dark' ? 'light' : 'dark' }), []);
  return { theme, toggle };
}
