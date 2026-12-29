import { useState } from 'react';
import { usePlayerStore } from '../stores/playerStore';

/**
 * The first image of `candidates` that has not failed: none in hidden mode or when every one failed.
 * Other candidates start over from the first. Put `onError` on the <img>, keyed by its URL.
 */
export function useFallbackImage(candidates: readonly string[]): { imageUrl: string | undefined; onError: () => void } {
  const hiddenMode = usePlayerStore(state => state.hiddenMode);
  const signature = candidates.join('\u0000');
  const [failure, setFailure] = useState({ signature, index: 0 });
  const failedCount = (state: typeof failure) => (state.signature === signature ? state.index : 0);
  return {
    imageUrl: hiddenMode ? undefined : candidates[failedCount(failure)],
    onError: () => setFailure(previous => ({ signature, index: failedCount(previous) + 1 })),
  };
}
