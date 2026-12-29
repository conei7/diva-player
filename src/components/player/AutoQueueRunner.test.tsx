/** When autoplay is allowed to add songs. Rendered to static HTML, no DOM needed. */
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlaybackSource } from '../../stores/playerStore';
import type { Song } from '../../types/vocadb';

const useAutoQueue = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/useAutoQueue', () => ({ useAutoQueue }));
vi.mock('../../hooks/useMixReorder', () => ({ useMixReorder: () => undefined }));

let usePlayerStore: typeof import('../../stores/playerStore').usePlayerStore;
let AutoQueueRunner: typeof import('./AutoQueueRunner').default;
const localStorageValues = new Map<string, string>();

beforeAll(async () => {
  vi.stubGlobal('localStorage', {
    get length() { return localStorageValues.size; },
    getItem: (key: string) => localStorageValues.get(key) ?? null,
    setItem: (key: string, value: string) => { localStorageValues.set(key, value); },
    removeItem: (key: string) => { localStorageValues.delete(key); },
    key: (index: number) => [...localStorageValues.keys()][index] ?? null,
  });
  ({ usePlayerStore } = await import('../../stores/playerStore'));
  const { usePlaylistStore } = await import('../../stores/playlistStore');
  Object.assign(usePlaylistStore.getInitialState(), { hasHydrated: true });
  AutoQueueRunner = (await import('./AutoQueueRunner')).default;
});

beforeEach(() => useAutoQueue.mockClear());

/** The song autoplay adds songs for; null: it adds nothing. */
function refillsFor(loopMode: 'none' | 'all' | 'one', queueSources: PlaybackSource[]): number | null {
  const queue = queueSources.map((_, index) => ({ id: index + 1, name: `Song ${index + 1}` }) as Song);
  // Server rendering reads zustand's initial state.
  Object.assign(usePlayerStore.getInitialState(), {
    queueRestoring: false, currentSong: queue[0], queue, queueIndex: 0, queueSources, loopMode,
  });
  renderToStaticMarkup(<AutoQueueRunner />);
  return useAutoQueue.mock.lastCall![0].currentSong?.id ?? null;
}

describe('AutoQueueRunner and ループ: すべて', () => {
  it('adds no songs to a list that repeats', () => {
    expect(refillsFor('all', ['manual', 'manual', 'manual'])).toBeNull();
    expect(refillsFor('all', ['manual', 'manual', 'auto'])).toBeNull();
  });

  it('goes on without the loop, and for a mix of one song', () => {
    expect(refillsFor('none', ['manual', 'manual', 'manual'])).toBe(1);
    expect(refillsFor('all', ['manual'])).toBe(1);
    expect(refillsFor('all', ['manual', 'auto', 'auto'])).toBe(1);
  });
});
