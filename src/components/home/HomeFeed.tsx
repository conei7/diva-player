import {
  useState,
  useEffect,
  useEffectEvent,
  useCallback,
  useImperativeHandle,
  useMemo,
  useRef,
} from 'react';
import type { ReactNode, Ref } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Link, useLocation, useNavigationType } from 'react-router';
import CategoryChips from './CategoryChips';
import { revealChipInRow } from './chipRow';
import VideoGrid from './VideoGrid';
import {
  APPEND_HOME_PAGE_SIZE,
  asHomeCategoryId,
  CATEGORIES,
  DISCOVERY_MIN_COUNT,
  FIRST_HOME_PAGE_SIZE,
  HOME_CATEGORY_PREFETCH_DELAY_MS,
  type HomeCategoryId,
  isCurrentHistoryEntry,
  MAX_AUTOFILL_PAGES,
  MAX_FAVORITE_PRODUCER_REQUESTS,
  newFeedVariation,
  persistStartupRecommendations,
  type PrefetchableHomeCategoryId,
  RANKED_CATEGORIES,
  STARTUP_POOL_SIZE,
} from './homeFeedModel';
import { fetchCategoryHomePage, fetchRecommendedHomePage } from './homeFeedSources';
import { PREFETCH_OBSERVER_OPTIONS } from './infiniteScroll';
import { attachExternalViews } from '../../api/vocadb';
import { useHistoryStore } from '../../stores/historyStore';
import { usePlayerStore } from '../../stores/playerStore';
import { useRatingStore } from '../../stores/ratingStore';
import { usePlaylistStore } from '../../stores/playlistStore';
import { useImplicitFeedbackStore } from '../../stores/implicitFeedbackStore';
import { useGlobalFilterStore } from '../../stores/globalFilterStore';
import { useUiStore } from '../../stores/uiStore';
import type { Song } from '../../types/vocadb';
import { uniqueSongsById } from '../../utils/recommendationScoring';
import { filterVoiceSynthSongs } from '../../utils/voiceSynthSongs';
import { rerankDisplayedSongs } from '../../stores/recommendationExposureStore';
import {
  applyDiscoveryFilter,
  applyDiscoveryFilterWithRelaxation,
  getDiscoveryRelaxationMessage,
  getDiscoveryRelaxationShortLabel,
  isDiscoveryFilterActive,
  requiresExternalViewCounts,
} from '../../utils/globalFilters';
import { useFavoriteProducerStore } from '../../stores/favoriteProducerStore';
import {
  performanceNow,
  recordPerformanceMetric,
  type PerformanceSegment,
} from '../../utils/performanceMetrics';
import { selectRecentProducerIds } from '../../utils/recentProducers';
import { isDeterministicHomeRankingCategory } from '../../utils/homeRanking';
import { formatTrendingReason } from '../../utils/trendingReason';
import { formatWeeklyRankingReason } from '../../utils/weeklyRankingReason';
import { excludeHiddenSongs, useHiddenSongStore } from '../../stores/hiddenSongStore';
import { selectStartupSongs } from '../../utils/startupRecommendations';
import { deferRecentlyShown } from '../../utils/recentlyShownSongs';
import { getProgressiveWindow } from '../../utils/progressiveWindow';
import { useTranslate, useTranslateSourceText } from '../../i18n';
import { useLanguageStore } from '../../stores/languageStore';
import {
  loadRecentPlayedAtBySongId,
  loadStartupRecommendationSnapshot,
} from '../../services/historyDatabase';
import {
  clearHomeFeedSnapshot,
  getHomeFeedSnapshot,
  saveHomeFeedSnapshot,
  updateHomeFeedSnapshotScroll,
} from '../../utils/homeFeedSnapshot';
import Button from '../ui/Button';
import EmptyState from '../ui/EmptyState';
import { InfoTip } from '../ui/InfoTip';
import { InlineNotice } from '../ui/InlineNotice';
import UncheckedReleaseBadge from '../layout/UncheckedReleaseBadge';
import { ErrorIcon, MusicNoteIcon, PersonStarIcon, SpinnerIcon } from '../ui/icons';

export type { HomeCategoryId } from './homeFeedModel';

export interface HomeFeedHandle {
  /**
   * A music Home shelf's 「すべて表示」: selects the chip (the chip already shown is not loaded
   * again), scrolls its chip bar up to the top bar and moves focus to the chip.
   */
  showCategory: (category: HomeCategoryId) => void;
}

interface HomeFeedProps {
  ref?: Ref<HomeFeedHandle>;
  intro?: ReactNode;
  /** The music layout's shelves are above the feed (MusicHome). */
  belowShelves: boolean;
}

