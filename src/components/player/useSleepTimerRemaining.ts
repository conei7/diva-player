import { useEffect, useState } from 'react';
import { getSleepTimerRemainingMs, useSleepTimerStore } from '../../stores/sleepTimerStore';

/** Milliseconds left on the sleep timer (0 when none), ticking once a second while a timer runs. */
export function useSleepTimerRemaining(): number {
  const until = useSleepTimerStore(state => state.until);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until === null) return undefined;
    const tick = () => setNow(Date.now());
    // The first tick comes at once: `now` may be from long before this timer was set.
    const first = window.setTimeout(tick, 0);
    const id = window.setInterval(tick, 1000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(id);
    };
  }, [until]);
  return getSleepTimerRemainingMs(until, now);
}
