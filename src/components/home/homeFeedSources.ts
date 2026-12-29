import {
  filterDiscoveryEligibleSongs,
  getAudioSimilarSongs,
  getHomeFeed,
  getRecommendedSongs,
  getTrendingSongs,
} from '../../api/vocadb';
import type { FavoriteProducer } from '../../stores/favoriteProducerStore';
import type { GlobalFilterSettings } from '../../stores/globalFilterStore';
import type { HistoryEntry } from '../../stores/historyStore';
import type { ImplicitSongFeedback } from '../../stores/implicitFeedbackStore';
import { useRecommendationDebugStore } from '../../stores/recommendationDebugStore';
import { useRecommendationExposureStore } from '../../stores/recommendationExposureStore';
import { searchSongsBackend } from '../../stores/searchStore';
import type { Playlist, Song } from '../../types/vocadb';
import {
  homeRecommendationPools,
  rerankHomeRecommendationsPreferringUnseen,
} from '../../utils/homeRecommendationPools';
import { selectRotatingWindow } from '../../utils/pageWindow';
import { getProgressiveWindow } from '../../utils/progressiveWindow';
import { interleaveUniqueSongs } from '../../utils/recentProducers';
import { getPlaylistSongs, rankKnownSongs, uniqueSongsById } from '../../utils/recommendationScoring';
import { fetchRecommendationWindow, RECOMMENDATION_WINDOW } from '../../utils/recommendationWindow';
import {
  APPEND_HOME_PAGE_SIZE,
  FIRST_HOME_PAGE_SIZE,
  MAX_FAVORITE_PRODUCER_REQUESTS,
  PAGE_SIZE,
  selectHomeSeedIds,
  settleWithin,
  type FeedVariation,
  type PrefetchableHomeCategoryId,
} from './homeFeedModel';

/**
 * The Home feed's sources, one page at a time: おすすめ mixes personal recommendations with popular
 * and followed-producer songs, and each other chip reads one ranking or search.
 */

export interface RecommendedHomePageInput {
  pageNum: number;
  currentSong: Song | null;
  entries: HistoryEntry[];
  favoriteProducers: FavoriteProducer[];
  playlists: Playlist[];
  ratings: Record<string, number>;
  implicitFeedback: Record<string, ImplicitSongFeedback>;
  /** Songs the earlier pages already showed. */
  sourceSongIds: ReadonlySet<number>;
  /** Read after the requests settle, as the feed's variation may change meanwhile. */
  variation: () => FeedVariation;
  /** The last songs on screen, for sequential diversity. */
  recentSongs: Song[];
}

export interface RecommendedHomePage {
  items: Song[];
  reasons: Record<number, string>;
  hasMore: boolean;
}

