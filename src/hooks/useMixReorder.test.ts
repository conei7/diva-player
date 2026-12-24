import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    get length() { return values.size; },
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    key: (index: number) => [...values.keys()][index] ?? null,
    clear: () => values.clear(),
  });
});

import { useAutoPlaySessionStore } from '../stores/autoPlaySessionStore';
import { useHistoryStore } from '../stores/historyStore';
import { useImplicitFeedbackStore } from '../stores/implicitFeedbackStore';
import { usePlayerStore, type PlaybackSource } from '../stores/playerStore';
import type { Song } from '../types/vocadb';
import { applyRejectionToQueue } from './useMixReorder';

function song(id: number, producerId: number): Song {
  return {
    id, name: `song-${id}`, artistString: `p-${producerId}`, pvs: [], tags: [],
    artists: [{ categories: 'Producer', artist: { id: producerId, name: `p-${producerId}` } }],
  } as unknown as Song;
}

const ids = () => usePlayerStore.getState().queue.map(item => item.id);

function startMix(sources: PlaybackSource[], queueContinuation: { kind: 'soundMap'; originSongId: number } | null = null) {
  // 1 was skipped, 2 is playing; 3 and 5 are by the producer of the skipped song.
  const queue = [song(1, 10), song(2, 20), song(3, 10), song(4, 30), song(5, 10), song(6, 40)];
  usePlayerStore.setState({
    queue, queueIndex: 1, queueSources: sources, currentSong: queue[1],
    currentPlaybackSource: 'auto', queueContinuation, queueRestoring: false, rootSeed: song(900, 90),
  });
  useImplicitFeedbackStore.getState().recordPlayback(1, 12, 200, 'auto');
}

describe('reordering the mix after a skip', () => {
  beforeEach(() => {
    localStorage.clear();
    useAutoPlaySessionStore.getState().clearSession();
    useImplicitFeedbackStore.getState().clearFeedback();
    useHistoryStore.setState({ entries: [] });
  });

  it('moves waiting songs by the same producer back and keeps the rest in order', () => {
    startMix(['manual', 'auto', 'auto', 'auto', 'auto', 'auto']);
    applyRejectionToQueue({ songId: 1, producerIds: [10] });
    expect(ids()).toEqual([1, 2, 4, 6, 3, 5]);
    expect(usePlayerStore.getState()).toMatchObject({ queueIndex: 1, currentPlaybackSource: 'auto' });
    expect(usePlayerStore.getState().currentSong?.id).toBe(2);
  });

  it('leaves songs the listener added where they are', () => {
    startMix(['manual', 'auto', 'manual', 'auto', 'auto', 'auto']);
    applyRejectionToQueue({ songId: 1, producerIds: [10] });
    expect(ids()).toEqual([1, 2, 3, 4, 6, 5]);
    expect(usePlayerStore.getState().queueSources).toEqual(['manual', 'auto', 'manual', 'auto', 'auto', 'auto']);
  });

  it('keeps the nearest-first order of a sound map queue', () => {
    startMix(['manual', 'auto', 'auto', 'auto', 'auto', 'auto'], { kind: 'soundMap', originSongId: 1 });
    applyRejectionToQueue({ songId: 1, producerIds: [10] });
    expect(ids()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('keeps the producer the mix was started for', () => {
    startMix(['manual', 'auto', 'auto', 'auto', 'auto', 'auto']);
    usePlayerStore.setState({ rootSeed: song(900, 10) });
    applyRejectionToQueue({ songId: 1, producerIds: [10] });
    expect(ids()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('changes nothing when no waiting song resembles the skipped one', () => {
    startMix(['manual', 'auto', 'auto', 'auto', 'auto', 'auto']);
    const before = usePlayerStore.getState().queue;
    applyRejectionToQueue({ songId: 99, producerIds: [77] });
    expect(usePlayerStore.getState().queue).toBe(before);
  });
});
