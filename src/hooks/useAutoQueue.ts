import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  getDiscoveryEligibleSongIds,
  getMultiRecommendedSongs,
  getSongsByProducer,
  getSongsByProducerFromBackend,
  getSimilarSongs,
  attachExternalViews,
} from '../api/vocadb';
import type { Song } from '../types/vocadb';
import type { HistoryEntry } from '../stores/historyStore';
import { useHistoryStore } from '../stores/historyStore';
import type { ImplicitSongFeedback } from '../stores/implicitFeedbackStore';
import {
  buildPlaylistSongSet,
  getProducerIds,
  getPlaylistSongs,
  rankKnownSongs,
} from '../utils/recommendationScoring';
import {
  AUTO_QUEUE_BACKGROUND_PREFILL_DELAY_MS,
  createAutoQueuePlan,
  type AutoQueueAdaptation,
} from '../utils/autoQueuePolicy';
import { rerankMixCandidates } from '../utils/mixScoring';
import { buildUserTasteProfile, type TasteSeed } from '../services/userTasteProfile';
import { useAutoPlaySessionStore } from '../stores/autoPlaySessionStore';
import { useAutoQueueDecisionStore } from '../stores/autoQueueDecisionStore';
import { useQueueRecommendationStore } from '../stores/queueRecommendationStore';
import { useAutoQueueStatusStore } from '../stores/autoQueueStatusStore';
import { useAutoQueueBanditStore } from '../stores/autoQueueBanditStore';
import { adjustFamiliarityBiasForStrategy } from '../utils/strategyBandit';
import type { AutoQueueDecision, AutoQueueStatus, AutoQueueStrategyArm, QueueRecommendation } from '../types/autoplay';
import { useRecommendationDebugStore } from '../stores/recommendationDebugStore';
import { createRankingSeed } from '../utils/rankingRandomization';
import { useRecommendationExposureStore } from '../stores/recommendationExposureStore';
import { useGlobalFilterStore, type GlobalFilterSettings } from '../stores/globalFilterStore';
import { useFavoriteProducerStore } from '../stores/favoriteProducerStore';
import {
  applyDiscoveryFilterWithRelaxation,
  requiresExternalViewCounts,
  type DiscoveryFilterResult,
} from '../utils/globalFilters';
import { useHiddenSongStore } from '../stores/hiddenSongStore';
import type { PlaybackAppendExpectation, QueueContinuation } from '../stores/playerStore';
import { nextSoundMapQueueSongs, rememberSoundMapQueueSongs } from '../services/soundMapQueue';
import { nextGroupSoundMapQueueSongs, rememberGroupSoundMapQueueSongs } from '../services/groupSoundMapQueue';
import { getRatedRediscoverySong, insertRatedRediscovery, REDISCOVERY_REASON } from '../services/ratedRediscovery';

interface UseAutoQueueArgs {
  currentSong: Song | null;
  playbackSequence: number;
  rootSeed: Song | null;
  /** Set: the queue goes on with these songs instead of the usual recommendations. */
  queueContinuation?: QueueContinuation | null;
  queue: Song[];
  queueIndex: number;
  historyEntries: HistoryEntry[];
  ratings: Record<string, number>;
  playlists: { songs: Song[] }[];
  implicitFeedback: Record<string, ImplicitSongFeedback>;
  autoPlayedCount: number;
  adaptation: AutoQueueAdaptation;
  addManyToQueue: (
    songs: Song[],
    source: 'auto',
    expectedPlayback: PlaybackAppendExpectation,
  ) => boolean;
}

/** Candidate generation only enforces hard exclusions. Personalisation and
 * diversity are applied once by the shared recommendation reranker. */
function filterCandidatePool(
  candidates: Song[],
  lastPlayedAtBySongId: ReadonlyMap<number, number>,
  existingIds: Set<number>,
  settings: GlobalFilterSettings,
  ratings: Record<string, number>,
  minimumCount: number,
): DiscoveryFilterResult {
  const uniqueCandidates = candidates
    .filter(song => !existingIds.has(song.id))
    .filter((song, index, songs) => songs.findIndex(candidate => candidate.id === song.id) === index);

  return applyDiscoveryFilterWithRelaxation(uniqueCandidates, {
    settings,
    ratings,
    lastPlayedAtBySongId,
  }, minimumCount);
}

