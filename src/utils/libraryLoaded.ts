import { useHistoryStore } from '../stores/historyStore';
import { usePlaylistStore } from '../stores/playlistStore';

/**
 * Resolves once the listening history and the playlists have been read from the device, or after
 * the time limit: a slow read must not hold back the page that only wants to use them.
 */
export function whenLibraryLoaded(limitMs = 1_500): Promise<void> {
  const loaded = () => useHistoryStore.getState().hasHydrated && usePlaylistStore.getState().hasHydrated;
  if (loaded()) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      stopHistory();
      stopPlaylists();
      resolve();
    };
    const check = () => { if (loaded()) finish(); };
    const timer = setTimeout(finish, limitMs);
    const stopHistory = useHistoryStore.subscribe(check);
    const stopPlaylists = usePlaylistStore.subscribe(check);
  });
}
