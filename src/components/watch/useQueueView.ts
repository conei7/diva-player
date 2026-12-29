import { useMemo } from 'react';
import { usePlayerStore } from '../../stores/playerStore';
import { buildQueueView } from './queueView';
import { getQueuePosition } from '../player/playerUi';
import { ownLoopLength } from '../../utils/queueUtils';

/** The current queue and what the panel / drawer show for it. */
export function useQueueView() {
  const queue = usePlayerStore(state => state.queue);
  const queueIndex = usePlayerStore(state => state.queueIndex);
  const queueSources = usePlayerStore(state => state.queueSources);
  const queueTitle = usePlayerStore(state => state.queueTitle);
  const loopMode = usePlayerStore(state => state.loopMode);
  const restoring = usePlayerStore(state => state.restoringQueueWindow);
  const view = useMemo(
    () => {
      if (!restoring) return buildQueueView(queue, queueIndex, queueSources, queueTitle, loopMode);
      const partial = buildQueueView(restoring.songs, queueIndex - restoring.offset,
        queueSources.slice(restoring.offset), queueTitle);
      const entries = partial.entries.map(entry => ({ ...entry, index: entry.index + restoring.offset }));
      const position = getQueuePosition(queueSources, queueIndex);
      const roundEnds = queueIndex + 1 === ownLoopLength(loopMode, queueSources);
      return { ...partial, entries,
        // The first song may not be loaded yet.
        nextSong: !roundEnds ? partial.nextSong : restoring.offset === 0 ? restoring.songs[0] : null,
        segments: partial.segments.map(segment => ({ ...segment,
          entries: segment.entries.map(entry => ({ ...entry, index: entry.index + restoring.offset })),
        })),
        position: position ? { current: position.position, total: position.total } : null,
        duplicateCount: 0,
      };
    },
    [queue, queueIndex, queueSources, queueTitle, loopMode, restoring],
  );
  return { queue: restoring?.songs ?? queue, queueIndex, queueTitle, view };
}
