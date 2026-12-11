import { useEffect } from 'react';
import { useLatest } from './useLatest';
import {
  createPlaybackWakeDetector,
  type PlaybackWakeSignal,
  type PlaybackWakeSource,
} from '../services/playbackWakeRecovery';

const HEARTBEAT_INTERVAL_MS = 1_000;

export function usePlaybackWakeRecovery(
  onWake: (signal: PlaybackWakeSignal) => void,
  enabled = true,
): void {
  const onWakeRef = useLatest(onWake);

  useEffect(() => {
    if (!enabled) return;
    const detector = createPlaybackWakeDetector();
    const observe = (source: PlaybackWakeSource, force = false) => {
      const signal = detector.observe(source, force);
      if (signal) onWakeRef.current(signal);
    };
    // Observe both directions. The hidden transition is often the last event
    // before a browser throttles a background tab, so player adapters get one
    // immediate chance to reaffirm an in-flight play request before suspension.
    const onVisibilityChange = () => observe('visibility', true);
    const onPageShow = () => observe('pageshow', true);
    const onFocus = () => observe('focus', true);
    const onOnline = () => observe('online', true);
    const onResume = () => observe('resume', true);
    const heartbeat = window.setInterval(() => observe('heartbeat'), HEARTBEAT_INTERVAL_MS);

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    document.addEventListener('resume', onResume);
    return () => {
      window.clearInterval(heartbeat);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('resume', onResume);
    };
  }, [enabled, onWakeRef]);
}
