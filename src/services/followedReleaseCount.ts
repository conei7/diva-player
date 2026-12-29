import { create } from 'zustand';
import { searchSongsBackend } from '../search/searchBackendClient';
import { useFavoriteProducerStore, type FavoriteProducer } from '../stores/favoriteProducerStore';
import { useGlobalFilterStore, type GlobalFilterSettings } from '../stores/globalFilterStore';
import { excludeHiddenSongs, useHiddenSongStore } from '../stores/hiddenSongStore';
import { useUncheckedReleaseCountStore, type UncheckedReleaseCount } from '../stores/uncheckedReleaseCountStore';
import type { Song } from '../types/vocadb';
import { isPublishedFollowedRelease, isUncheckedRelease } from '../utils/followedReleases';
import { matchesGlobalSongFilter } from '../utils/globalFilters';

/** The first page of the フォロー中 → 新曲 feed: the newest releases, where unchecked ones are. */
export const RELEASE_COUNT_PAGE_SIZE = 40;
/** VocaDB is synced once a day, so a check every 30 minutes at most is plenty. */
export const RELEASE_COUNT_STALE_MS = 30 * 60_000;

interface ReleaseSnapshot {
  key: string;
  songs: Song[];
  /** The page came back full, so older unchecked releases may exist beyond it. */
  full: boolean;
  fetchedAt: number;
}

const useReleaseSnapshotStore = create<{ snapshot: ReleaseSnapshot | null }>(() => ({ snapshot: null }));
let inFlight: { key: string; promise: Promise<void> } | null = null;

function filterKey(settings: GlobalFilterSettings): string {
  const { enabled, minYoutubeViews, minNicoViews, excludedSongTypes, excludeSelfCovers,
    vocalistFilters, vocalistMatchMode, cooldownHours, excludeRatedFromDiscovery } = settings;
  return JSON.stringify([enabled, minYoutubeViews, minNicoViews, excludedSongTypes, excludeSelfCovers,
    vocalistFilters, vocalistMatchMode, cooldownHours, excludeRatedFromDiscovery]);
}

function snapshotKey(producerIds: readonly number[], settings: GlobalFilterSettings): string {
  return `${[...producerIds].sort((a, b) => a - b).join(',')}|${filterKey(settings)}`;
}

/**
 * Reads the newest followed releases in the background. Calls for the same follow list and
 * filters share one request, and a fresh result is reused for {@link RELEASE_COUNT_STALE_MS}.
 * A failed check keeps the previous count: a background badge never shows an error.
 */
export function refreshFollowedReleaseCount(
  producerIds: readonly number[],
  settings: GlobalFilterSettings,
  now: number = Date.now(),
): Promise<void> {
  if (producerIds.length === 0) return Promise.resolve();
  const key = snapshotKey(producerIds, settings);
  const current = useReleaseSnapshotStore.getState().snapshot;
  if (current?.key === key && now - current.fetchedAt < RELEASE_COUNT_STALE_MS) return Promise.resolve();
  if (inFlight?.key === key) return inFlight.promise;
  const promise = searchSongsBackend({
    anyArtistIds: [...producerIds],
    sort: 'PublishDate', sortOrder: 'desc', start: 0, maxResults: RELEASE_COUNT_PAGE_SIZE,
    globalFilters: settings, discoveryOnly: true, compactCards: true, includeTotal: false,
    priority: 'background',
  }).then(result => {
    useReleaseSnapshotStore.setState({ snapshot: {
      key, songs: result.items, full: result.items.length >= RELEASE_COUNT_PAGE_SIZE, fetchedAt: Date.now(),
    } });
  }, () => undefined).finally(() => {
    if (inFlight?.promise === promise) inFlight = null;
  });
  inFlight = { key, promise };
  return promise;
}

/** Counts the rows the 新曲 feed would mark 「未確認」, with the same hidden songs and filters. */
export function countUncheckedReleases(
  snapshot: Pick<ReleaseSnapshot, 'songs' | 'full'> | null,
  producers: readonly FavoriteProducer[],
  hiddenSongs: Parameters<typeof excludeHiddenSongs>[1],
  settings: GlobalFilterSettings,
  now: number,
): UncheckedReleaseCount {
  if (!snapshot || producers.length === 0) return { count: 0, more: false };
  const visible = excludeHiddenSongs(snapshot.songs, hiddenSongs)
    .filter(song => matchesGlobalSongFilter(song, settings) && isPublishedFollowedRelease(song, producers, now));
  const count = visible.filter(song => isUncheckedRelease(song, producers, now)).length;
  return { count, more: snapshot.full && count > 0 && count === visible.length };
}

let stopCounter: (() => void) | null = null;

/**
 * Keeps the nav's count current: checks the newest releases when the page loads or becomes
 * visible again (at most every 30 minutes), and recounts at once when releases are marked
 * checked, songs are hidden or filters change. Once a minute it recounts, so a release whose
 * JST publication day arrives is counted. Calling it again returns the running counter's stop.
 */
export function startFollowedReleaseCount(): () => void {
  if (stopCounter) return stopCounter;
  const publish = () => {
    const value = countUncheckedReleases(useReleaseSnapshotStore.getState().snapshot,
      useFavoriteProducerStore.getState().producers, useHiddenSongStore.getState().hiddenSongs,
      useGlobalFilterStore.getState(), Date.now());
    const current = useUncheckedReleaseCountStore.getState();
    if (current.count !== value.count || current.more !== value.more) useUncheckedReleaseCountStore.setState(value);
  };
  // No document in the unit tests' Node environment; the browser always has one.
  const page = typeof document === 'undefined' ? null : document;
  const check = () => {
    if (page?.visibilityState === 'hidden') return;
    void refreshFollowedReleaseCount(useFavoriteProducerStore.getState().producers.map(producer => producer.id),
      useGlobalFilterStore.getState());
  };
  const onInputChange = () => { check(); publish(); };
  const unsubscribers = [
    useFavoriteProducerStore.subscribe(onInputChange),
    useGlobalFilterStore.subscribe(onInputChange),
    useHiddenSongStore.subscribe(publish),
    useReleaseSnapshotStore.subscribe(publish),
  ];
  const timer = setInterval(publish, 60_000);
  page?.addEventListener('visibilitychange', check);
  check();
  publish();
  stopCounter = () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    clearInterval(timer);
    page?.removeEventListener('visibilitychange', check);
    stopCounter = null;
  };
  return stopCounter;
}

/** Test hook: forget the shared result and any request in flight. */
export function resetFollowedReleaseCountForTests(): void {
  stopCounter?.();
  inFlight = null;
  useReleaseSnapshotStore.setState({ snapshot: null });
}
