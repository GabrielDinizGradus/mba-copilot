'use client';

import { Moon, Sun } from 'lucide-react';
import { useSyncExternalStore } from 'react';

/** Where this browser remembers a light/dark choice; with none, the computer's setting wins. */
export const THEME_KEY = 'mba-copilot:theme';

/**
 * Runs in <head> before the page paints, so a dark page never flashes white. Kept as a
 * string because it must run before React loads.
 */
export const THEME_SCRIPT = `try{var t=localStorage.getItem('${THEME_KEY}');if(t==='dark'||(t!=='light'&&matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}`;

/** Re-render when the class on <html> changes. */
function subscribe(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return () => observer.disconnect();
}

/** The moon/sun button in the chat header: switches dark mode on or off for this browser. */
export default function ThemeToggle() {
  // Read from <html>, where the head script already set it; light while rendering on the server.
  const dark = useSyncExternalStore(
    subscribe,
    () => document.documentElement.classList.contains('dark'),
    () => false,
  );

  const toggle = () => {
    const next = !dark;
    document.documentElement.classList.toggle('dark', next);
    try {
      localStorage.setItem(THEME_KEY, next ? 'dark' : 'light');
    } catch {
      // Still switched for this visit.
    }
  };

  return (
    <button
      onClick={toggle}
      className="p-2 hover:bg-slate-100 rounded-lg transition-colors"
      title={dark ? 'Light mode' : 'Dark mode'}
      aria-label={dark ? 'Switch to light mode' : 'Switch to dark mode'}
    >
      {dark ? <Sun className="w-5 h-5 text-slate-600" /> : <Moon className="w-5 h-5 text-slate-600" />}
    </button>
  );
}
