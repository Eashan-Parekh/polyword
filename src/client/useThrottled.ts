import { useEffect, useRef, useState } from 'react';

/** How often the dashboard redraws. The solver itself is never slowed by this. */
export type DisplayRate = 'live' | 'fast' | 'slow' | 'paused';

export const DISPLAY_INTERVAL: Record<DisplayRate, number | null> = { live: 50, fast: 250, slow: 1000, paused: null };

/**
 * Reads a value from an external source, re-reading at most once per
 * `intervalMs` after the source reports a change. With `intervalMs` null the
 * value is frozen (the display is paused; the data keeps arriving underneath).
 */
export function useThrottled<T>(subscribe: (listener: () => void) => () => void, read: () => T, intervalMs: number | null): T {
  const [value, setValue] = useState(read);
  const reader = useRef(read);
  reader.current = read;
  useEffect(() => {
    if (intervalMs === null) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      setValue(() => reader.current());
    };
    flush();
    const off = subscribe(() => {
      timer ??= setTimeout(flush, intervalMs);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [subscribe, intervalMs]);
  return value;
}

/** A clock for durations and rates that change without events (elapsed time). */
export function useTick(intervalMs: number | null): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (intervalMs === null) return;
    const timer = setInterval(() => setNow(Date.now()), Math.max(intervalMs, 250));
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
