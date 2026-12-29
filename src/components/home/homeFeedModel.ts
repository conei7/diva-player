import type { CategoryChip } from './CategoryChips';
import type { Song } from '../../types/vocadb';
import { uniqueSongsById } from '../../utils/recommendationScoring';
import { createRankingSeed, type RankingSeed } from '../../utils/rankingRandomization';
import { selectRecentlyShown } from '../../utils/recentlyShownSongs';
import { useRecommendationExposureStore } from '../../stores/recommendationExposureStore';
import {
  saveStartupRecommendationSnapshot,
  type StartupRecommendationSnapshot,
} from '../../services/historyDatabase';

export type HomeCategoryId =
  | 'recommended'
  | 'ranking'
  | 'popular'
  | 'pace'
  | 'trending'
  | 'recent'
  | 'deep'
  | 'history_based'
  | 'favorite_producers';

export type PrefetchableHomeCategoryId = Exclude<HomeCategoryId, 'recommended'>;

export const CATEGORIES: CategoryChip[] = [
  { id: 'recommended', label: 'おすすめ' },
  { id: 'recent', label: '新着' },
  { id: 'ranking', label: 'ランキング' },
  { id: 'popular', label: '人気' },
  { id: 'pace', label: '伸びている曲' },
  { id: 'trending', label: '急上昇' },
  { id: 'deep', label: '隠れた名曲' },
  { id: 'history_based', label: '最近聴いたP' },
  { id: 'favorite_producers', label: 'フォロー中' },
];

/** Feeds shown as rankings: their thumbnails carry the position. */
export const RANKED_CATEGORIES = new Set<HomeCategoryId>(['ranking', 'popular', 'pace', 'trending']);

export const PAGE_SIZE = 24;
// The first page fills about two screens of tiles; public/startup.js requests the same first page.
// ApiWarmupService on the API keeps both pages of the popular list ready under these sizes.
export const FIRST_HOME_PAGE_SIZE = 24;
export const APPEND_HOME_PAGE_SIZE = 36;
/**
 * Below this many songs after the filters, the feed relaxes them (once the source is exhausted) and
 * leaves loading more to the bounded auto-fill instead of infinite scroll. Independent of the page size.
 */
export const DISCOVERY_MIN_COUNT = 12;
export const STARTUP_POOL_SIZE = PAGE_SIZE * 2;
export const MAX_FAVORITE_PRODUCER_REQUESTS = 4;
export const MAX_AUTOFILL_PAGES = 2;
export const HOME_CATEGORY_PREFETCH_DELAY_MS = 500;

export function asHomeCategoryId(id: string): HomeCategoryId {
  return CATEGORIES.some(category => category.id === id)
    ? (id as HomeCategoryId)
    : 'recommended';
}

/**
 * A cold recommendation can take the SBC many seconds. The page does not wait longer than this:
 * it shows the other sources now, and the request keeps running to fill the cache, so the next
 * page (or the next visit) gets the recommendations.
 */
const HOME_RECOMMENDATION_WAIT_MS = 4_000;

export function settleWithin(promise: Promise<Song[]>, waitMs = HOME_RECOMMENDATION_WAIT_MS): Promise<Song[]> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve([]), waitMs);
    promise.then(
      songs => { clearTimeout(timer); resolve(songs); },
      () => { clearTimeout(timer); resolve([]); },
    );
  });
}

/**
 * Home's seed choice: favourite-like known songs first (rated 3+, finished twice, or saved),
 * then the latest plays. The playing song is never a seed.
 */
export function selectHomeSeedIds(
  rankedKnown: readonly { song: Song }[],
  entries: readonly { song: Song }[],
  currentSong: Song | null,
  ratings: Record<string, number>,
  implicitFeedback: Record<string, { manualCompleteCount?: number } | undefined>,
  playlistSongIds: ReadonlySet<number>,
  limits: { preference: number; recentWindow: number; recent: number },
): number[] {
  const preference = rankedKnown
    .filter(item => {
      const rating = ratings[String(item.song.id)] ?? 0;
      const manualCompletes = implicitFeedback[String(item.song.id)]?.manualCompleteCount ?? 0;
      return rating >= 3 || manualCompletes >= 2 || playlistSongIds.has(item.song.id);
    })
    .slice(0, limits.preference)
    .map(item => item.song.id);
  const recent = uniqueSongsById(entries.slice(0, limits.recentWindow).map(entry => entry.song))
    .filter(song => song.id !== currentSong?.id)
    .slice(0, limits.recent)
    .map(song => song.id);
  return [...new Set([...preference, ...recent])];
}

export function persistStartupRecommendations(songs: Song[]): void {
  const snapshot: StartupRecommendationSnapshot = {
    version: 3,
    savedAt: Date.now(),
    songs: songs.slice(0, STARTUP_POOL_SIZE),
  };
  void saveStartupRecommendationSnapshot(snapshot).catch(() => {
    // Private browsing retains the normal fresh recommendation path.
  });
}

export interface FeedVariation {
  /** The history entry (location.key) it was made for. */
  entryKey: string;
  seed: RankingSeed;
  /** Songs on screen in the five minutes before the entry opened (selectRecentlyShown). */
  recentlyShown: ReadonlyMap<number, number>;
}

/**
 * Each new Home entry (reload, the logo, ホーム) gets its own seed and the songs shown in the last
 * five minutes, so its feeds open with other songs. Chips and later pages keep them while the feed
 * stays open, and the songs it shows meanwhile do not move it. Back restores the list it showed as
 * it was; the remounted feed makes a new variation for what it loads next.
 */
export function newFeedVariation(entryKey: string): FeedVariation {
  return {
    entryKey,
    seed: createRankingSeed(),
    recentlyShown: selectRecentlyShown(useRecommendationExposureStore.getState().entries, Date.now()),
  };
}

/**
 * True while the browser's current history entry is still the one with this router key. A
 * navigation changes the entry (pushState / popstate) before the old page unmounts.
 */
export function isCurrentHistoryEntry(locationKey: string): boolean {
  const state: unknown = window.history.state;
  const key = state && typeof state === 'object' ? (state as Record<string, unknown>).key : undefined;
  // The router calls the first entry of a tab 'default' (its history.state has no key).
  return (typeof key === 'string' && key ? key : 'default') === locationKey;
}