export async function fetchRecommendedHomePage({
  pageNum,
  currentSong,
  entries,
  favoriteProducers,
  playlists,
  ratings,
  implicitFeedback,
  sourceSongIds,
  variation,
  recentSongs,
}: RecommendedHomePageInput): Promise<RecommendedHomePage> {
  const { start, count } = getProgressiveWindow(pageNum, FIRST_HOME_PAGE_SIZE, APPEND_HOME_PAGE_SIZE);
  const excludeIds = new Set<number>();
  if (currentSong?.id) excludeIds.add(currentSong.id);
  sourceSongIds.forEach(id => excludeIds.add(id));

  const favoriteProducerWindow = selectRotatingWindow(
    favoriteProducers,
    pageNum,
    2,
  );
  // Popular and favourite-producer pages depend on nothing personal: they start right away,
  // alongside the eligibility check and the recommendations below.
  const favoritePromise = Promise.all(favoriteProducerWindow.map(producer =>
    searchSongsBackend({
      artistIds: [producer.id],
      sort: 'FavoritedTimes',
      sortOrder: 'desc',
      start,
      maxResults: count,
      discoveryOnly: true,
      compactCards: true,
      includeTotal: false,
    })
      .then(result => result.items)
      .catch(() => [] as Song[]),
  ));
  const popularPromise = searchSongsBackend({
    sort: 'FavoritedTimes',
    sortOrder: 'desc',
    maxResults: count,
    start,
    discoveryOnly: true,
    compactCards: true,
    includeTotal: false,
  });

  const localPlaylistSongs = getPlaylistSongs(playlists);
  const knownCandidates = uniqueSongsById([
    ...entries.map(entry => entry.song),
    ...localPlaylistSongs,
  ]);
  // The first page asks the server for eligibility, seeds and their recommendation windows in
  // one round trip; it primes the caches the calls below read. Seeds are proposed in the same
  // order as the selection below, so the server's first eligible ones are the same songs.
  const rankedCandidates = pageNum === 0
    ? rankKnownSongs(entries, localPlaylistSongs, ratings, new Set(currentSong ? [currentSong.id] : []), implicitFeedback)
    : [];
  const homeFeed = pageNum === 0
    ? await getHomeFeed({
        // The songs lately played, rated or saved first: a very large library does not fit whole.
        knownIds: [...new Set([...rankedCandidates.map(item => item.song.id), ...knownCandidates.map(song => song.id)])],
        seedCandidates: selectHomeSeedIds(
          rankedCandidates,
          entries,
          currentSong,
          ratings,
          implicitFeedback,
          new Set(localPlaylistSongs.map(song => song.id)),
          { preference: 6, recentWindow: 8, recent: 4 },
        ),
        window: RECOMMENDATION_WINDOW,
      })
    : null;
  const eligibleKnownSongs = await filterDiscoveryEligibleSongs(knownCandidates);
  const eligibleKnownIds = new Set(eligibleKnownSongs.map(song => song.id));
  const eligibleEntries = entries.filter(entry => eligibleKnownIds.has(entry.song.id));
  const eligiblePlaylists = playlists.map(playlist => ({
    ...playlist,
    songs: playlist.songs.filter(song => eligibleKnownIds.has(song.id)),
  }));
  const playlistSongs = getPlaylistSongs(eligiblePlaylists);
  const playlistSongIds = new Set(playlistSongs.map(song => song.id));
  const rankedKnown = rankKnownSongs(
    eligibleEntries,
    playlistSongs,
    ratings,
    new Set(currentSong ? [currentSong.id] : []),
    implicitFeedback,
  );
  const knownSongs = rankedKnown.map(item => item.song).filter(song => !excludeIds.has(song.id));

  const seedIds = selectHomeSeedIds([], eligibleEntries, currentSong, ratings, implicitFeedback, playlistSongIds, { preference: 0, recentWindow: 5, recent: 2 });
  const preferenceSeedIds = selectHomeSeedIds(rankedKnown, [], null, ratings, implicitFeedback, playlistSongIds, { preference: 3, recentWindow: 0, recent: 0 });

  const discoverySeedIds = homeFeed?.seeds ?? [...new Set([...preferenceSeedIds, ...seedIds])].slice(0, 2);
  const audioSeedIds = discoverySeedIds.slice(0, 1);

  // Use personal discovery on the first page as well. Each source advances
  // by the same window it actually requests, rather than skipping 24/36 hits
  // after fetching only eight.
  const optionalSources = Promise.all([
        Promise.all(discoverySeedIds.map(seedId =>
          settleWithin(fetchRecommendationWindow(window => getRecommendedSongs(seedId, window.count, 0.0, ratings, window.start), start, count))
        )),
        Promise.all(audioSeedIds.map(seedId =>
          settleWithin(fetchRecommendationWindow(window => getAudioSimilarSongs(seedId, window.count, window.start), start, count))
        )),
        favoritePromise,
      ]);
  const [popularOutcome, optionalResults] = await Promise.all([
    popularPromise.then(result => ({ result, error: null as unknown }), error => ({ result: null, error })),
    optionalSources,
  ]);
  const popularSongs = popularOutcome.result?.items ?? [];
  const [seedResults, audioResults, favoriteResults] = optionalResults;
  const hybridCandidates = uniqueSongsById([
    ...favoriteResults.flat(),
    ...seedResults.flat(),
  ]);
  const audioCandidates = uniqueSongsById(audioResults.flat());
  const eligibleDiscoverySongs = await filterDiscoveryEligibleSongs(uniqueSongsById([
    ...hybridCandidates,
    ...audioCandidates,
  ]));
  const eligibleDiscoveryIds = new Set(eligibleDiscoverySongs.map(song => song.id));

  if (popularOutcome.error && eligibleDiscoverySongs.length === 0) throw popularOutcome.error;
  // Ratings are seeds and supporting evidence, not an entire page of saved
  // five-star songs. Keep room for unheard candidates throughout the feed.
  const knownIds = new Set([
    ...entries.map(entry => entry.song.id), ...playlistSongIds,
    ...Object.keys(ratings).map(Number), ...Object.keys(implicitFeedback).map(Number),
  ]);
  const detailed = rerankHomeRecommendationsPreferringUnseen(homeRecommendationPools(
    knownSongs,
    hybridCandidates.filter(song => eligibleDiscoveryIds.has(song.id)),
    audioCandidates.filter(song => eligibleDiscoveryIds.has(song.id)),
    popularSongs, knownIds, count,
  ), {
    total: count,
    historyEntries: eligibleEntries,
    playlists: eligiblePlaylists,
    ratings,
    implicitFeedback,
    excludeIds,
    rankingSeed: variation().seed,
    explorationStrength: 0.055,
    exposureEntries: useRecommendationExposureStore.getState().entries,
    favoriteProducerIds: new Set(favoriteProducers.map(producer => producer.id)),
    recentSongs,
  }, variation().recentlyShown);
  const mixed = detailed.ranked;
  const result = mixed.map(item => item.song);
  useRecommendationDebugStore.getState().recordSnapshot({
    id: `${Date.now()}-home-${pageNum}`,
    surface: 'home',
    generatedAt: Date.now(),
    rankingSeed: variation().seed,
    seedSongIds: [...seedIds, ...preferenceSeedIds],
    familiarityBias: 0,
    candidateCount: detailed.trace.length,
    selectedCount: detailed.ranked.length,
    trace: detailed.trace,
  });
  return {
    items: result,
    reasons: Object.fromEntries(mixed.map(item => [item.song.id, item.reason])),
    hasMore: popularSongs.length >= count
      || optionalResults.some(results => results.some(items => items.length >= count))
      || knownSongs.length > Math.max(1, Math.floor(count / 2)),
  };
}

