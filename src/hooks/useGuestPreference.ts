import { useCallback, useEffect, useState } from "react";

type Preference = "wb-link-guests" | "wb-day-mode";

function readPreference(name: Preference, key: string | null) {
  const fallback = name === "wb-link-guests";
  if (key) {
    try {
      const saved = localStorage.getItem(key);
      if (saved === "1" || saved === "0") return { key, value: saved === "1", legacy: false };
      const previous = localStorage.getItem(name);
      if (previous === "1" || previous === "0")
        return { key, value: previous === "1", legacy: true };
    } catch {
      // The active view still works when persistent storage is unavailable.
    }
  }
  return { key, value: fallback, legacy: false };
}

// Preview choices are temporary. A workspace change must never render or save
// the previous workspace's setting while the next one is loading.
export function useGuestPreference(
  name: Preference,
  userId: string | null,
  eventId: string | null,
) {
  const key = userId && eventId ? `${name}:${userId}:${eventId}` : null;
  const [choice, setChoice] = useState(() => readPreference(name, key));
  if (choice.key !== key) setChoice(readPreference(name, key));

  useEffect(() => {
    // The old browser-wide preference has no owner. Move it once, on the
    // first regular workspace, and only remove it after the write succeeded.
    if (!key || !choice.legacy || key !== choice.key) return;
    const previous = choice.value ? "1" : "0";
    try {
      if (localStorage.getItem(name) === previous && localStorage.getItem(key) === null) {
        localStorage.setItem(key, previous);
        localStorage.removeItem(name);
      }
    } catch {
      // Keep the in-memory choice and the old preference for the next visit.
    }
  }, [choice, key, name]);

  const change = useCallback(
    (value: boolean) => {
      setChoice({ key, value, legacy: false });
      if (key) {
        try {
          localStorage.setItem(key, value ? "1" : "0");
        } catch {
          // Remain usable for the current view.
        }
      }
    },
    [key],
  );
  return [choice.value, change] as const;
}