async function fetchCandidates(
  currentSong: Song,
  rootSeed: Song | null,
  tasteSeeds: TasteSeed[],
  excludeSongIds: number[],
): Promise<Song[]> {
  const seeds = buildRecommendationSeeds(currentSong, rootSeed, tasteSeeds);
  const candidates: Song[] = [];
  const seen = new Set<number>(excludeSongIds);
  const pageSize = 60;
  const maxPages = 3;

  for (let page = 0; page < maxPages && candidates.length < pageSize; page += 1) {
    const batch = await getMultiRecommendedSongs(seeds, pageSize, excludeSongIds, page * pageSize);
    let added = 0;
    for (const song of batch) {
      if (seen.has(song.id)) continue;
      seen.add(song.id);
      candidates.push(song);
      added += 1;
    }
    if (batch.length < pageSize || added === 0) break;
  }
  return candidates.slice(0, pageSize);
}

interface RecommendationSeed {
  songId: number;
  weight: number;
}

function buildRecommendationSeeds(currentSong: Song, rootSeed: Song | null, tasteSeeds: TasteSeed[]): RecommendationSeed[] {
  const byId = new Map<number, number>();
  const add = (songId: number, weight: number) => {
    byId.set(songId, Math.max(weight, byId.get(songId) ?? 0));
  };
  add(rootSeed?.id ?? currentSong.id, 1);
  add(currentSong.id, 0.68);
  for (const seed of tasteSeeds) add(seed.song.id, seed.weight * (seed.kind === 'shortTerm' ? 0.46 : 0.36));
  return [...byId.entries()]
    .map(([songId, weight]) => ({ songId, weight }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 4);
}

function buildRecommendationMetadata(
  songs: Song[],
  knownIds: Set<number>,
  playlistSongIds: Set<number>,
  tasteProfile: { longTerm: TasteSeed[]; shortTerm: TasteSeed[] },
  rootSeed: Song | null,
  currentSong: Song,
  stage: 'early' | 'middle' | 'late',
  familiarityBias: number,
  queueLength: number,
  recentSkipRate: number,
  strategyArm: AutoQueueStrategyArm,
  rediscoveryId?: number,
): { queueRecommendations: Array<QueueRecommendation & { songId: number }>; decisions: AutoQueueDecision[] } {
  const now = Date.now();
  const sessionId = useAutoPlaySessionStore.getState().session?.id ?? null;
  const seedSongIds = [
    rootSeed?.id ?? currentSong.id,
    currentSong.id,
    ...tasteProfile.longTerm.map(seed => seed.song.id),
    ...tasteProfile.shortTerm.map(seed => seed.song.id),
  ].filter((id, index, ids) => ids.indexOf(id) === index);

  const queueRecommendations = songs.map(song => {
    const familiarity = knownIds.has(song.id) ? 'known' as const : 'unknown' as const;
    const isPlaylistSong = playlistSongIds.has(song.id);
    const reasonCode = song.id === rediscoveryId ? 'rated_rediscovery' as const : familiarity === 'unknown'
      ? 'new_discovery' as const
      : isPlaylistSong ? 'playlist_familiar' as const : 'known_favorite' as const;
    const reasonText = song.id === rediscoveryId ? REDISCOVERY_REASON : familiarity === 'unknown'
      ? '長期・最近の好みに近い新規開拓曲'
      : isPlaylistSong ? 'プレイリストにある、聴き慣れた曲'
      : '履歴・評価をもとにした既知のおすすめ';
    return {
      songId: song.id,
      strategyVersion: 'continuous-root-near-v4',
      reasonCode,
      reasonText,
      seedSongIds,
      familiarity,
      generatedAt: now,
    };
  });
  return {
    queueRecommendations,
    decisions: queueRecommendations.map((recommendation, index) => ({
      ...recommendation,
      id: `${now}-${recommendation.songId}-${index}`,
      sessionId,
      queuePosition: queueLength + index,
      stage,
      familiarityBias,
      recentSkipRate,
      strategyArm,
    })),
  };
}

/**
 * Owns one refill request at a time. Dependency changes abort the result path
 * and increment the request generation so an old recommendation response can
 * never append songs for a different seed, mix mode, or queue state.
 */
export function useAutoQueue({
  currentSong,
  playbackSequence,
  rootSeed,
  queueContinuation = null,
  queue,
  queueIndex,
  historyEntries,
  ratings,
  playlists,
  implicitFeedback,
  autoPlayedCount,
  adaptation,
  addManyToQueue,
}: UseAutoQueueArgs): AutoQueueStatus {
  const [status, setStatus] = useState<AutoQueueStatus>('idle');
  const hasHydratedHistory = useHistoryStore(state => state.hasHydrated);
  const lastPlayedAtBySongId = useHistoryStore(state => state.lastPlayedAtBySongId);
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
  const favoriteProducers = useFavoriteProducerStore(state => state.producers);
  const hiddenSongs = useHiddenSongStore(state => state.hiddenSongs);
  const requestGenerationRef = useRef(0);
  const [backgroundPrefillSequence, setBackgroundPrefillSequence] = useState<number | null>(null);
  const { autoCompletedCount, autoSkippedCount, consecutiveSkips } = adaptation;

  // Each play waits for its own background prefill.
  const prefillPlay = `${currentSong?.id ?? ''}:${playbackSequence}`;
  const [prefillResetFor, setPrefillResetFor] = useState(prefillPlay);
  if (prefillResetFor !== prefillPlay) {
    setPrefillResetFor(prefillPlay);
    setBackgroundPrefillSequence(null);
  }

  useEffect(() => {
    if (
      currentSong?.id == null
      || (status !== 'ready' && status !== 'relaxed')
      || backgroundPrefillSequence === playbackSequence
    ) return;

    const sequence = playbackSequence;
    const timer = setTimeout(() => setBackgroundPrefillSequence(sequence), AUTO_QUEUE_BACKGROUND_PREFILL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [backgroundPrefillSequence, currentSong?.id, playbackSequence, status]);

  useEffect(() => {
    useAutoQueueStatusStore.getState().setStatus(status);
  }, [status]);

  useEffect(() => {
    if (!currentSong || !hasHydratedHistory) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the status follows the queue request this effect starts or skips
      setStatus('idle');
      return;
    }

    const remaining = queue.length - 1 - queueIndex;
    const queuePlan = createAutoQueuePlan(remaining, autoPlayedCount, {
      autoCompletedCount,
      autoSkippedCount,
      consecutiveSkips,
    }, {
      backgroundPrefillReady: backgroundPrefillSequence === playbackSequence,
      queueIndex,
    });
    if (!queuePlan) {
      setStatus('ready');
      return;
    }

    if (queueContinuation?.kind === 'soundMap' || queueContinuation?.kind === 'groupSoundMap') {
      // 曲調マップの「近くの曲」: keep the nearest order instead of switching to recommendations.
      const generation = ++requestGenerationRef.current;
      const controller = new AbortController();
      const excludeIds = new Set([
        ...queue.map(song => song.id),
        ...Object.keys(hiddenSongs).map(Number),
      ]);
      setStatus('fetching');
      void (async () => {
        try {
          const nextSongs = await (queueContinuation.kind === 'soundMap' ? nextSoundMapQueueSongs({
            originSongId: queueContinuation.originSongId,
            excludeIds,
            count: queuePlan.requestedCount,
            signal: controller.signal,
          }) : nextGroupSoundMapQueueSongs({ continuation: queueContinuation, excludeIds,
            count: queuePlan.requestedCount, signal: controller.signal }));
          if (controller.signal.aborted || generation !== requestGenerationRef.current) return;
          const continuationApplied = addManyToQueue(nextSongs, 'auto', {
            currentSongId: currentSong.id,
            playbackSequence,
          });
          if (!continuationApplied) return;
          if (queueContinuation.kind === 'soundMap') rememberSoundMapQueueSongs(queueContinuation.originSongId, nextSongs);
          else rememberGroupSoundMapQueueSongs(queueContinuation, nextSongs);
          setStatus(nextSongs.length === 0 ? 'exhausted' : 'ready');
        } catch {
          if (controller.signal.aborted || generation !== requestGenerationRef.current) return;
          setStatus('degraded');
        }
      })();
      return () => controller.abort();
    }

    const strategyArm = useAutoQueueBanditStore.getState().selectArm(
      useAutoQueueDecisionStore.getState().decisions.length,
    );
    const familiarityBias = adjustFamiliarityBiasForStrategy(queuePlan.familiarityBias, strategyArm);

    const generation = ++requestGenerationRef.current;
    const controller = new AbortController();
    const existingIds = new Set([
      ...queue.map(song => song.id),
      ...Object.keys(hiddenSongs).map(Number),
    ]);
    setStatus('fetching');

    void (async () => {
      try {
        const localPlaylistSongs = getPlaylistSongs(playlists);
        const eligibleKnownIds = await getDiscoveryEligibleSongIds([
          ...historyEntries.map(entry => entry.song.id),
          ...localPlaylistSongs.map(song => song.id),
        ], controller.signal);
        if (controller.signal.aborted || generation !== requestGenerationRef.current) return;

        const eligibleHistoryEntries = historyEntries
          .filter(entry => eligibleKnownIds.has(entry.song.id));
        const eligiblePlaylists = playlists.map(playlist => ({
          ...playlist,
          songs: playlist.songs.filter(song => eligibleKnownIds.has(song.id)),
        }));
        const playlistSongIds = buildPlaylistSongSet(eligiblePlaylists);
        const playlistSongs = getPlaylistSongs(eligiblePlaylists);
        const tasteProfile = buildUserTasteProfile(
          eligibleHistoryEntries,
          eligiblePlaylists,
          ratings,
          implicitFeedback,
        );
        const anchorSong = rootSeed ?? currentSong;
        const anchorProducerIds = getProducerIds(anchorSong);
        const [
          candidates,
          rootVectorCandidates,
          rootProducerCandidates,
          favoriteCandidateGroups,
          rediscoverySong,
        ] = await Promise.all([
          fetchCandidates(
            currentSong,
            rootSeed,
            [...tasteProfile.longTerm, ...tasteProfile.shortTerm],
            [...existingIds],
          ),
          // 100 neighbours (the API maximum): familiar songs join the mix only from this list
          // or the root's producer, so a wider list lets more of them qualify.
          getSimilarSongs(anchorSong.id, 100, 0).catch(() => [] as Song[]),
          getSongsByProducerFromBackend(anchorSong.id, anchorProducerIds, 40, 0)
            .catch(() => [] as Song[]),
          Promise.all(favoriteProducers.map(producer =>
            getSongsByProducer([producer.id], 0, 20, 0)
              .then(result => result.items)
              .catch(() => [] as Song[]),
          )),
          getRatedRediscoverySong({
            ratings,
            lastPlayedAtBySongId: useHistoryStore.getState().lastPlayedAtBySongId,
            excludeIds: existingIds,
            settings: globalFilterSettings,
            requestedCount: queuePlan.requestedCount,
            signal: controller.signal,
          }),
        ]);
        if (controller.signal.aborted || generation !== requestGenerationRef.current) return;

        setStatus('reranking');
        const favoriteCandidates = favoriteCandidateGroups.flat();
        const candidatePool = [
          ...candidates,
          ...rootVectorCandidates,
          ...rootProducerCandidates,
          ...favoriteCandidates,
        ];
        const eligibleCandidateIds = await getDiscoveryEligibleSongIds(
          candidatePool.map(song => song.id),
          controller.signal,
        );
        if (controller.signal.aborted || generation !== requestGenerationRef.current) return;
        const authoritativeCandidatePool = candidatePool
          .filter(song => eligibleCandidateIds.has(song.id));
        // Mix discovery always uses public popularity as a bounded confidence
        // hint, so attach view counts even when no explicit view filter is on.
        const enrichedCandidates = await attachExternalViews(authoritativeCandidatePool);
        const filteredCandidates = filterCandidatePool(
          enrichedCandidates,
          useHistoryStore.getState().lastPlayedAtBySongId,
          existingIds,
          globalFilterSettings,
          ratings,
          queuePlan.requestedCount,
        );
        const knownCandidateSongs = rankKnownSongs(
          eligibleHistoryEntries,
          playlistSongs,
          ratings,
          existingIds,
          implicitFeedback,
        ).map(item => item.song);
        const knownCandidates = applyDiscoveryFilterWithRelaxation(
          requiresExternalViewCounts(globalFilterSettings)
            ? await attachExternalViews(knownCandidateSongs)
            : knownCandidateSongs,
          {
          settings: globalFilterSettings,
          ratings,
          lastPlayedAtBySongId: useHistoryStore.getState().lastPlayedAtBySongId,
          },
          queuePlan.requestedCount,
        );
        const relaxedConditions = [...new Set([
          ...filteredCandidates.relaxedConditions,
          ...knownCandidates.relaxedConditions,
        ])];
        const knownIds = new Set<number>([
          ...eligibleHistoryEntries.map(entry => entry.song.id),
          ...playlistSongs.map(song => song.id),
          ...Object.keys(ratings).map(Number),
          ...Object.keys(implicitFeedback).map(Number),
        ]);
        const filteredById = new Map(filteredCandidates.items.map(song => [song.id, song]));
        const orderedFilteredSongs = (songs: Song[]): Song[] => {
          const seen = new Set<number>();
          return songs.flatMap(song => {
            if (seen.has(song.id)) return [];
            seen.add(song.id);
            const filtered = filteredById.get(song.id);
            return filtered ? [filtered] : [];
          });
        };
        const rankingSeed = createRankingSeed();
        const detailed = rerankMixCandidates({
          known: knownCandidates.items,
          rediscovery: rediscoverySong,
          hybrid: orderedFilteredSongs([...candidates, ...favoriteCandidates]),
          rootVector: orderedFilteredSongs(rootVectorCandidates),
          rootProducer: orderedFilteredSongs(rootProducerCandidates),
        }, {
          total: queuePlan.requestedCount,
          historyEntries: eligibleHistoryEntries,
          playlists: eligiblePlaylists,
          ratings,
          implicitFeedback,
          excludeIds: existingIds,
          recentSongs: queue.slice(Math.max(0, queueIndex - 4), queueIndex + 1),
          familiarityBias,
          rankingSeed,
          explorationStrength: 0.05,
          exposureEntries: useRecommendationExposureStore.getState().entries,
          favoriteProducerIds: new Set(favoriteProducers.map(producer => producer.id)),
          rootSeed: anchorSong,
          mixProgress: queuePlan.mixProgress,
        });
        const nextSongs = insertRatedRediscovery(
          detailed.ranked.map(item => item.song), rediscoverySong, queuePlan.requestedCount,
        );
        const selectedRanks = new Map(nextSongs.map((song, index) => [song.id, index + 1]));
        const trace = detailed.trace.map(item => ({
          ...item,
          selectedRank: selectedRanks.get(item.songId) ?? null,
          status: selectedRanks.has(item.songId) ? 'selected' as const : 'not_selected' as const,
          reason: item.songId === rediscoverySong?.id ? REDISCOVERY_REASON : item.reason,
        }));
        if (controller.signal.aborted || generation !== requestGenerationRef.current) return;

        const appendApplied = addManyToQueue(nextSongs, 'auto', {
          currentSongId: currentSong.id,
          playbackSequence,
        });
        if (!appendApplied) return;
        if (nextSongs.length === 0) {
          setStatus('exhausted');
          return;
        }
        useRecommendationDebugStore.getState().recordSnapshot({
          id: `${Date.now()}-autoplay-${generation}`,
          surface: 'autoplay',
          generatedAt: Date.now(),
          rankingSeed,
          seedSongIds: buildRecommendationSeeds(currentSong, rootSeed, [...tasteProfile.longTerm, ...tasteProfile.shortTerm]).map(seed => seed.songId),
          strategy: `continuous/${queuePlan.stage}`,
          familiarityBias,
          candidateCount: detailed.trace.length,
          selectedCount: nextSongs.length,
          trace,
        });
        const outcomes = autoCompletedCount + autoSkippedCount;
        const recentSkipRate = outcomes > 0 ? autoSkippedCount / outcomes : 0;
        const metadata = buildRecommendationMetadata(
          nextSongs,
          knownIds,
          playlistSongIds,
          tasteProfile,
          rootSeed,
          currentSong,
          queuePlan.stage,
          familiarityBias,
          queue.length,
          recentSkipRate,
          strategyArm,
          rediscoverySong?.id,
        );
        useQueueRecommendationStore.getState().recordRecommendations(metadata.queueRecommendations);
        useAutoQueueDecisionStore.getState().recordDecisions(metadata.decisions);
        setStatus(relaxedConditions.length > 0 ? 'relaxed' : 'ready');
      } catch {
        if (controller.signal.aborted || generation !== requestGenerationRef.current) return;
        setStatus('degraded');
      }
    })();

    return () => controller.abort();
  }, [
    addManyToQueue,
    autoCompletedCount,
    autoSkippedCount,
    consecutiveSkips,
    autoPlayedCount,
    backgroundPrefillSequence,
    currentSong,
    playbackSequence,
    historyEntries,
    hasHydratedHistory,
    lastPlayedAtBySongId,
    implicitFeedback,
    playlists,
    queue,
    queueIndex,
    queueContinuation,
    ratings,
    rootSeed,
    globalFilterSettings,
    favoriteProducers,
    hiddenSongs,
  ]);

  return status;
}