export interface CategoryHomePageInput {
  entries: HistoryEntry[];
  favoriteProducers: FavoriteProducer[];
  globalFilterSettings: GlobalFilterSettings;
  recentProducerIds: number[];
}

export async function fetchCategoryHomePage(
  category: PrefetchableHomeCategoryId,
  pageNum: number,
  priority: 'foreground' | 'background',
  { entries, favoriteProducers, globalFilterSettings, recentProducerIds }: CategoryHomePageInput,
): Promise<Song[]> {
  const { start, count } = getProgressiveWindow(pageNum, FIRST_HOME_PAGE_SIZE, APPEND_HOME_PAGE_SIZE);
  switch (category) {
    case 'ranking':
      return getTrendingSongs(7, count, start, 'weekly', 0, globalFilterSettings, priority);
    case 'popular':
      return getTrendingSongs(30, count, start, 'alltime', 0, globalFilterSettings, priority);
    case 'pace':
      return getTrendingSongs(30, count, start, 'pace', 0, globalFilterSettings, priority);
    case 'trending':
      return getTrendingSongs(7, count, start, 'surge', 0, globalFilterSettings, priority);
    case 'recent':
      return getTrendingSongs(30, count, start, 'recent', 0, globalFilterSettings, priority);
    case 'deep':
      // The API's canonical seed-0 pool is kept hot with the other Home
      // feeds. Client-side exposure reranking below still varies its order
      // per page view, without making a new SQL/cache variant block the tab.
      return getTrendingSongs(30, count, start, 'deep', 0, globalFilterSettings, priority);
    case 'history_based': {
      const recentSongIds = new Set(entries.slice(0, 50).map(entry => entry.song.id));
      if (recentProducerIds.length > 0) {
        const producerWindow = selectRotatingWindow(recentProducerIds, pageNum, 4);
        const producerResults = await Promise.all(producerWindow.map(producerId =>
          searchSongsBackend({
            anyArtistIds: [producerId],
            sort: 'FavoritedTimes',
            sortOrder: 'desc',
            maxResults: Math.min(12, count),
            start,
            discoveryOnly: true,
            compactCards: true,
            includeTotal: false,
            priority,
          }).then(searchResult => searchResult.items).catch(() => [] as Song[]),
        ));
        const interleaved = interleaveUniqueSongs(producerResults, recentSongIds, PAGE_SIZE);
        if (interleaved.length > 0) return interleaved;
      }

      const fallback = await searchSongsBackend({
        sort: 'FavoritedTimes',
        sortOrder: 'desc',
        maxResults: count,
        start,
        discoveryOnly: true,
        compactCards: true,
        includeTotal: false,
        priority,
      });
      return fallback.items;
    }
    case 'favorite_producers': {
      if (favoriteProducers.length === 0) return [];
      const favoriteProducerWindow = selectRotatingWindow(
        favoriteProducers,
        pageNum,
        MAX_FAVORITE_PRODUCER_REQUESTS,
      );
      const producerResults = await Promise.all(favoriteProducerWindow.map(producer =>
        searchSongsBackend({
          artistIds: [producer.id],
          sort: 'FavoritedTimes',
          sortOrder: 'desc',
          start,
          maxResults: Math.min(12, count),
          discoveryOnly: true,
          compactCards: true,
          includeTotal: false,
          priority,
        }).then(result => result.items).catch(() => [] as Song[]),
      ));
      return uniqueSongsById(producerResults.flat()).slice(0, count);
    }
  }
}
