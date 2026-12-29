import { useLayoutEffect, useState } from 'react';

const key = 'wayfinder-appearance';
type Choice = 'system' | 'light' | 'dark';
function preference(value: string | null): Choice {
  return value === 'light' || value === 'dark' ? value : 'system';
}
function read(): Choice {
  try {
    return preference(localStorage.getItem(key));
  } catch {
    return 'system';
  }
}

/** A local display preference. Never write chat content or the inferred device theme. */
export function Appearance() {
  const [choice, setChoice] = useState(read);
  useLayoutEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    const update = () => {
      document.documentElement.dataset.appearance =
        choice === 'system' ? (media?.matches ? 'dark' : 'light') : choice;
    };
    update();
    if (choice !== 'system') return;
    media?.addEventListener('change', update);
    return () => media?.removeEventListener('change', update);
  }, [choice]);

  return (
    <select
      aria-label="Appearance"
      className="appearance"
      value={choice}
      onChange={(event) => {
        const next = preference(event.currentTarget.value);
        setChoice(next);
        try {
          if (next === 'system') localStorage.removeItem(key);
          else localStorage.setItem(key, next);
        } catch {
          // In private windows this choice can still last for this view.
        }
      }}
    >
      <option value="system">System</option>
      <option value="light">Light</option>
      <option value="dark">Dark</option>
    </select>
  );
}