export default function HomeFeed({ ref, belowShelves, intro }: HomeFeedProps) {
  const t = useTranslate();
  const ts = useTranslateSourceText();
  const language = useLanguageStore(state => state.language);
  const location = useLocation();
  const navigationType = useNavigationType();
  const openSettings = useUiStore(state => state.openSettings);
  const [restoredHomeFeed] = useState(() => {
    if (navigationType !== 'POP') return undefined;
    return getHomeFeedSnapshot(location.key);
  });

  // Back reopens the chip the entry was showing (older snapshots without one are おすすめ).
  const restoredCategory = asHomeCategoryId(restoredHomeFeed?.category ?? 'recommended');
  const [activeCategory, setActiveCategory] = useState<HomeCategoryId>(restoredCategory);
  const [songs, setSongs] = useState<Song[]>(() => restoredHomeFeed?.songs ?? []);
  const [startupSongs, setStartupSongs] = useState<Song[]>(() => restoredHomeFeed?.startupSongs ?? []);
  const [loading, setLoading] = useState(() => restoredHomeFeed?.initialLoadPending ?? true);
  const [page, setPage] = useState(() => restoredHomeFeed?.page ?? 0);
  const [hasMore, setHasMore] = useState(() => restoredHomeFeed?.hasMore ?? true);
  const [recommendationReasons, setRecommendationReasons] = useState<Record<number, string>>(
    () => restoredHomeFeed?.recommendationReasons ?? {},
  );
  // A failed request: 'first' = the first page (nothing to show), 'more' = a later page.
  const [loadError, setLoadError] = useState<'first' | 'more' | null>(null);
  // Bumped by 再試行 to rebuild the feed from its first page.
  const [feedReload, setFeedReload] = useState(0);

  const feedRootRef = useRef<HTMLDivElement>(null);
  const chipBarRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const fetchingRef = useRef(false);
  const autoFillPagesRef = useRef(0);
  // Keep paging while the current page is filtered out, but stop if an API
  // fallback starts returning the same page forever.
  const sourceSongIdsRef = useRef<Set<number>>(new Set(restoredHomeFeed?.songs.map(song => song.id) ?? []));
  const requestIdRef = useRef(0);
  // Made when the feed mounts (Back too: its restored list is kept as it was) and for each new entry.
  const [initialFeedVariation] = useState(() => newFeedVariation(location.key));
  const feedVariationRef = useRef(initialFeedVariation);
  const pendingHomePaintRef = useRef<{ startedAt: number; category: HomeCategoryId } | null>(
    restoredHomeFeed ? null : { startedAt: 0, category: 'recommended' },
  );
  const startupCacheStartedRef = useRef(Boolean(restoredHomeFeed));
  const firstHomeContentRecordedRef = useRef(Boolean(restoredHomeFeed));
  const firstHomePaintRecordedRef = useRef(Boolean(restoredHomeFeed));
  const persistedStartupSignatureRef = useRef('');
  const homeSourcePromisesRef = useRef<Map<string, Promise<Song[]>>>(new Map());
  // The history entry the feed was restored for. Another entry of Home (ホーム / the logo replace
  // the current one) builds a new feed instead.
  const restoredEntryKeyRef = useRef<string | null>(restoredHomeFeed ? location.key : null);
  const suppressStaleHomeFeedCacheRef = useRef(Boolean(restoredHomeFeed?.initialLoadPending));
  const restoredScrollYRef = useRef<number | null>(restoredHomeFeed?.scrollY ?? null);
  // The last scroll position recorded while this entry was the current one (see recordScrollPosition).
  const lastScrollYRef = useRef(restoredHomeFeed?.scrollY ?? window.scrollY);

  const { entries, hasHydrated, lastPlayedAtBySongId } = useHistoryStore();
  const currentSong = usePlayerStore(state => state.currentSong);
  const ratings = useRatingStore(state => state.ratings);
  const playlists = usePlaylistStore(state => state.playlists);
  const playlistsHydrated = usePlaylistStore(state => state.hasHydrated);
  const implicitFeedback = useImplicitFeedbackStore(state => state.feedback);
  const favoriteProducers = useFavoriteProducerStore(state => state.producers);
  const hiddenSongs = useHiddenSongStore(state => state.hiddenSongs);
  const globalFilterSettings = useGlobalFilterStore(useShallow(state => ({
    enabled: state.enabled,
    minYoutubeViews: state.minYoutubeViews,
    minNicoViews: state.minNicoViews,
    excludedSongTypes: state.excludedSongTypes,
    excludeSelfCovers: state.excludeSelfCovers,
    vocalistFilters: state.vocalistFilters,
    vocalistMatchMode: state.vocalistMatchMode,
    cooldownHours: state.cooldownHours,
    excludeRatedFromDiscovery: state.excludeRatedFromDiscovery,
  })));
  const recentProducerIds = useMemo(() => selectRecentProducerIds(entries), [entries]);
  const homeSourceContextKey = useMemo(() => JSON.stringify({
    filters: globalFilterSettings,
    favoriteProducerIds: favoriteProducers.map(producer => producer.id),
    recentProducerIds,
    recentSongIds: entries.slice(0, 50).map(entry => entry.song.id),
  }), [entries, favoriteProducers, globalFilterSettings, recentProducerIds]);
  // What the shown feed depends on: changing it rebuilds the feed. Playlists, ratings, the playing
  // song and the history only shape the next request (saving or rating a tile keeps the feed as it is).
  const homeFeedContextKey = useMemo(() => JSON.stringify({
    language,
    filters: globalFilterSettings,
    favoriteProducerIds: favoriteProducers.map(producer => producer.id),
  }), [favoriteProducers, globalFilterSettings, language]);

  useEffect(() => {
    if (startupCacheStartedRef.current || activeCategory !== 'recommended') return;

    startupCacheStartedRef.current = true;
    let cancelled = false;

    void (async () => {
      const snapshot = await loadStartupRecommendationSnapshot();
      if (!snapshot || cancelled) return;
      const cooldownMs = globalFilterSettings.cooldownHours * 60 * 60 * 1000;
      const lastPlayedAtBySongId = cooldownMs > 0
        ? await loadRecentPlayedAtBySongId(snapshot.songs.map(song => song.id), Date.now() - cooldownMs)
        : new Map<number, number>();
      if (cancelled) return;
      const cachedSongs = applyDiscoveryFilter(
        excludeHiddenSongs(filterVoiceSynthSongs(snapshot.songs), hiddenSongs),
        { settings: globalFilterSettings, ratings, lastPlayedAtBySongId },
      );
      // A late IndexedDB/history read must not prepend an old cache after a
      // fresh grid has already arrived and move the user's visible choices.
      if (cachedSongs.length === 0 || sourceSongIdsRef.current.size > 0) return;

      const selectedSongs = selectStartupSongs(cachedSongs, {
        seed: feedVariationRef.current.seed,
        recentlyShown: feedVariationRef.current.recentlyShown,
        limit: FIRST_HOME_PAGE_SIZE,
      });
      setStartupSongs(selectedSongs);
      setLoading(false);
      if (!firstHomeContentRecordedRef.current) {
        firstHomeContentRecordedRef.current = true;
        recordPerformanceMetric({
          name: 'home.first-content',
          startedAt: 0,
          detail: {
            category: 'recommended',
            displayedCount: selectedSongs.length,
            poolCount: cachedSongs.length,
            recentlyShownCount: selectedSongs.filter(song => feedVariationRef.current.recentlyShown.has(song.id)).length,
            source: 'personalized-cache',
          },
        });
      }
    })().catch(() => {
      // If either cache or cooldown history cannot be read safely, retain the
      // normal in-layout skeleton until a fresh personalized mix is ready.
    });

    return () => {
      cancelled = true;
    };
  }, [activeCategory, globalFilterSettings, hiddenSongs, ratings]);

  if (activeCategory !== 'recommended' && startupSongs.length > 0) setStartupSongs([]);

  const fetchRecommendedHomeSongs = useCallback((pageNum: number) => fetchRecommendedHomePage({
    pageNum,
    currentSong,
    entries,
    favoriteProducers,
    playlists,
    ratings,
    implicitFeedback,
    sourceSongIds: sourceSongIdsRef.current,
    variation: () => feedVariationRef.current,
    recentSongs: songs.slice(-12),
  }), [currentSong, entries, favoriteProducers, playlists, ratings, implicitFeedback, songs]);

  const fetchPrefetchableHomeSongs = useCallback((
    category: PrefetchableHomeCategoryId,
    pageNum: number,
    priority: 'foreground' | 'background' = 'foreground',
  ): Promise<Song[]> => fetchCategoryHomePage(category, pageNum, priority, {
    entries,
    favoriteProducers,
    globalFilterSettings,
    recentProducerIds,
  }), [entries, favoriteProducers, globalFilterSettings, recentProducerIds]);

  const loadPrefetchableHomeSongs = useCallback((
    category: PrefetchableHomeCategoryId,
    pageNum: number,
    priority: 'foreground' | 'background' = 'foreground',
  ): Promise<Song[]> => {
    if (pageNum > 0) return fetchPrefetchableHomeSongs(category, pageNum, priority);

    const key = `${homeSourceContextKey}:${category}:0`;
    const existing = homeSourcePromisesRef.current.get(key);
    if (existing) return existing;

    const request = fetchPrefetchableHomeSongs(category, 0, priority);
    homeSourcePromisesRef.current.set(key, request);
    void request.catch(() => {
      if (homeSourcePromisesRef.current.get(key) === request) {
        homeSourcePromisesRef.current.delete(key);
      }
    });
    return request;
  }, [fetchPrefetchableHomeSongs, homeSourceContextKey]);

  const fetchSongs = useCallback(async (
    category: HomeCategoryId,
    pageNum: number,
    requestId: number,
  ) => {
    if (pageNum > 0 && fetchingRef.current) return;
    fetchingRef.current = true;
    const startedAt = performanceNow();
    const segments: PerformanceSegment[] = [];
    if (pageNum === 0 && !firstHomePaintRecordedRef.current) {
      pendingHomePaintRef.current ??= { startedAt, category };
    }

    try {
      let result: Song[] = [];
      let recommendedPage: Awaited<ReturnType<typeof fetchRecommendedHomeSongs>> | undefined;
      const sourceStartedAt = performanceNow();
      const { count } = getProgressiveWindow(pageNum, FIRST_HOME_PAGE_SIZE, APPEND_HOME_PAGE_SIZE);

      if (category === 'recommended') {
        recommendedPage = await fetchRecommendedHomeSongs(pageNum);
        result = recommendedPage.items;
      } else {
        result = await loadPrefetchableHomeSongs(category, pageNum, 'foreground');
      }
      segments.push({ name: 'source', durationMs: performanceNow() - sourceStartedAt });

      if (requestId !== requestIdRef.current) {
        recordPerformanceMetric({
          name: 'home.load',
          startedAt,
          segments,
          detail: { category, page: pageNum, stale: true },
        });
        return;
      }
      const fetchedCount = result.length;
      const sourceIds = result.map(song => song.id);
      const newSourceCount = sourceIds.filter(id => !sourceSongIdsRef.current.has(id)).length;
      sourceIds.forEach(id => sourceSongIdsRef.current.add(id));
      if (category !== 'recommended' && !isDeterministicHomeRankingCategory(category)) {
        // The page is a fixed API window: songs shown in the last five minutes move to its end.
        const { seed, recentlyShown } = feedVariationRef.current;
        result = deferRecentlyShown(rerankDisplayedSongs(result, seed), recentlyShown);
      }
      if (requiresExternalViewCounts(globalFilterSettings)) {
        const externalViewsStartedAt = performanceNow();
        result = await attachExternalViews(result);
        segments.push({ name: 'externalViews', durationMs: performanceNow() - externalViewsStartedAt });
      }
      if (requestId !== requestIdRef.current) return;
      const filterStartedAt = performanceNow();
      result = filterVoiceSynthSongs(result);
      segments.push({ name: 'voiceFilter', durationMs: performanceNow() - filterStartedAt });

      const categoryReasons = recommendedPage?.reasons ?? (category === 'ranking' || category === 'trending'
        ? result.reduce<Record<number, string>>((reasons, song) => {
            const reason = category === 'ranking'
              ? formatWeeklyRankingReason(song, language)
              : formatTrendingReason(song, language);
            if (reason) reasons[song.id] = reason;
            return reasons;
          }, {})
        : {});

      if (pageNum === 0) {
        setSongs(result);
        if (result.length > 0 && !firstHomeContentRecordedRef.current) {
          firstHomeContentRecordedRef.current = true;
          recordPerformanceMetric({
            name: 'home.first-content',
            startedAt: category === 'recommended' ? 0 : startedAt,
            segments,
            detail: {
              category,
              displayedCount: result.length,
              source: category === 'recommended' ? 'personalized' : 'complete',
            },
          });
        }
        setRecommendationReasons(categoryReasons);
      } else {
        setSongs(prev => {
          const existingIds = new Set(prev.map(song => song.id));
          const newSongs = result.filter(song => !existingIds.has(song.id));
          return [...prev, ...newSongs];
        });
        if (recommendedPage || category === 'ranking' || category === 'trending') {
          setRecommendationReasons(previous => ({ ...previous, ...categoryReasons }));
        }
      }
      // A filtered page may contain no visible songs even though the source
      // still has more candidates. Continue until the source is exhausted or
      // a broken fallback repeats the same page.
      setHasMore((recommendedPage?.hasMore ?? fetchedCount >= count) && (pageNum === 0 || newSourceCount > 0));
      setLoadError(null);
      suppressStaleHomeFeedCacheRef.current = false;
      recordPerformanceMetric({
        name: 'home.load',
        startedAt,
        segments,
        detail: {
          category,
          page: pageNum,
          fetchedCount,
          displayedCount: result.length,
          favoriteProducerRequests: Math.min(favoriteProducers.length, category === 'recommended' ? 2 : MAX_FAVORITE_PRODUCER_REQUESTS),
        },
      });
    } catch (error) {
      if (requestId !== requestIdRef.current) return;
      console.error('Failed to fetch songs:', error);
      setHasMore(false);
      // Shown as 「読み込めませんでした」［再試行］, never as an empty feed.
      setLoadError(pageNum === 0 ? 'first' : 'more');
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
      }
      if (requestId === requestIdRef.current) fetchingRef.current = false;
    }
  }, [favoriteProducers, fetchRecommendedHomeSongs, globalFilterSettings, language, loadPrefetchableHomeSongs]);

  // The first request reads the latest playlists, ratings and history without them becoming a reason
  // to rebuild the feed (fetchSongs changes whenever any of them does).
  const fetchFirstPage = useEffectEvent((category: HomeCategoryId, requestId: number) => {
    fetchSongs(category, 0, requestId);
  });

  useEffect(() => {
    if (restoredEntryKeyRef.current !== null) {
      const canRestoreCachedFeed = restoredEntryKeyRef.current === location.key
        && restoredCategory === activeCategory
        && restoredHomeFeed?.sourceContextKey === homeFeedContextKey
        && !restoredHomeFeed.initialLoadPending;
      if (canRestoreCachedFeed) return;

      restoredEntryKeyRef.current = null;
      clearHomeFeedSnapshot(location.key);
      // Do not recache the old list while a changed-context request is in flight.
      suppressStaleHomeFeedCacheRef.current = true;
    }

    if (feedVariationRef.current.entryKey !== location.key) {
      feedVariationRef.current = newFeedVariation(location.key);
    }
    setLoading(true);
    setSongs([]);
    setPage(0);
    setHasMore(true);
    setLoadError(null);
    autoFillPagesRef.current = 0;
    sourceSongIdsRef.current.clear();

    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;

    if ((!hasHydrated || !playlistsHydrated) && (activeCategory === 'recommended' || activeCategory === 'history_based')) {
      return;
    }

    fetchFirstPage(activeCategory, requestId);
  }, [activeCategory, feedReload, hasHydrated, playlistsHydrated, homeFeedContextKey, location.key, restoredCategory, restoredHomeFeed]);

  // Every chip is kept for Back (the startup cache stays おすすめ-only: other chips have no startupSongs).
  useEffect(() => {
    if (suppressStaleHomeFeedCacheRef.current) return;
    if (songs.length === 0 && startupSongs.length === 0) {
      if (!loading) clearHomeFeedSnapshot(location.key);
      return;
    }

    // A failed later page is fetched again after Back (it is not counted as loaded).
    const pageIncomplete = loading || loadError === 'more';
    saveHomeFeedSnapshot(location.key, {
      category: activeCategory,
      songs,
      startupSongs,
      page: pageIncomplete && page > 0 ? page - 1 : page,
      hasMore: hasMore || loadError === 'more',
      recommendationReasons,
      scrollY: lastScrollYRef.current,
      initialLoadPending: loading && songs.length === 0 && startupSongs.length > 0,
      sourceContextKey: homeFeedContextKey,
    });
  }, [
    activeCategory,
    hasMore,
    homeFeedContextKey,
    loadError,
    loading,
    location.key,
    page,
    recommendationReasons,
    songs,
    startupSongs,
  ]);

  // Back restores the feed at this position. It is recorded only while this history entry is the
  // current one: leaving scrolls the song page to the top and shortens the document, and neither
  // may overwrite where the user was.
  const recordScrollPosition = useCallback(() => {
    if (!isCurrentHistoryEntry(location.key)) return;
    lastScrollYRef.current = window.scrollY;
    updateHomeFeedSnapshotScroll(location.key, window.scrollY);
  }, [location.key]);

  useEffect(() => {
    window.addEventListener('scroll', recordScrollPosition, { passive: true });
    return () => window.removeEventListener('scroll', recordScrollPosition);
  }, [recordScrollPosition]);

  useEffect(() => {
    if (restoredEntryKeyRef.current !== location.key || restoredScrollYRef.current === null) return;
    const scrollY = restoredScrollYRef.current;
    // At the top there is nothing to restore (scrolling there would undo the browser's own restoration).
    if (scrollY <= 0) {
      restoredScrollYRef.current = null;
      return;
    }
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        // Cleared only once applied: StrictMode's effect re-run must not lose the position.
        restoredScrollYRef.current = null;
        window.scrollTo(0, scrollY);
        recordScrollPosition();
      });
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      if (secondFrame) cancelAnimationFrame(secondFrame);
    };
  }, [location.key, recordScrollPosition]);

  const loadMore = useCallback(() => {
    if (loading || !hasMore || fetchingRef.current) return;
    const nextPage = page + 1;
    setPage(nextPage);
    setLoading(true);
    fetchSongs(activeCategory, nextPage, requestIdRef.current);
  }, [
    loading,
    hasMore,
    page,
    activeCategory,
    fetchSongs,
  ]);

  // 再試行: a failed later page is requested again; a failed first page rebuilds the feed.
  const retryFeed = useCallback(() => {
    if (loadError === 'more' && page > 0) {
      if (fetchingRef.current) return;
      setLoadError(null);
      setHasMore(true);
      setLoading(true);
      fetchSongs(activeCategory, page, requestIdRef.current);
      return;
    }
    setFeedReload(value => value + 1);
  }, [activeCategory, fetchSongs, loadError, page]);

  const discoveryContext = useMemo(() => ({
    settings: globalFilterSettings,
    ratings,
    lastPlayedAtBySongId,
  }), [lastPlayedAtBySongId, globalFilterSettings, ratings]);
  const unhiddenFreshSongs = useMemo(() => excludeHiddenSongs(songs, hiddenSongs), [hiddenSongs, songs]);
  const unhiddenStartupSongs = useMemo(
    () => excludeHiddenSongs(startupSongs, hiddenSongs),
    [hiddenSongs, startupSongs],
  );
  const freshStrictDiscoverySongs = useMemo(
    () => applyDiscoveryFilter(unhiddenFreshSongs, discoveryContext),
    [discoveryContext, unhiddenFreshSongs],
  );
  const shouldRelaxFreshDiscovery = !loading
    && freshStrictDiscoverySongs.length < DISCOVERY_MIN_COUNT
    && !hasMore;
  const freshDiscoveryResult = useMemo(
    () => shouldRelaxFreshDiscovery
      ? applyDiscoveryFilterWithRelaxation(unhiddenFreshSongs, discoveryContext, DISCOVERY_MIN_COUNT)
      : { items: freshStrictDiscoverySongs, relaxedConditions: [] },
    [discoveryContext, freshStrictDiscoverySongs, shouldRelaxFreshDiscovery, unhiddenFreshSongs],
  );
  const startupDiscoverySongs = useMemo(
    () => applyDiscoveryFilter(unhiddenStartupSongs, discoveryContext),
    [discoveryContext, unhiddenStartupSongs],
  );
  const showingStartupCache = activeCategory === 'recommended'
    && startupDiscoverySongs.length > 0;
  const discoveryResult = showingStartupCache
    ? {
        // Keep the visible prefix in place: refreshing candidates may append
        // songs, but must not remove the tiles someone is about to choose.
        items: uniqueSongsById([...startupDiscoverySongs, ...freshDiscoveryResult.items]),
        relaxedConditions: freshDiscoveryResult.relaxedConditions,
      }
    : freshDiscoveryResult;
  const homeLoading = loading && !showingStartupCache;
  const startupRefreshTarget = showingStartupCache ? 40 : FIRST_HOME_PAGE_SIZE;
  const displaySongs = discoveryResult.items;

  useEffect(() => {
    if (activeCategory !== 'recommended' || displaySongs.length === 0) return;

    let cancelled = false;
    const timer = window.setTimeout(() => {
      const idleWindow = window as Window & {
        requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      const startPrefetch = () => {
        void loadPrefetchableHomeSongs('ranking', 0, 'background')
          .catch(() => [] as Song[])
          .then(() => {
            if (!cancelled) return loadPrefetchableHomeSongs('popular', 0, 'background');
            return [] as Song[];
          })
          .catch(() => [] as Song[]);
      };
      if (idleWindow.requestIdleCallback) {
        idleCallbackId = idleWindow.requestIdleCallback(startPrefetch, { timeout: 2_000 });
      } else {
        idleFallbackTimer = window.setTimeout(startPrefetch, 0);
      }
    }, HOME_CATEGORY_PREFETCH_DELAY_MS);
    let idleCallbackId: number | undefined;
    let idleFallbackTimer: number | undefined;

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (idleFallbackTimer !== undefined) window.clearTimeout(idleFallbackTimer);
      const idleWindow = window as Window & { cancelIdleCallback?: (id: number) => void };
      if (idleCallbackId !== undefined) idleWindow.cancelIdleCallback?.(idleCallbackId);
    };
  }, [activeCategory, displaySongs.length, loadPrefetchableHomeSongs]);

  useEffect(() => {
    if (activeCategory !== 'recommended'
      || !hasHydrated
      || loading
      || songs.length === 0
      || freshDiscoveryResult.items.length === 0
      || (hasMore && freshDiscoveryResult.items.length < startupRefreshTarget)) return;
    const signature = freshDiscoveryResult.items.slice(0, STARTUP_POOL_SIZE).map(song => song.id).join(',');
    if (signature === persistedStartupSignatureRef.current) return;
    persistedStartupSignatureRef.current = signature;
    persistStartupRecommendations(freshDiscoveryResult.items);
  }, [
    activeCategory,
    freshDiscoveryResult.items,
    hasHydrated,
    hasMore,
    loading,
    songs.length,
    startupRefreshTarget,
  ]);

  useEffect(() => {
    // An underfilled first screen is handled by the bounded auto-fill below.
    // Observing its already-visible sentinel as well caused an endless stream
    // of placeholder cards on large displays with strict filters.
    if (freshStrictDiscoverySongs.length < DISCOVERY_MIN_COUNT) return;
    const el = sentinelRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      observerEntries => {
        if (observerEntries[0].isIntersecting) loadMore();
      },
      PREFETCH_OBSERVER_OPTIONS,
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [freshStrictDiscoverySongs.length, loadMore]);

  useEffect(() => {
    if (loading || !hasMore || page !== 0 || songs.length < DISCOVERY_MIN_COUNT) return;
    const timer = window.setTimeout(loadMore, 180);
    return () => window.clearTimeout(timer);
  }, [hasMore, loadMore, loading, page, songs.length]);

  useEffect(() => {
    const pending = pendingHomePaintRef.current;
    if (homeLoading || !pending || typeof requestAnimationFrame === 'undefined') return;

    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        if (pendingHomePaintRef.current !== pending) return;
        pendingHomePaintRef.current = null;
        firstHomePaintRecordedRef.current = true;
        recordPerformanceMetric({
          name: 'home.paint',
          startedAt: pending.startedAt,
          detail: { category: pending.category, displayedCount: displaySongs.length },
        });
      });
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      if (secondFrame) cancelAnimationFrame(secondFrame);
    };
  }, [displaySongs.length, homeLoading]);

  // 足切り後の表示件数が少ない場合は追加ページを先読みするが、
  // 2ページで打ち切って既存の段階緩和へ渡し、終わらないloading表示を作らない。
  useEffect(() => {
    if (
      loading
      || !hasMore
      || fetchingRef.current
      || freshStrictDiscoverySongs.length >= startupRefreshTarget
    ) return;

    if (autoFillPagesRef.current >= MAX_AUTOFILL_PAGES) {
      setHasMore(false);
      return;
    }
    autoFillPagesRef.current += 1;
    loadMore();
  }, [freshStrictDiscoverySongs.length, loading, hasMore, loadMore, startupRefreshTarget]);

  /** The window scroll at which the chip bar sits right under the top bar (where it sticks). */
  const chipBarScrollY = useCallback((): number | null => {
    const feedRoot = feedRootRef.current;
    const chipBar = chipBarRef.current;
    if (!feedRoot || !chipBar) return null;
    const stickyTop = Number.parseFloat(getComputedStyle(chipBar).top) || 0;
    return Math.max(0, feedRoot.getBoundingClientRect().top + window.scrollY - stickyTop);
  }, []);

  const selectCategory = useCallback((id: string) => {
    const nextCategory = asHomeCategoryId(id);
    if (nextCategory === activeCategory) return;
    // The new list opens at its first song: scrolled below the chips, go back up to them (not to
    // the page top, which in the music layout would also scroll back over the shelves).
    const feedTop = chipBarScrollY();
    if (feedTop !== null && window.scrollY > feedTop) window.scrollTo(0, feedTop);
    restoredEntryKeyRef.current = null;
    clearHomeFeedSnapshot(location.key);
    // Until the new chip's first page arrives there is nothing to keep for Back (not the old list).
    suppressStaleHomeFeedCacheRef.current = true;
    firstHomePaintRecordedRef.current = false;
    pendingHomePaintRef.current = null;
    setStartupSongs([]);
    setActiveCategory(nextCategory);
  }, [activeCategory, chipBarScrollY, location.key]);

  const focusActiveChip = useCallback(() => {
    const chip = chipBarRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    if (!chip) return;
    chip.focus({ preventScroll: true });
    // preventScroll also keeps the chip row still: the chip already shown may have been scrolled
    // out of the row since it was picked (CategoryChips only brings a newly picked chip into view).
    revealChipInRow(chip);
  }, []);

  // 「すべて表示」 leaves its button scrolled away: focus goes to the chip it selected, once that is the
  // active one. This effect comes after the one requesting the chip's first page, so the chip's
  // focus prefetch joins that request instead of starting it at background priority.
  const focusChipOnSelectRef = useRef(false);
  useEffect(() => {
    if (!focusChipOnSelectRef.current) return;
    focusChipOnSelectRef.current = false;
    focusActiveChip();
  }, [activeCategory, focusActiveChip]);

  useImperativeHandle(ref, () => ({
    showCategory(category) {
      // The chip bar goes up to the top bar even when the chip is already shown (the shelves
      // scroll away); the scroll is recorded for Back like any other.
      const feedTop = chipBarScrollY();
      if (feedTop !== null) window.scrollTo(0, feedTop);
      if (category === activeCategory) {
        focusActiveChip();
        return;
      }
      focusChipOnSelectRef.current = true;
      selectCategory(category);
    },
  }), [activeCategory, chipBarScrollY, focusActiveChip, selectCategory]);

  // 「最近聴いたP」 needs listening history; without it the chip would only repeat 人気.
  const visibleCategories = useMemo(() => {
    // おすすめ is a key: the same Japanese is translated differently elsewhere.
    const labels: Record<HomeCategoryId, string> = {
      recommended: t('categoryRecommended'),
      ranking: ts('ランキング'),
      popular: ts('人気'),
      pace: ts('伸びている曲'),
      trending: ts('急上昇'),
      recent: ts('新着'),
      deep: ts('隠れた名曲'),
      history_based: ts('最近聴いたP'),
      favorite_producers: ts('フォロー中'),
    };
    return CATEGORIES
      .filter(chip => chip.id !== 'history_based' || recentProducerIds.length > 0 || activeCategory === 'history_based')
      .map(chip => ({ ...chip, label: labels[asHomeCategoryId(chip.id)] }));
  }, [activeCategory, recentProducerIds.length, t, ts]);

  const relaxedConditions = discoveryResult.relaxedConditions;
  const relaxationDetail = getDiscoveryRelaxationMessage(relaxedConditions, language);

  const emptyState = loadError ? (
    <EmptyState icon={<ErrorIcon />} title={ts('読み込めませんでした')} action={{ label: ts('再試行'), onClick: retryFeed }} />
  ) : activeCategory === 'favorite_producers' && favoriteProducers.length === 0 ? (
    <EmptyState
      icon={<PersonStarIcon />}
      title={ts('フォロー中のPはまだいません')}
      action={{ label: ts('おすすめを見る'), onClick: () => selectCategory('recommended') }}
    />
  ) : isDiscoveryFilterActive(globalFilterSettings) ? (
    <EmptyState
      icon={<MusicNoteIcon />}
      title={t('noSongsMatchFilters')}
      action={{ label: ts('フィルターを変更'), onClick: () => openSettings('filter') }}
    />
  ) : undefined;

  return (
    // A click that opens a song also records where the feed was (for Back). Below the shelves the feed
    // is at least a screen tall, so its chip bar can always go up to the top bar (すべて表示, a chip
    // switch) even while a list loads or is short on a tall screen.
    <div
      ref={feedRootRef}
      className={belowShelves
        ? 'min-h-[calc(100dvh_-_var(--header-height,56px)_-_var(--selection-bar-height,0px))] w-full px-3 pb-6 sm:px-4 lg:px-6'
        : 'w-full px-3 pb-6 sm:px-4 lg:px-6'}
      onClickCapture={recordScrollPosition}
    >
      <div ref={chipBarRef} className="sticky top-[calc(var(--header-height,56px)_+_var(--selection-bar-height,0px))] z-[var(--z-sticky,20)] -mx-3 bg-yt-bg px-3 py-3 sm:-mx-4 sm:px-4 lg:-mx-6 lg:px-6">
        <CategoryChips
          chips={visibleCategories}
          activeChip={activeCategory}
          onPrefetch={(id) => {
            if (id === 'recommended' || !CATEGORIES.some(category => category.id === id)) return;
            void loadPrefetchableHomeSongs(asHomeCategoryId(id) as PrefetchableHomeCategoryId, 0, 'background');
          }}
          onSelect={selectCategory}
        />
      </div>

      {/* Keep the chip bar at the feed's top so category changes return to the same scroll position. */}
      {intro}

      {activeCategory === 'favorite_producers' && favoriteProducers.length > 0 && (
        <Link to="/favorite-producers" className="my-3 inline-flex min-h-10 items-center text-sm font-medium text-yt-text no-underline hover:underline">
          {ts('フォロー中の新曲を見る')}
          <UncheckedReleaseBadge className="ml-2" />
        </Link>
      )}

      {relaxationDetail && (
        <div className="mb-3 flex min-h-8 flex-wrap items-center gap-x-1 text-xs leading-4 text-yt-text-secondary">
          <span>{getDiscoveryRelaxationShortLabel(language)}</span>
          <InfoTip label={ts('詳細')}>{relaxationDetail}</InfoTip>
          <Button variant="text" size="sm" onClick={() => openSettings('filter')}>
            {ts('設定')}
          </Button>
        </div>
      )}

      <div className={relaxationDetail ? undefined : 'mt-3'} aria-busy={loading}>
        <VideoGrid
          songs={displaySongs}
          loading={homeLoading}
          visibilityIntent="discovery"
          emptyState={emptyState}
          showRanks={RANKED_CATEGORIES.has(activeCategory)}
          recommendationReasons={activeCategory === 'recommended' || activeCategory === 'ranking' || activeCategory === 'trending'
            ? recommendationReasons
            : undefined}
          alwaysShowReasons={activeCategory === 'ranking'}
          exposureSurface={activeCategory === 'recommended' ? 'home-recommended' : 'home-discovery'}
          square={belowShelves}
        />
      </div>

      <div ref={sentinelRef} className="mt-6 flex min-h-8 items-center justify-center text-yt-text-secondary">
        {loading && displaySongs.length > 0 && (
          <div role="status" className="flex items-center gap-2 py-4 text-sm">
            <SpinnerIcon />{ts('曲を読み込み中…')}
          </div>
        )}
        {loadError && !loading && displaySongs.length > 0 && (
          <InlineNotice tone="error" className="w-full max-w-md" action={{ label: ts('再試行'), onClick: retryFeed }}>
            {ts('読み込めませんでした')}
          </InlineNotice>
        )}
      </div>
    </div>
  );
}
