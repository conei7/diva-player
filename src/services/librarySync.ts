import { getPlaylistStorageSnapshot, usePlaylistStore } from '../stores/playlistStore';
import { useRatingStore } from '../stores/ratingStore';
import { useFavoriteProducerStore } from '../stores/favoriteProducerStore';
import { useHiddenSongStore } from '../stores/hiddenSongStore';
import { useImplicitFeedbackStore } from '../stores/implicitFeedbackStore';
import { getGlobalFilterSettings, normalizeGlobalFilterSettings, useGlobalFilterStore } from '../stores/globalFilterStore';
import { refreshSearchIfShown } from '../stores/searchReset';
import { startHistoryFinalizationRecovery } from './historyFinalization';

export { syncDueYouTubePlaylists } from './youtubePlaylistSync';
export { syncDueNicoPlaylists } from './nicoPlaylistSync';

const FILTERS_KEY = 'diva-global-filters';

function reloadIfChanged<T>(store: {
  getState: () => T;
  persist: { getOptions: () => { name?: string }; rehydrate: () => void | Promise<void> };
}, field: keyof T, empty: unknown): void | Promise<void> {
  const name = store.persist.getOptions().name;
  if (!name) return;
  const raw = localStorage.getItem(name);
  const saved = raw ? JSON.parse(raw).state?.[field] ?? empty : empty;
  // Rehydrating equivalent objects would invalidate discovery requests at startup.
  if (JSON.stringify(store.getState()[field]) !== JSON.stringify(saved)) return store.persist.rehydrate();
}

/** The filters are the whole saved value, and an older one may lack settings: compare it as it would be loaded. */
function reloadFiltersIfChanged(): void | Promise<void> {
  const raw = localStorage.getItem(FILTERS_KEY);
  if (!raw) return;
  const saved = normalizeGlobalFilterSettings(JSON.parse(raw).state);
  if (JSON.stringify(getGlobalFilterSettings()) === JSON.stringify(saved)) return;
  const reloaded = useGlobalFilterStore.persist.rehydrate();
  // As after a change in this tab: the next page must follow a first page found with the same filters.
  refreshSearchIfShown();
  return reloaded;
}

/** Keep already-open tabs current without sharing playback ownership or writing data back. */
export function startSavedDataSync(): () => void {
  const stopHistoryRecovery = startHistoryFinalizationRecovery();
  const groups = [
    { keys: ['diva_playlists', 'diva_playlistFolders', 'diva_playlistRevision'], reload: async () => (await usePlaylistStore.getState().loadPlaylists()), subscribe: usePlaylistStore.subscribe, savesBeforePublish: true },
    { keys: ['diva-ratings'], reload: () => reloadIfChanged(useRatingStore, 'ratings', {}), subscribe: useRatingStore.subscribe },
    { keys: ['diva-favorite-producers'], reload: () => reloadIfChanged(useFavoriteProducerStore, 'producers', []), subscribe: useFavoriteProducerStore.subscribe },
    { keys: ['diva-hidden-songs'], reload: () => reloadIfChanged(useHiddenSongStore, 'hiddenSongs', {}), subscribe: useHiddenSongStore.subscribe },
    { keys: ['diva-implicit-feedback'], reload: () => reloadIfChanged(useImplicitFeedbackStore, 'feedback', {}), subscribe: useImplicitFeedbackStore.subscribe },
    { keys: [FILTERS_KEY], reload: reloadFiltersIfChanged, subscribe: useGlobalFilterStore.subscribe },
  ];
  const snapshots = new Map<string, string | null>();
  const published = getPlaylistStorageSnapshot();
  if (published) groups[0].keys.forEach((key, index) => snapshots.set(key, published[index]));
  const remember = (keys: string[]) => {
    for (const key of keys) snapshots.set(key, localStorage.getItem(key));
  };
  const refresh = (key?: string | null) => {
    for (const group of groups) {
      if (key != null && !group.keys.includes(key)) continue;
      try {
        if (group.keys.every(item => snapshots.has(item) && snapshots.get(item) === localStorage.getItem(item))) continue;
        // Read current storage, not event.newValue: queued events may describe an older write
        // or the first half of a multi-key save/rollback.
        const result = group.reload();
        if (result) void result.catch(error => console.error('[LibrarySync] Reload failed', error));
        remember(group.keys);
      } catch (error) {
        console.error('[LibrarySync] Reload failed', error);
      }
    }
  };
  refresh();
  const subscriptions = groups.map(group => group.subscribe(() => {
    // A local save is already reflected in memory. Do not reload it on the next focus:
    // replacing playlist objects would reset the user's current selection.
    try {
      if (group.savesBeforePublish) remember(group.keys);
      // Zustand persist notifies subscribers before it writes storage. Mark those snapshots
      // dirty instead of caching the old value (which could hide a subsequent remote deletion).
      else group.keys.forEach(key => snapshots.delete(key));
    } catch { /* Storage is temporarily unavailable. */ }
  }));
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea === localStorage) refresh(event.key);
  };
  const reloadPlaylists = () => { void usePlaylistStore.getState().loadPlaylists().catch(() => undefined); };
  const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('diva-playlists') : undefined;
  if (channel) channel.onmessage = reloadPlaylists;
  const onFocus = () => { refresh(); if (typeof indexedDB !== 'undefined') reloadPlaylists(); };
  const onVisible = () => { if (document.visibilityState === 'visible') onFocus(); };
  window.addEventListener('storage', onStorage);
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    stopHistoryRecovery();
    channel?.close();
    subscriptions.forEach(unsubscribe => unsubscribe());
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('focus', onFocus);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
