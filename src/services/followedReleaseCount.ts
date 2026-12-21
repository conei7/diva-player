import { useEffect } from 'react';
import { create } from 'zustand';
import { useNow } from '../hooks/useNow';
import { searchSongsBackend } from '../search/searchBackendClient';
import { useFavoriteProducerStore, type FavoriteProducer } from '../stores/favoriteProducerStore';
import { useGlobalFilterStore, type GlobalFilterSettings } from '../stores/globalFilterStore';
import { excludeHiddenSongs, useHiddenSongStore } from '../stores/hiddenSongStore';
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

export interface UncheckedReleaseCount {
  count: number;
  /** Every release on the first page is unchecked: show 「40+」. */
  more: boolean;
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

/** 「12」 or 「40+」. */
export function formatUncheckedReleaseCount({ count, more }: UncheckedReleaseCount): string {
  return more ? `${count}+` : String(count);
}

/**
 * The number of unchecked followed releases, for the nav and the 新曲 tab. Checks on mount and
 * when the page becomes visible again, and drops to 0 at once when the feed marks them checked.
 */
export function useUncheckedReleaseCount(): UncheckedReleaseCount {
  const producers = useFavoriteProducerStore(state => state.producers);
  const settings = useGlobalFilterStore();
  const hiddenSongs = useHiddenSongStore(state => state.hiddenSongs);
  const snapshot = useReleaseSnapshotStore(state => state.snapshot);
  const now = useNow();
  const producerIds = producers.map(producer => producer.id).sort((a, b) => a - b).join(',');
  const filters = filterKey(settings);

  useEffect(() => {
    const ids = producerIds ? producerIds.split(',').map(Number) : [];
    const check = () => {
      if (document.visibilityState === 'hidden') return;
      void refreshFollowedReleaseCount(ids, useGlobalFilterStore.getState());
    };
    check();
    document.addEventListener('visibilitychange', check);
    return () => document.removeEventListener('visibilitychange', check);
  }, [producerIds, filters]);

  return countUncheckedReleases(snapshot, producers, hiddenSongs, settings, now);
}

/** Test hook: forget the shared result and any request in flight. */
export function resetFollowedReleaseCountForTests(): void {
  inFlight = null;
  useReleaseSnapshotStore.setState({ snapshot: null });
}
