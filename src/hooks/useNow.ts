import { useSyncExternalStore } from 'react';

const MINUTE_MS = 60_000;

let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

function tick() {
  now = Date.now();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // A reader that mounts after the clock went stale (a throttled background tab, a test that
  // moved the system time) gets the real time at once: React re-reads the snapshot after subscribing.
  const fresh = Date.now();
  if (Math.abs(fresh - now) >= MINUTE_MS) now = fresh;
  timer ??= setInterval(tick, MINUTE_MS);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

const getSnapshot = () => now;

/**
 * The current time for render code, such as 「3分前」, shared by every component and advanced once
 * a minute. Render must not call Date.now() itself: rendering the same props twice could differ.
 */
export function useNow(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
