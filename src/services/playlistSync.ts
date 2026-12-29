import type { Playlist, PlaylistSyncState, Song } from '../types/vocadb';
import { PlaylistPersistenceError, usePlaylistStore } from '../stores/playlistStore';
import { withCrossTabLock, type CrossTabLockOptions } from '../utils/crossTabLock';

type PlaylistSyncResult = 'success' | 'partial' | 'skipped' | 'error';

interface FetchedPlaylist {
  songs: Song[];
  videoCount: number;
  matchedCount: number;
  unmatchedVideoIds: string[];
  truncated: boolean;
}

/** The link as saved after its songs were fetched. */
export function syncedState<T extends PlaylistSyncState>(link: T, response: FetchedPlaylist): T {
  const now = Date.now();
  return {
    ...link,
    lastAttemptAt: now,
    lastSuccessfulAt: now,
    nextSyncAt: now + link.intervalHours * 60 * 60 * 1000,
    lastStatus: response.unmatchedVideoIds.length > 0 || response.truncated ? 'partial' : 'success',
    lastVideoCount: response.videoCount,
    lastMatchedCount: response.matchedCount,
    lastUnmatchedCount: response.unmatchedVideoIds.length,
  };
}

/** The sync of the playlists linked to one external service. */
export function createPlaylistSync<T extends PlaylistSyncState>(source: {
  lock: Pick<CrossTabLockOptions, 'name' | 'fallbackKey'>;
  linkOf: (playlist: Playlist) => T | undefined;
  fetchSongs: (link: T, options: { refresh?: boolean }) => Promise<FetchedPlaylist>;
  apply: (playlistId: string, songs: Song[], link: T) => Promise<boolean>;
}) {
  const syncPlaylist = async (
    playlist: Playlist,
    options: { refresh?: boolean } = {},
  ): Promise<PlaylistSyncResult> => {
    const link = source.linkOf(playlist);
    if (!link?.enabled) return 'skipped';
    const now = Date.now();
    if (!options.refresh && link.nextSyncAt && link.nextSyncAt > now) return 'skipped';

    /** The playlist while it still has this very link: removed, changed or linked again, the result is dropped. */
    const stillLinked = () => {
      const current = usePlaylistStore.getState().playlists.find(item => item.id === playlist.id);
      return current && source.linkOf(current) === link ? current : undefined;
    };
    const result = await withCrossTabLock<PlaylistSyncResult>(source.lock, async () => {
      try {
        const response = await source.fetchSongs(link, { refresh: options.refresh });
        if (!stillLinked()) return 'skipped';
        const next: T = { ...syncedState(link, response), lastError: undefined };
        if (!(await source.apply(playlist.id, response.songs, next))) return 'skipped';
        return next.lastStatus === 'partial' ? 'partial' : 'success';
      } catch (error) {
        if (error instanceof PlaylistPersistenceError) return 'error';
        const failed: T = {
          ...link,
          lastAttemptAt: Date.now(),
          lastStatus: 'error',
          lastError: error instanceof Error ? error.message : '同期に失敗しました',
        };
        const current = stillLinked();
        if (!current) return 'skipped';
        try {
          await source.apply(playlist.id, current.songs, failed);
        } catch {
          // The failed sync result cannot be persisted either; the store reports
          // the persistence failure to the user and leaves memory unchanged.
        }
        return 'error';
      }
    });
    return result ?? 'skipped';
  };

  const syncDue = async (): Promise<void> => {
    const playlists = usePlaylistStore.getState().playlists.filter(playlist => source.linkOf(playlist)?.enabled);
    for (const playlist of playlists) await syncPlaylist(playlist);
  };

  return { syncPlaylist, syncDue };
}
