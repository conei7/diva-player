import { useEffect } from 'react';
import { useAutoPlaySessionStore } from '../stores/autoPlaySessionStore';
import { useHistoryStore } from '../stores/historyStore';
import { useImplicitFeedbackStore } from '../stores/implicitFeedbackStore';
import { usePlayerStore } from '../stores/playerStore';
import { reorderMixAfterRejection, type MixRejection } from '../utils/mixScoring';

/**
 * Reorders the songs the mix has queued after the current one. Songs the listener added stay in
 * their places, and a queue that follows the sound map keeps its nearest-first order.
 */
export function applyRejectionToQueue(rejection: MixRejection): void {
  const { queue, queueIndex, queueSources, queueContinuation, queueRestoring, rootSeed, replaceQueueList } = usePlayerStore.getState();
  if (queueRestoring || queueContinuation) return;
  const slots = queue.flatMap((_, index) => index > queueIndex && queueSources[index] === 'auto' ? [index] : []);
  if (slots.length < 2) return;
  const upcoming = slots.map(index => queue[index]);
  const reordered = reorderMixAfterRejection({
    upcoming,
    rejection,
    rootSeed,
    heardSongs: [...queue, ...useHistoryStore.getState().entries.map(entry => entry.song)],
    implicitFeedback: useImplicitFeedbackStore.getState().feedback,
  });
  if (reordered === upcoming) return;
  const next = [...queue];
  slots.forEach((slot, index) => { next[slot] = reordered[index]; });
  replaceQueueList(next);
}

/** Each song skipped or removed during a mix moves similar waiting songs back at once. */
export function useMixReorder(): void {
  useEffect(() => useAutoPlaySessionStore.subscribe((state, previous) => {
    const rejected = state.session?.rejectedSongs;
    if (!rejected || rejected === previous.session?.rejectedSongs || state.session?.id !== previous.session?.id) return;
    const latest = rejected.at(-1);
    if (latest) applyRejectionToQueue(latest);
  }), []);
}
