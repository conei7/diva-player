import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useHistoryStore } from '../stores/historyStore';
import { usePlaylistStore } from '../stores/playlistStore';
import { whenLibraryLoaded } from './libraryLoaded';

describe('whenLibraryLoaded', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useHistoryStore.setState({ hasHydrated: false });
    usePlaylistStore.setState({ hasHydrated: false });
  });
  afterEach(() => vi.useRealTimers());

  const watch = (limitMs?: number) => {
    const done = vi.fn();
    void whenLibraryLoaded(limitMs).then(done);
    return done;
  };

  it('waits for both the history and the playlists', async () => {
    const done = watch();
    useHistoryStore.setState({ hasHydrated: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(done).not.toHaveBeenCalled();
    usePlaylistStore.setState({ hasHydrated: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops waiting after the time limit', async () => {
    const done = watch(500);
    await vi.advanceTimersByTimeAsync(499);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('does not wait when both are there already', async () => {
    useHistoryStore.setState({ hasHydrated: true });
    usePlaylistStore.setState({ hasHydrated: true });
    const done = watch();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(1);
  });
});
