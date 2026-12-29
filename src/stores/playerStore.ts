/**
 * Player Store - 再生状態のグローバル管理
 * 
 * 曲の再生・停止・スキップ・キュー管理を担当。
 * YouTube/ニコニコの実際の制御は各プレイヤーコンポーネントが行い、
 * このストアは状態の「真実の情報源」として機能する。
 */

import { create } from 'zustand';
import type { Song, PV, PVService, PVType, PVPreference } from '../types/vocadb';
// The VocaDB client is only needed to restore a saved queue: it loads outside the initial JavaScript (DESIGN_SPEC §1-12).
const loadVocaDbApi = () => import('../api/vocadb');
import { dedupeQueueBySongId, ownLoopLength, shuffleQueue } from '../utils/queueUtils';
import { storage } from '../utils/storage';
import { useProgressStore } from './progressStore';
import { useAutoPlaySessionStore } from './autoPlaySessionStore';
import type { AutoPlaySession } from './autoPlaySessionStore';
import { isPlayablePV } from '../utils/playablePV';

type FailedPVMap = Record<string, Record<string, number>>;

// v2 intentionally ignores timeout failures written by the former hidden-tab
// YouTube startup path. They could incorrectly force a healthy official PV
// (for example コバルトメモリーズ) to NicoNico for 30 minutes.
const FAILED_PVS_KEY = 'failedPVsV2';
const PV_PREFERENCE_KEY = 'pvPreference';
const FAILED_PV_RETRY_MS = 30 * 60 * 1000;
const VOLUME_KEY = 'volume';
const LOOP_MODE_KEY = 'loopMode';
const PLAYER_QUEUE_KEY = 'playerQueue';
export const DEFAULT_VOLUME = 50;

// Startup restoration is asynchronous. Every intentional persistence change
// invalidates the snapshot being restored so a late response cannot resurrect
// a queue that the user closed, cleared, or replaced in the meantime.
let playerQueuePersistenceRevision = 0;

type LoopMode = 'none' | 'all' | 'one';
export type PlaybackSource = 'manual' | 'auto' | 'discovery';

/**
 * What autoplay adds to this queue instead of the usual recommendations. `soundMap`: the
 * 曲調マップ「近くの曲」 list goes on in nearest order from `originSongId` (services/soundMapQueue).
 * `groupSoundMap`: the whole catalogue's order around the original group on its selected axes.
 * Set only by setQueue's caller; any other new queue clears it.
 */
export type QueueContinuation = {
  kind: 'soundMap';
  originSongId: number;
} | {
  kind: 'groupSoundMap';
  songIds: number[];
  mapVersion: string;
  axisKey: string;
};

interface StoredPlayerQueue {
  songIds?: number[];
  queue?: Song[];
  queueIndex: number;
  currentSongId?: number | null;
  currentSong?: Song | null;
  queueSources?: PlaybackSource[];
  currentPlaybackSource?: PlaybackSource;
  queueTitle?: string;
  rootSeedId?: number | null;
  rootSeed?: Song | null;
  continuation?: QueueContinuation | null;
}

export function normalizeQueueContinuation(value: unknown): QueueContinuation | null {
  if (!value || typeof value !== 'object') return null;
  const { kind, originSongId, songIds, mapVersion, axisKey } = value as {
    kind?: string; originSongId?: number; songIds?: unknown; mapVersion?: unknown; axisKey?: unknown;
  };
  if (kind === 'groupSoundMap') {
    if (!Array.isArray(songIds) || songIds.length < 3 || songIds.length > 20
      || songIds.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(songIds).size !== songIds.length
      || typeof mapVersion !== 'string' || mapVersion.length === 0 || mapVersion.length > 200
      || typeof axisKey !== 'string' || !/^2:\d{1,4}:\d{1,4}$/.test(axisKey)) return null;
    const [, x, y] = axisKey.split(':').map(Number);
    return x < 1024 && y < 1024 && x !== y ? { kind, songIds: [...songIds], mapVersion, axisKey } : null;
  }
  return kind === 'soundMap' && Number.isSafeInteger(originSongId) && (originSongId ?? 0) > 0
    ? { kind, originSongId: originSongId! }
    : null;
}

export interface RemovedQueueItem {
  song: Song;
  source: PlaybackSource;
  index: number;
  queueTitle: string;
}

/** What プレイヤーを閉じる took away, so 元に戻す can bring it back (watchActions.closePlayerWithUndo). */
export interface ClosedPlayer {
  queue: Song[];
  queueIndex: number;
  queueSources: PlaybackSource[];
  queueTitle: string;
  originalQueue: Song[];
  shuffleEnabled: boolean;
  rootSeed: Song | null;
  queueContinuation?: QueueContinuation | null;
  currentSong: Song;
  currentPV: PV | null;
  currentPlaybackSource: PlaybackSource;
  /** 元に戻す continues this playback (the same history event) instead of starting a new one. */
  playbackSequence: number;
  isPlaying: boolean;
  progress: number;
  autoPlaySession: AutoPlaySession | null;
}

export interface PlaybackAppendExpectation {
  currentSongId: number;
  playbackSequence: number;
}

type AddManyToQueue = {
  (songs: Song[]): boolean;
  (songs: Song[], source: Exclude<PlaybackSource, 'auto'>): boolean;
  (songs: Song[], source: 'auto', expectedPlayback: PlaybackAppendExpectation): boolean;
};

const pvPriorities: Array<{ service: PVService; pvType: PVType }> = [
  { service: 'Youtube', pvType: 'Original' },
  { service: 'Youtube', pvType: 'Reprint' },
  { service: 'Youtube', pvType: 'Other' },
  { service: 'NicoNicoDouga', pvType: 'Original' },
  { service: 'NicoNicoDouga', pvType: 'Reprint' },
  { service: 'NicoNicoDouga', pvType: 'Other' },
  { service: 'SoundCloud', pvType: 'Original' },
  { service: 'SoundCloud', pvType: 'Reprint' },
  { service: 'SoundCloud', pvType: 'Other' },
  { service: 'Bilibili', pvType: 'Original' },
  { service: 'Bilibili', pvType: 'Reprint' },
  { service: 'Bilibili', pvType: 'Other' },
];

function getPVFailureKey(pv: PV): string {
  return `${pv.service}:${pv.pvId || pv.id}`;
}

function canStartPlayback(pv: PV, requested: boolean, allowHiddenPlayback = false): boolean {
  if (!requested) return false;
  if (typeof document === 'undefined' || document.visibilityState === 'visible') return true;
  // Niconico's iframe can start after a delayed load even after pause. Keep the
  // existing hidden-start behavior for other providers, while requiring the
  // explicit queue-continuation allowance for YouTube.
  if (pv.service === 'NicoNicoDouga') return false;
  return pv.service !== 'Youtube' || allowHiddenPlayback;
}

function getFailedPVMap(): FailedPVMap {
  const stored = storage.get<unknown>(FAILED_PVS_KEY);
  if (!stored || typeof stored !== 'object') return {};

  const normalized: FailedPVMap = {};
  for (const [songId, value] of Object.entries(stored as Record<string, unknown>)) {
    if (Array.isArray(value)) {
      // 旧形式は期限切れとして扱い、既存ユーザーを永続的にPVから遠ざけない。
      normalized[songId] = Object.fromEntries(value.filter(item => typeof item === 'string').map(key => [key, 0]));
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    const failures = Object.entries(value as Record<string, unknown>)
      .filter(([, failedAt]) => typeof failedAt === 'number' && Number.isFinite(failedAt))
      .map(([key, failedAt]) => [key, failedAt as number] as const);
    if (failures.length > 0) normalized[songId] = Object.fromEntries(failures);
  }
  return normalized;
}

function getFailedPVKeys(songId: number): Set<string> {
  const now = Date.now();
  const failures = getFailedPVMap()[String(songId)] ?? {};
  return new Set(Object.entries(failures)
    .filter(([, failedAt]) => now - failedAt < FAILED_PV_RETRY_MS)
    .map(([key]) => key));
}

function markPVFailed(songId: number, pv: PV): void {
  const songKey = String(songId);
  const failureKey = getPVFailureKey(pv);
  const failedMap = getFailedPVMap();
  const currentFailures = { ...(failedMap[songKey] ?? {}), [failureKey]: Date.now() };
  storage.set(FAILED_PVS_KEY, {
    ...failedMap,
    [songKey]: currentFailures,
  });
}

function clearPVFailure(songId: number, pv: PV): void {
  const songKey = String(songId);
  const failedMap = getFailedPVMap();
  const currentFailures = { ...(failedMap[songKey] ?? {}) };
  delete currentFailures[getPVFailureKey(pv)];
  if (Object.keys(currentFailures).length === 0) delete failedMap[songKey];
  else failedMap[songKey] = currentFailures;
  storage.set(FAILED_PVS_KEY, failedMap);
}

function getStoredPVPreference(): PVPreference {
  const stored = storage.get<PVPreference>(PV_PREFERENCE_KEY);
  return stored === 'Youtube' || stored === 'NicoNicoDouga' ? stored : 'auto';
}

function choosePVByPriority(pvs: PV[], preference: PVPreference = 'auto'): PV | null {
  if (preference === 'auto') {
    const serviceOrder: PVService[] = ['Youtube', 'NicoNicoDouga', 'SoundCloud', 'Bilibili'];
    const automaticPriorities: Array<{ service: PVService; pvType: PVType }> = [
      ...serviceOrder.map(service => ({ service, pvType: 'Original' as const })),
      ...serviceOrder.flatMap(service => [
        { service, pvType: 'Reprint' as const },
        { service, pvType: 'Other' as const },
      ]),
    ];
    for (const { service, pvType } of automaticPriorities) {
      const match = pvs.find(pv => pv.service === service && pv.pvType === pvType);
      if (match) return match;
    }
  }

  const preferredServices: PVService[] = preference === 'Youtube'
    ? ['Youtube', 'NicoNicoDouga', 'SoundCloud', 'Bilibili']
    : preference === 'NicoNicoDouga'
      ? ['NicoNicoDouga', 'Youtube', 'SoundCloud', 'Bilibili']
      : ['Youtube', 'NicoNicoDouga', 'SoundCloud', 'Bilibili'];
  for (const service of preferredServices) {
    for (const { pvType } of pvPriorities.filter(item => item.service === service)) {
      const match = pvs.find(pv => pv.service === service && pv.pvType === pvType);
      if (match) return match;
    }
  }

  for (const { service, pvType } of pvPriorities) {
    const match = pvs.find(pv => pv.service === service && pv.pvType === pvType);
    if (match) return match;
  }

  return pvs.find(isPlayablePV) || null;
}

function getEnabledPlayablePVs(song: Song): PV[] {
  return (song.pvs ?? []).filter(isPlayablePV);
}

function clampVolume(volume: number): number {
  return Math.max(0, Math.min(100, volume));
}

function getStoredLoopMode(): LoopMode {
  const stored = storage.get<LoopMode>(LOOP_MODE_KEY);
  return stored === 'all' || stored === 'one' ? stored : 'none';
}

function getStoredPlayerQueue(): StoredPlayerQueue | null {
  const stored = storage.get<StoredPlayerQueue>(PLAYER_QUEUE_KEY);
  if (!stored) return null;

  const legacyQueue = Array.isArray(stored.queue)
    ? stored.queue.filter((song): song is Song => !!song?.id)
    : undefined;
  const songIds = Array.isArray(stored.songIds)
    ? stored.songIds.filter((id): id is number => Number.isInteger(id))
    : legacyQueue?.map(song => song.id);
  if (!songIds || songIds.length === 0) return null;

  const queueLength = legacyQueue?.length ?? songIds.length;
  const queueIndex = Number.isInteger(stored.queueIndex) ? stored.queueIndex : -1;
  const normalizedIndex = queueIndex >= 0 && queueIndex < queueLength ? queueIndex : -1;
  const queueSources = normalizeQueueSources(queueLength, stored.queueSources);
  const currentSong = stored.currentSong ?? legacyQueue?.[normalizedIndex] ?? null;
  const currentPlaybackSource = stored.currentPlaybackSource === 'auto' || stored.currentPlaybackSource === 'discovery'
    ? stored.currentPlaybackSource
    : queueSources[normalizedIndex] ?? 'manual';
  return {
    songIds,
    queue: legacyQueue,
    queueIndex: normalizedIndex,
    currentSongId: stored.currentSongId ?? currentSong?.id ?? songIds[normalizedIndex] ?? null,
    currentSong,
    queueSources,
    currentPlaybackSource,
    queueTitle: typeof stored.queueTitle === 'string' && stored.queueTitle.trim()
      ? stored.queueTitle
      : 'ミックスリスト',
    rootSeed: stored.rootSeed,
    rootSeedId: Number.isInteger(stored.rootSeedId) && (stored.rootSeedId ?? 0) > 0
      ? stored.rootSeedId
      : null,
    continuation: normalizeQueueContinuation(stored.continuation),
  };
}

function normalizeQueueSources(queueLength: number, queueSources?: PlaybackSource[]): PlaybackSource[] {
  return Array.from(
    { length: queueLength },
    (_, index) => queueSources?.[index] === 'auto' || queueSources?.[index] === 'discovery'
      ? queueSources[index]
      : 'manual',
  );
}

function snapshotSong(song: Song): Song {
  // Only fields required to show and play the current song; full detail is fetched by WatchPage.
  return { ...song, artists: undefined, tags: undefined, pvs: song.pvs?.map(pv => ({ ...pv, description: undefined, author: '' })) };
}

let lastCachedQueue: Song[] | undefined;
// A cold queue keeps its complete ID list authoritative while only nearby cards
// are available. Navigation updates that snapshot without publishing a partial queue.
let restoringQueue: {
  stored: StoredPlayerQueue;
  snapshot: string | null;
  byId: Map<number, Song>;
  valid: () => boolean;
} | null = null;

function publishRestoringWindow(): void {
  const pending = restoringQueue;
  if (!pending?.valid()) return;
  const ids = pending.stored.songIds!;
  const queueIndex = usePlayerStore.getState().queueIndex;
  // Songs waiting without a current one (queueIndex -1): from the first that has loaded.
  const index = queueIndex < 0 ? ids.findIndex(id => pending.byId.has(id)) : queueIndex;
  let start = index;
  let end = index + 1;
  if (!pending.byId.has(ids[index])) return;
  while (start > Math.max(0, index - 10) && pending.byId.has(ids[start - 1])) start--;
  while (end < Math.min(ids.length, index + 91) && pending.byId.has(ids[end])) end++;
  usePlayerStore.setState({ restoringQueueWindow: {
    songs: ids.slice(start, end).map(id => pending.byId.get(id)!), offset: start,
  } });
}

function navigateRestoringQueue(index: number, manual: boolean): boolean {
  const pending = restoringQueue;
  if (!pending?.valid()) return false;
  const song = pending.byId.get(pending.stored.songIds![index]);
  // An unloaded neighbour waits for its bounded page; never skip it or wrap early.
  if (!song) return true;
  usePlayerStore.setState({ queueIndex: index });
  usePlayerStore.getState().playSong(song, manual, false, true, !manual);
  publishRestoringWindow();
  return true;
}

function appendRestoringQueue(songs: Song[], source: PlaybackSource): boolean {
  const pending = restoringQueue;
  if (!pending?.valid()) return false;
  const ids = pending.stored.songIds!;
  const sources = normalizeQueueSources(ids.length, pending.stored.queueSources);
  // insertIntoQueue's rule over the complete saved queue, never over just its loaded window.
  const at = source === 'auto'
    ? ids.length
    : manualInsertIndex(sources, usePlayerStore.getState().queueIndex, ids.length);
  // In place: the restore commits its queue from this same array.
  ids.splice(at, 0, ...songs.map(song => song.id));
  sources.splice(at, 0, ...songs.map(() => source));
  pending.stored.queueSources = sources;
  songs.forEach(song => { if (!pending.byId.has(song.id)) pending.byId.set(song.id, song); });
  storage.set(PLAYER_QUEUE_KEY, pending.stored);
  pending.snapshot = localStorage.getItem(`diva_${PLAYER_QUEUE_KEY}`);
  usePlayerStore.setState({ queueSources: [...sources] });
  // The added songs join the loaded window, so 次の曲 and the queue view see them.
  publishRestoringWindow();
  return true;
}

// 最後に曲頭へ戻した再生・時刻・それまでに聴いた位置。直後は埋め込みが古い再生位置を報告することがある。
let rewound = { sequence: -1, at: 0, progress: 0 };

/** 前の曲で曲頭へ戻す前に、この再生で聴いていた位置（秒）。戻していなければ0。 */
export function getRewoundProgress(sequence: number): number {
  return rewound.sequence === sequence ? rewound.progress : 0;
}

// 続けて再生できなかった曲の数。曲が終わるか、曲が選び直されると0に戻る。
let unplayableSongs = 0;

// 動画の無い曲を飛ばすまでの待ち時間。一時停止すると取り消す。
let skipTimer: ReturnType<typeof setTimeout> | undefined;

/** 現在の曲は再生できない。次の曲へ進むが、1曲ループと、一巡しても再生できない全体ループは停止する。 */
function skipUnplayableSong(): void {
  const { queue, queueIndex, queueSources, loopMode, next, pause } = usePlayerStore.getState();
  const round = ownLoopLength(loopMode, queueSources);
  const length = queueIndex < round ? round
    : restoringQueue?.valid() ? restoringQueue.stored.songIds!.length : queue.length;
  const failed = unplayableSongs + 1;
  unplayableSongs = 0;
  if (loopMode === 'one' || (loopMode === 'all' && failed >= length)) {
    pause();
    return;
  }
  next();
  if (usePlayerStore.getState().isPlaying) unplayableSongs = failed;
}

function savePlayerQueue(
  queue: Song[],
  queueIndex: number,
  currentSong: Song | null,
  queueSources?: PlaybackSource[],
  currentPlaybackSource?: PlaybackSource,
  queueTitle?: string,
  rootSeed?: Song | null,
  /** undefined keeps the saved one, like queueTitle. */
  continuation?: QueueContinuation | null,
): void {
  const pending = restoringQueue;
  if (pending?.valid() && queue.length === 0
    && pending.stored.songIds?.[queueIndex] === currentSong?.id) {
    pending.stored = { ...pending.stored, queueIndex,
      currentSongId: currentSong?.id, currentSong: currentSong ? snapshotSong(currentSong) : null,
      queueSources: normalizeQueueSources(pending.stored.songIds!.length, queueSources),
      currentPlaybackSource,
      ...(rootSeed === undefined ? {} : { rootSeed, rootSeedId: rootSeed?.id ?? null }),
      ...(continuation === undefined ? {} : { continuation }),
    };
    storage.set(PLAYER_QUEUE_KEY, pending.stored);
    pending.snapshot = localStorage.getItem(`diva_${PLAYER_QUEUE_KEY}`);
    return;
  }
  restoringQueue = null;
  playerQueuePersistenceRevision += 1;
  usePlayerStore.setState({ queueRestoring: false, restoringQueueWindow: null });
  const normalizedSources = normalizeQueueSources(queue.length, queueSources);
  const storedQueue = storage.get<StoredPlayerQueue>(PLAYER_QUEUE_KEY);
  storage.set(PLAYER_QUEUE_KEY, {
    songIds: queue.map(song => song.id),
    queueIndex,
    currentSongId: currentSong?.id ?? null,
    currentSong: currentSong ? snapshotSong(currentSong) : null,
    queueSources: normalizedSources,
    currentPlaybackSource: currentPlaybackSource ?? normalizedSources[queueIndex] ?? 'manual',
    queueTitle: queueTitle ?? storedQueue?.queueTitle ?? 'ミックスリスト',
    rootSeedId: rootSeed === undefined ? storedQueue?.rootSeedId ?? null : rootSeed?.id ?? null,
    rootSeed: rootSeed === undefined ? storedQueue?.rootSeed ?? null : rootSeed ? snapshotSong(rootSeed) : null,
    continuation: continuation === undefined
      ? normalizeQueueContinuation(storedQueue?.continuation)
      : continuation,
  });
  if (typeof indexedDB !== 'undefined' && queue !== lastCachedQueue) {
    lastCachedQueue = queue;
    void import('../services/playerQueueCache').then(cache => cache.cachePlayerQueue(queue.map(snapshotSong)))
      .catch(() => { if (lastCachedQueue === queue) lastCachedQueue = undefined; });
  }
}

function mapSourcesBySongId(
  nextQueue: Song[],
  previousQueue: Song[],
  previousSources: PlaybackSource[],
): PlaybackSource[] {
  const sourceBySongId = new Map<number, PlaybackSource>();
  previousQueue.forEach((song, index) => {
    if (!sourceBySongId.has(song.id)) {
      sourceBySongId.set(song.id, previousSources[index] ?? 'manual');
    }
  });
  return nextQueue.map(song => sourceBySongId.get(song.id) ?? 'manual');
}

/**
 * Where songs the user queues go: before the first autoplay song after the current one, so they
 * play next (after earlier additions) instead of after dozens of recommendations, as on YouTube.
 * Without upcoming autoplay songs this is the end of the queue.
 */
function manualInsertIndex(queueSources: readonly PlaybackSource[], queueIndex: number, length: number): number {
  const index = queueSources.findIndex((source, i) => i > queueIndex && source === 'auto');
  return index >= 0 ? index : length;
}

function insertIntoQueue(
  queue: Song[],
  queueSources: PlaybackSource[],
  queueIndex: number,
  songs: Song[],
  source: PlaybackSource,
): { queue: Song[]; queueSources: PlaybackSource[] } {
  const sources = normalizeQueueSources(queue.length, queueSources);
  // Autoplay always appends; its refill counts the songs left after the current one.
  const at = source === 'auto' ? queue.length : manualInsertIndex(sources, queueIndex, queue.length);
  return {
    queue: [...queue.slice(0, at), ...songs, ...queue.slice(at)],
    queueSources: [...sources.slice(0, at), ...songs.map(() => source), ...sources.slice(at)],
  };
}

function clearStoredPlayerQueue(): void {
  restoringQueue = null;
  playerQueuePersistenceRevision += 1;
  usePlayerStore.setState({ queueRestoring: false, restoringQueueWindow: null });
  storage.remove(PLAYER_QUEUE_KEY);
  lastCachedQueue = undefined;
  if (typeof indexedDB !== 'undefined') void import('../services/playerQueueCache')
    .then(cache => cache.clearPlayerQueueCache()).catch(() => undefined);
}

// 再生可能なPVを抽出するヘルパー
export function getPlayablePV(song: Song): PV | null {
  if (!song.pvs || song.pvs.length === 0) return null;

  const enabledPVs = getEnabledPlayablePVs(song);
  const failedPVKeys = getFailedPVKeys(song.id);
  const unfailedPVs = enabledPVs.filter(pv => !failedPVKeys.has(getPVFailureKey(pv)));

  const preference = getStoredPVPreference();
  return choosePVByPriority(unfailedPVs, preference) || choosePVByPriority(enabledPVs, preference);
}

interface PlayerState {
  queueRestoring: boolean;
  restoringQueueWindow: { songs: Song[]; offset: number } | null;
  // 現在の再生状態
  currentSong: Song | null;
  currentPV: PV | null;
  pvPreference: PVPreference;
  currentPlaybackSource: PlaybackSource;
  playbackSequence: number;
  isPlaying: boolean;
  volume: number;

  // 再生キュー
  queue: Song[];
  queueIndex: number;
  queueSources: PlaybackSource[];
  queueTitle: string;
  /** null: autoplay adds the usual recommendations. */
  queueContinuation: QueueContinuation | null;

  // エラー状態
  error: string | null;

  // アクション
  playSong: (song: Song, isUserAction?: boolean, startsNewSession?: boolean, startPlaying?: boolean, allowHiddenPlayback?: boolean) => void;
  pause: () => void;
  resume: () => void;
  next: () => void;
  previous: () => void;
  setVolume: (volume: number) => void;
  setIsPlaying: (isPlaying: boolean) => void;
  setError: (error: string | null) => void;
  tryNextPV: () => void;
  selectPV: (pv: PV) => void;
  setPVPreference: (preference: PVPreference) => void;
  markPVHealthy: (pv: PV) => void;

  // Global Player Rect (WatchPageでのプレイヤーの位置とサイズ)
  playerRect: DOMRect | null;
  setPlayerRect: (rect: DOMRect | null) => void;

  // 隠しモード（サムネイル・動画を非表示）
  hiddenMode: boolean;
  toggleHiddenMode: () => void;

  // シーク（プログレスバーから再生位置を変更）
  seekTarget: number | null;
  seekTo: (t: number) => void;
  clearSeekTarget: () => void;
  
  // キュー操作
  setQueue: (
    songs: Song[],
    startIndex?: number,
    autoplay?: boolean,
    source?: PlaybackSource,
    queueTitle?: string,
    continuation?: QueueContinuation | null,
  ) => void;
  setQueueShuffled: (songs: Song[], queueTitle?: string) => void;
  replaceQueueList: (songs: Song[]) => void;
  addToQueue: (song: Song, source?: PlaybackSource) => void;
  addManyToQueue: AddManyToQueue;
  removeFromQueue: (index: number) => RemovedQueueItem | null;
  restoreQueueItem: (removed: RemovedQueueItem) => void;
  removeDuplicateQueueSongs: () => number;
  /** `undoable`: プレイヤーを閉じる offers 元に戻す (watchActions.closePlayerWithUndo). */
  closePlayer: (options?: { undoable?: boolean }) => void;
  restoreClosedPlayer: (closed: ClosedPlayer) => void;
  /**
   * The playback an undoable close ended, while its 元に戻す is still offered and the play is not
   * counted yet; null otherwise. PlayerTracker records that play's history details and feedback
   * only once this clears without the play coming back (or on pagehide, which clears it), so an
   * undone close counts as neither a skip nor a second play.
   */
  undoableCloseSequence: number | null;
  jumpToIndex: (index: number) => void;

  // キュードロワー
  queueDrawerOpen: boolean;
  toggleQueueDrawer: () => void;

  // シャッフル
  shuffleEnabled: boolean;
  originalQueue: Song[];   // シャッフル前の順序を保持
  toggleShuffle: () => void;

  // ループモード
  loopMode: LoopMode;
  toggleLoopMode: () => void;

  // ルートシード（Mix起点の曲）
  rootSeed: Song | null;
  setRootSeed: (song: Song | null) => void;

}

const storedPlayerQueue = getStoredPlayerQueue();
const initialCurrentSong = storedPlayerQueue?.currentSong ?? null;

async function restoreStoredPlayerQueue(): Promise<void> {
  const restoreRevision = playerQueuePersistenceRevision;
  const stored = getStoredPlayerQueue();
  if (!stored) return;
  const storedSnapshot = localStorage.getItem(`diva_${PLAYER_QUEUE_KEY}`);
  let pending: typeof restoringQueue = null;
  const canCommitRestore = (): boolean => (
    playerQueuePersistenceRevision === restoreRevision
    && localStorage.getItem(`diva_${PLAYER_QUEUE_KEY}`) === (pending?.snapshot ?? storedSnapshot)
  );

  const persistedRootSeedId = stored.rootSeedId
    ?? useAutoPlaySessionStore.getState().session?.rootSeedId
    ?? null;
  const resolveRootSeed = async (songs: Song[]): Promise<Song | null> => {
    if (!persistedRootSeedId) return null;
    if (stored.rootSeed?.id === persistedRootSeedId) return stored.rootSeed;
    const queued = songs.find(song => song.id === persistedRootSeedId);
    if (queued) return queued;
    try {
      const { getSongById } = await loadVocaDbApi();
      return await getSongById(persistedRootSeedId);
    } catch {
      return null;
    }
  };

  if (stored.queue && stored.queue.length > 0) {
    const rootSeed = await resolveRootSeed(stored.queue);
    if (!canCommitRestore()) return;
    if (rootSeed) usePlayerStore.setState({ rootSeed });
    savePlayerQueue(
      stored.queue,
      stored.queueIndex,
      stored.currentSong ?? stored.queue[stored.queueIndex] ?? null,
      stored.queueSources,
      stored.currentPlaybackSource,
      stored.queueTitle,
      rootSeed,
    );
    return;
  }

  const songIds = stored.songIds ?? [];
  if (songIds.length === 0) return;

  let cached: Song[] | null = null;
  if (typeof indexedDB !== 'undefined') {
    try {
      const cache = await import('../services/playerQueueCache');
      cached = await cache.readPlayerQueueCache(songIds);
    } catch { /* The queue cache is optional (private mode, eviction, or old version). */ }
  }
  if (!canCommitRestore()) return;
  const byId = new Map<number, Song>(cached?.map(song => [song.id, song]));
  pending = { stored, snapshot: storedSnapshot, byId, valid: canCommitRestore };
  restoringQueue = pending;
  if (stored.currentSong) byId.set(stored.currentSong.id, stored.currentSong);
  // Songs queued while nothing played, and never started: they come back the same way, with the button
  // that opens the queue, not as a loaded song (a restored paused song shows no player).
  const waiting = stored.queueIndex < 0 && stored.currentSongId == null;
  const currentId = stored.currentSongId ?? songIds[Math.max(0, stored.queueIndex)];
  if (!byId.has(currentId)) {
    try {
      const { getSongById } = await loadVocaDbApi();
      byId.set(currentId, await getSongById(currentId));
    } catch { /* Keep saved IDs on failure. */ }
  }
  if (!canCommitRestore()) return;
  const current = byId.get(currentId);
  if (current && !waiting) usePlayerStore.setState({ currentSong: current, currentPV: getPlayablePV(current) });
  publishRestoringWindow();

  // Fetch compact playable cards in bounded pages. Current/next songs go first; no 990-way detail burst.
  const priority = [
    ...songIds.slice(Math.max(0, stored.queueIndex), Math.max(0, stored.queueIndex) + 3),
    ...songIds.slice(Math.max(0, stored.queueIndex - 10), Math.max(0, stored.queueIndex)),
    ...songIds.slice(Math.max(0, stored.queueIndex) + 3),
    ...songIds,
  ];
  const missing = [...new Set(priority)].filter(id => !byId.has(id));
  for (let offset = 0; offset < missing.length; offset += 100) {
    if (!canCommitRestore()) return;
    const { getSongsByIds } = await loadVocaDbApi();
    const songs = await getSongsByIds(missing.slice(offset, offset + 100));
    if (!canCommitRestore()) return;
    songs.forEach(song => byId.set(song.id, song));
    publishRestoringWindow();
    // Do not replace the persisted queue with an incomplete result on network/metadata failures.
    if (missing.slice(offset, offset + 100).some(id => !byId.has(id))) return;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  const restored = songIds.map((id, index) => ({
    song: byId.get(id)!, source: stored.queueSources?.[index] ?? 'manual' as PlaybackSource,
  }));

  if (!canCommitRestore()) return;

  const queueItems = restored.filter((item): item is { song: Song; source: PlaybackSource } => item !== null);
  if (queueItems.length === 0) {
    clearStoredPlayerQueue();
    return;
  }

  const state = usePlayerStore.getState();
  if (state.queue.length > 0) return;

  const rootSeed = await resolveRootSeed(queueItems.map(item => item.song));

  if (!canCommitRestore()) return;
  const latestState = usePlayerStore.getState();
  if (latestState.queue.length > 0) return;
  const queue = songIds.map(id => byId.get(id)!);
  const queueIndex = waiting && latestState.queueIndex < 0
    ? -1 : Math.max(0, Math.min(latestState.queueIndex, queue.length - 1));
  const currentSong = queue[queueIndex] ?? null;
  const latestStored = pending.stored;
  const latestSources = normalizeQueueSources(queue.length, latestStored.queueSources);
  const currentPlaybackSource = latestStored.currentPlaybackSource ?? latestSources[queueIndex] ?? 'manual';
  const latestRootSeed = latestStored.rootSeedId !== stored.rootSeedId ? latestStored.rootSeed ?? null : rootSeed;

  usePlayerStore.setState({
    queue,
    queueIndex,
    queueSources: latestSources,
    currentSong,
    currentPV: currentSong?.id === latestState.currentSong?.id
      ? latestState.currentPV : currentSong ? getPlayablePV(currentSong) : null,
    currentPlaybackSource,
    rootSeed: latestRootSeed,
    isPlaying: latestState.isPlaying,
  });
  if (cached) lastCachedQueue = queue;
  savePlayerQueue(queue, queueIndex, currentSong, latestSources, currentPlaybackSource, stored.queueTitle, latestRootSeed);
}

export const usePlayerStore = create<PlayerState>((set, get) => ({
  queueRestoring: !!storedPlayerQueue && !storedPlayerQueue.queue?.length,
  restoringQueueWindow: null,
  currentSong: initialCurrentSong,
  currentPV: initialCurrentSong ? getPlayablePV(initialCurrentSong) : null,
  pvPreference: getStoredPVPreference(),
  currentPlaybackSource: storedPlayerQueue?.currentPlaybackSource ?? 'manual',
  playbackSequence: 0,
  isPlaying: false,
  volume: clampVolume(storage.get<number>(VOLUME_KEY) ?? DEFAULT_VOLUME),
  playerRect: null,
  setPlayerRect: (rect) => set({ playerRect: rect }),
  hiddenMode: storage.get<boolean>('hiddenMode') ?? false,
  toggleHiddenMode: () => set((state) => {
    const next = !state.hiddenMode;
    storage.set('hiddenMode', next);
    return { hiddenMode: next };
  }),

  seekTarget: null,
  seekTo: (t) => set({ seekTarget: t }),
  clearSeekTarget: () => set({ seekTarget: null }),
  queue: storedPlayerQueue?.queue ?? [],
  queueIndex: storedPlayerQueue?.queueIndex ?? -1,
  queueSources: storedPlayerQueue?.queueSources ?? [],
  queueTitle: storedPlayerQueue?.queueTitle ?? 'ミックスリスト',
  queueContinuation: storedPlayerQueue?.continuation ?? null,
  error: null,

  playSong: (song: Song, isUserAction?: boolean, startsNewSession = true, startPlaying = true, allowHiddenPlayback = false) => {
    const pv = getPlayablePV(song);
    if (!pv) {
      set({ error: `再生可能な動画が見つかりません: ${song.name}` });
      // 自動スキップ
      const { queue, queueIndex, queueSources, loopMode, playbackSequence } = get();
      clearTimeout(skipTimer);
      if (queueIndex < queue.length - 1 || ownLoopLength(loopMode, queueSources)) {
        skipTimer = setTimeout(() => {
          // 待つ間に別の曲が選ばれていたら何もしない
          const latest = get();
          if (latest.playbackSequence === playbackSequence
            && latest.queue[latest.queueIndex]?.id === song.id) skipUnplayableSong();
        }, 500);
      }
      return;
    }
    if (isUserAction) unplayableSongs = 0;
    const shouldStartPlaying = canStartPlayback(pv, startPlaying, allowHiddenPlayback);
    useProgressStore.getState().setDuration(song.lengthSeconds || pv.length || 0);
    useProgressStore.getState().setProgress(0);
    const { queue, queueIndex, queueSources } = get();
    const playbackSource: PlaybackSource = isUserAction
      ? 'manual'
      : queueSources[queueIndex] ?? 'manual';
    const nextQueueSources = isUserAction && queue[queueIndex]?.id === song.id
      ? queueSources.map((source, index) => index === queueIndex ? 'manual' : source)
      : queueSources;
    const playbackSequence = get().playbackSequence + 1;
    if (isUserAction && startsNewSession && shouldStartPlaying) {
      useAutoPlaySessionStore.getState().startSession(song.id);
    } else if (playbackSource === 'auto' && shouldStartPlaying) {
      useAutoPlaySessionStore.getState().recordAutoPlaybackStarted();
    }
    const nextRootSeed = isUserAction ? song : get().rootSeed;
    savePlayerQueue(queue, queueIndex, song, nextQueueSources, playbackSource, undefined, nextRootSeed);
    
    set({
      currentSong: song,
      currentPV: pv,
      currentPlaybackSource: playbackSource,
      playbackSequence,
      queueSources: nextQueueSources,
      isPlaying: shouldStartPlaying,
      // A seek still waiting for the previous video (paused, or not loaded yet) is not this one's.
      seekTarget: null,
      error: null,
      ...(isUserAction ? { rootSeed: song } : {}),
    });
  },

  pause: () => {
    clearTimeout(skipTimer);
    set({ isPlaying: false });
  },
  resume: () => {
    const { currentSong, currentPV, isPlaying, playbackSequence } = get();
    if (currentPV && !canStartPlayback(currentPV, true)) return;
    // 失敗して停止した動画は、埋め込みが止まったままなので新しい再生としてやり直す。
    const retry = !isPlaying && currentSong && currentPV
      && getFailedPVKeys(currentSong.id).has(getPVFailureKey(currentPV));
    set({ isPlaying: true, playbackSequence: retry ? playbackSequence + 1 : playbackSequence });
  },

  next: () => {
    unplayableSongs = 0;
    const { queue, queueIndex, queueSources, loopMode } = get();
    // 全体ループ: 自分の曲の最後まで来たら、後ろに自動再生の曲が残っていても先頭に戻る
    const roundEnds = queueIndex >= 0 && queueIndex + 1 === ownLoopLength(loopMode, queueSources);
    if (restoringQueue?.valid()) {
      const length = restoringQueue.stored.songIds!.length;
      const index = loopMode === 'one' && queueIndex >= 0 ? queueIndex : queueIndex + 1 < length && !roundEnds
        ? queueIndex + 1 : loopMode === 'all' ? 0 : -1;
      if (index >= 0) navigateRestoringQueue(index, false);
      else set({ isPlaying: false });
      return;
    }
    if (loopMode === 'one' && queue[queueIndex]) {
      // 1曲ループ: 同じ曲を再度再生
      useProgressStore.getState().setProgress(0);
      get().playSong(queue[queueIndex], false, false, true, true);
      // After playSong, which drops pending seeks.
      set({ seekTarget: 0 });
      return;
    }
    if (queueIndex < queue.length - 1 && !roundEnds) {
      const nextIndex = queueIndex + 1;
      set({ queueIndex: nextIndex });
      get().playSong(queue[nextIndex], false, false, true, true);
    } else if (loopMode === 'all' && queue.length > 0) {
      // 全体ループ: 先頭に戻る
      set({ queueIndex: 0 });
      get().playSong(queue[0], false, false, true, true);
    } else {
      // キュー終端: 停止
      set({ isPlaying: false });
    }
  },

  previous: () => {
    const { queue, queueIndex, playbackSequence } = get();
    const progress = useProgressStore.getState().progress;
    // 再生3秒以上なら曲頭に戻る（戻した直後にもう一度押したら前の曲へ）
    if (progress > 3 && (rewound.sequence !== playbackSequence || Date.now() - rewound.at > 3_000)) {
      rewound = {
        sequence: playbackSequence,
        at: Date.now(),
        progress: Math.max(progress, getRewoundProgress(playbackSequence)),
      };
      useProgressStore.getState().setProgress(0);
      set({ seekTarget: 0 });
      return;
    }
    if (restoringQueue?.valid()) {
      if (queueIndex > 0) navigateRestoringQueue(queueIndex - 1, true);
      return;
    }
    if (queueIndex > 0) {
      const prevIndex = queueIndex - 1;
      set({ queueIndex: prevIndex });
        get().playSong(queue[prevIndex], true, false);
    }
  },

  setVolume: (volume: number) => {
    const next = clampVolume(volume);
    storage.set(VOLUME_KEY, next);
    set({ volume: next });
  },
  setIsPlaying: (isPlaying: boolean) => {
    const { currentPV, isPlaying: wasPlaying } = get();
    if (isPlaying && !wasPlaying && currentPV && !canStartPlayback(currentPV, true)) return;
    set({ isPlaying });
  },
  setError: (error: string | null) => set({ error }),

  selectPV: (pv: PV) => {
    const { currentSong, isPlaying } = get();
    if (!currentSong || !isPlayablePV(pv)) return;
    clearPVFailure(currentSong.id, pv);
    useProgressStore.getState().setDuration(currentSong.lengthSeconds || pv.length || 0);
    useProgressStore.getState().setProgress(0);
    set({
      currentPV: pv,
      playbackSequence: get().playbackSequence + 1,
      isPlaying: canStartPlayback(pv, isPlaying, isPlaying),
      error: null,
    });
  },

  setPVPreference: (preference: PVPreference) => {
    storage.set(PV_PREFERENCE_KEY, preference);
    const currentSong = get().currentSong;
    set({ pvPreference: preference });
    if (!currentSong) return;
    const nextPV = getPlayablePV(currentSong);
    if (nextPV && nextPV.id !== get().currentPV?.id) get().selectPV(nextPV);
  },

  markPVHealthy: (pv: PV) => {
    const currentSong = get().currentSong;
    if (currentSong) clearPVFailure(currentSong.id, pv);
  },

  tryNextPV: () => {
    const { currentSong, currentPV } = get();
    if (!currentSong) { get().next(); return; }

    if (currentPV) {
      markPVFailed(currentSong.id, currentPV);
    }

    const failedPVKeys = getFailedPVKeys(currentSong.id);
    const unfailedPVs = getEnabledPlayablePVs(currentSong)
      .filter(pv => pv.id !== currentPV?.id && !failedPVKeys.has(getPVFailureKey(pv)));
    const nextPV = choosePVByPriority(unfailedPVs, get().pvPreference);

    if (nextPV) {
      set({
        currentPV: nextPV,
        playbackSequence: get().playbackSequence + 1,
        error: null,
      });
    } else if (get().isPlaying) {
      skipUnplayableSong();
    }
    // 停止中の失敗では曲を進めない（再生を押すと resume がやり直す）。
  },

  setQueue: (
    songs: Song[],
    startIndex = 0,
    autoplay = true,
    source: PlaybackSource = 'manual',
    queueTitle = 'ミックスリスト',
    continuation: QueueContinuation | null = null,
  ) => {
    restoringQueue = null;
    unplayableSongs = 0;
    const { shuffleEnabled } = get();
    const queueSources = songs.map(() => source);
    const queueContinuation = normalizeQueueContinuation(continuation);
    if (shuffleEnabled && songs.length > 0) {
      const current = songs[startIndex];
      const rest = songs.filter((_, i) => i !== startIndex);
      const shuffled = current ? [current, ...shuffleQueue(rest)] : shuffleQueue(rest);
      const shuffledSources = shuffled.map(() => source);
      set({ queue: shuffled, queueIndex: 0, queueSources: shuffledSources, queueTitle, queueContinuation, originalQueue: songs });
      savePlayerQueue(shuffled, 0, shuffled[0] ?? null, shuffledSources, source, queueTitle, undefined, queueContinuation);
      get().playSong(shuffled[0], source === 'manual' && autoplay, source === 'manual' && autoplay, autoplay);
    } else {
      set({ queue: songs, queueIndex: startIndex, queueSources, queueTitle, queueContinuation, originalQueue: [] });
      savePlayerQueue(songs, startIndex, songs[startIndex] ?? null, queueSources, source, queueTitle, undefined, queueContinuation);
      if (songs.length > 0) get().playSong(songs[startIndex], source === 'manual' && autoplay, source === 'manual' && autoplay, autoplay);
    }
  },

  setQueueShuffled: (songs: Song[], queueTitle = 'ミックスリスト') => {
    if (songs.length === 0) {
      set({ shuffleEnabled: true, queue: [], queueIndex: -1, queueSources: [], queueContinuation: null, originalQueue: [] });
      clearStoredPlayerQueue();
      return;
    }

    const originalQueue = [...songs];
    const shuffled = shuffleQueue(originalQueue);
    const shuffledSources = shuffled.map(() => 'manual' as PlaybackSource);
    set({
      shuffleEnabled: true,
      queue: shuffled,
      queueIndex: 0,
      queueSources: shuffledSources,
      queueTitle,
      queueContinuation: null,
      originalQueue,
    });
    savePlayerQueue(shuffled, 0, shuffled[0] ?? null, shuffledSources, 'manual', queueTitle, undefined, null);
    get().playSong(shuffled[0], true);
  },

  replaceQueueList: (songs: Song[]) => {
    const { queue, queueSources } = get();
    const nextSources = mapSourcesBySongId(songs, queue, queueSources);
    const queueIndex = Math.min(get().queueIndex, songs.length - 1);
    const currentSong = queueIndex >= 0 ? songs[queueIndex] : null;
    set({ queue: songs, queueIndex, queueSources: nextSources });
    savePlayerQueue(songs, queueIndex, currentSong, nextSources);
  },

  addToQueue: (song: Song, source: PlaybackSource = 'manual') => {
    if (appendRestoringQueue([song], source)) return;
    const { queue, queueIndex, queueSources, currentSong, currentPlaybackSource } = get();
    const { queue: nextQueue, queueSources: nextSources } = insertIntoQueue(queue, queueSources, queueIndex, [song], source);
    set({ queue: nextQueue, queueSources: nextSources });
    savePlayerQueue(nextQueue, queueIndex, currentSong, nextSources, currentPlaybackSource);
  },

  addManyToQueue: (
    songs: Song[],
    source: PlaybackSource = 'manual',
    expectedPlayback?: PlaybackAppendExpectation,
  ) => {
    const {
      queue,
      queueIndex,
      queueSources,
      currentSong,
      currentPlaybackSource,
      playbackSequence,
    } = get();
    if (source === 'auto' && (!expectedPlayback || get().queueRestoring)) return false;
    if (
      expectedPlayback
      && (
        currentSong?.id !== expectedPlayback.currentSongId
        || playbackSequence !== expectedPlayback.playbackSequence
      )
    ) {
      return false;
    }
    if (songs.length === 0) return true;
    if (appendRestoringQueue(songs, source)) return true;
    const { queue: nextQueue, queueSources: nextSources } = insertIntoQueue(queue, queueSources, queueIndex, songs, source);
    set({ queue: nextQueue, queueSources: nextSources });
    savePlayerQueue(nextQueue, queueIndex, currentSong, nextSources, currentPlaybackSource);
    if (source === 'auto') useAutoPlaySessionStore.getState().recordAutoQueueAdded(songs.length);
    return true;
  },

  removeFromQueue: (index: number) => {
    const { queue, queueIndex, queueSources, queueTitle } = get();
    const song = queue[index];
    if (!song) return null;
    const removed = { song, source: queueSources[index] ?? 'manual', index, queueTitle };
    const newQueue = queue.filter((_, i) => i !== index);
    const newSources = queueSources.filter((_, i) => i !== index);
    let newIndex = queueIndex;
    if (index < queueIndex) newIndex--;
    if (index === queueIndex) {
      // 現在再生中の曲を削除
      if (newQueue.length > 0) {
        const nextIndex = Math.min(newIndex, newQueue.length - 1);
        set({ queue: newQueue, queueIndex: nextIndex, queueSources: newSources });
        savePlayerQueue(newQueue, nextIndex, newQueue[nextIndex] ?? null, newSources);
        get().playSong(newQueue[nextIndex]);
      } else {
        set({ queue: [], queueIndex: -1, queueSources: [] });
        set({ currentSong: null, currentPV: null, currentPlaybackSource: 'manual', isPlaying: false });
        clearStoredPlayerQueue();
      }
      return removed;
    }
    set({ queue: newQueue, queueIndex: newIndex, queueSources: newSources });
    savePlayerQueue(newQueue, newIndex, get().currentSong, newSources, get().currentPlaybackSource);
    return removed;
  },

  restoreQueueItem: (removed) => {
    const { queue, queueIndex, queueSources, currentSong, currentPV, currentPlaybackSource } = get();
    const index = Math.max(0, Math.min(removed.index, queue.length));
    const nextQueue = [...queue];
    const nextSources = [...queueSources];
    nextQueue.splice(index, 0, removed.song);
    nextSources.splice(index, 0, removed.source);
    // With nothing loaded the queue stays not started: no player shows, so 「キュー 1曲」 opens it.
    const nextIndex = currentSong ? queueIndex + (index <= queueIndex ? 1 : 0) : -1;
    set({
      queue: nextQueue,
      queueIndex: nextIndex,
      queueSources: nextSources,
      queueTitle: removed.queueTitle,
      // 再生中の曲は、選んである動画のまま
      currentPV: currentSong && (currentPV ?? getPlayablePV(currentSong)),
    });
    savePlayerQueue(nextQueue, nextIndex, currentSong, nextSources, currentPlaybackSource, removed.queueTitle);
  },

  removeDuplicateQueueSongs: () => {
    const { queue, queueIndex, queueSources, currentSong, currentPV, currentPlaybackSource } = get();
    const { queue: newQueue, queueIndex: nextIndex, currentSong: nextCurrentSong, removed } =
      dedupeQueueBySongId(queue, queueIndex, currentSong);
    if (removed === 0) return 0;
    const nextSources = mapSourcesBySongId(newQueue, queue, queueSources);

    set({
      queue: newQueue,
      queueIndex: nextIndex,
      queueSources: nextSources,
      currentSong: nextCurrentSong,
      currentPV: currentPV && nextCurrentSong?.id === currentSong?.id
        ? currentPV : nextCurrentSong ? getPlayablePV(nextCurrentSong) : null,
      isPlaying: nextCurrentSong ? get().isPlaying : false,
    });
    savePlayerQueue(newQueue, nextIndex, nextCurrentSong, nextSources, currentPlaybackSource);
    return removed;
  },

  closePlayer: (options) => {
    // Keep progress intact until PlayerTracker finalizes the active history entry.
    set({
      queue: [],
      queueIndex: -1,
      queueSources: [],
      queueContinuation: null,
      currentSong: null,
      currentPV: null,
      currentPlaybackSource: 'manual',
      rootSeed: null,
      isPlaying: false,
      // A seek still waiting (a paused 元に戻す) belongs to the closed song; 元に戻す sets its own.
      seekTarget: null,
      undoableCloseSequence: options?.undoable ? get().playbackSequence : null,
    });
    useAutoPlaySessionStore.getState().clearSession();
    clearStoredPlayerQueue();
  },

  restoreClosedPlayer: (closed) => {
    // A song started (or queued) after the close wins: 元に戻す must not replace it. A song that
    // played and was closed again moved the sequence on, and the closed play cannot resume then.
    const latest = get();
    if (latest.currentSong || latest.queue.length > 0 || latest.playbackSequence !== closed.playbackSequence) return;
    // A close already counted (pagehide flushed it, the page came back from the bfcache) cannot
    // take its skip back: the song comes back as a new play, so PlayerTracker records it again.
    const counted = latest.undoableCloseSequence !== closed.playbackSequence;
    const { queue, queueIndex, queueSources, queueTitle, rootSeed, currentSong } = closed;
    const queueContinuation = normalizeQueueContinuation(closed.queueContinuation);
    const currentPV = closed.currentPV ?? getPlayablePV(currentSong);
    // Near the start it simply starts over.
    const resumeAt = closed.progress > 5 ? closed.progress : 0;
    savePlayerQueue(queue, queueIndex, currentSong, queueSources, closed.currentPlaybackSource, queueTitle, rootSeed, queueContinuation);
    useProgressStore.getState().setDuration(currentSong.lengthSeconds || currentPV?.length || 0);
    useProgressStore.getState().setProgress(resumeAt);
    // Not playSong: the closed play goes on with its sequence, so PlayerTracker neither adds a
    // history event nor counts it again (a restored song never recorded stays unrecorded), and
    // the mix seed and the songs' sources stay. The toast press is a user gesture, so playback
    // may resume when it was playing.
    set({
      queue,
      queueIndex,
      queueSources,
      queueTitle,
      queueContinuation,
      originalQueue: closed.originalQueue,
      shuffleEnabled: closed.shuffleEnabled,
      rootSeed,
      currentSong,
      currentPV,
      currentPlaybackSource: closed.currentPlaybackSource,
      playbackSequence: counted ? closed.playbackSequence + 1 : closed.playbackSequence,
      isPlaying: !!currentPV && canStartPlayback(currentPV, closed.isPlaying),
      // The embed applies the seek once the video has loaded (or on 再生 when it stays paused).
      seekTarget: resumeAt > 0 ? resumeAt : null,
      undoableCloseSequence: null,
      error: null,
    });
    if (closed.autoPlaySession && !useAutoPlaySessionStore.getState().session) {
      useAutoPlaySessionStore.setState({ session: closed.autoPlaySession });
    }
  },
  undoableCloseSequence: null,

  jumpToIndex: (index: number) => {
    if (navigateRestoringQueue(index, true)) return;
    const { queue, queueSources } = get();
    if (index < 0 || index >= queue.length) return;
    const nextSources = queueSources.map((source, i) => i === index ? 'manual' : source);
    set({ queueIndex: index, queueSources: nextSources });
    savePlayerQueue(queue, index, queue[index], nextSources, 'manual');
    useAutoPlaySessionStore.getState().recordManualOverride();
    get().playSong(queue[index], true, false);
  },

  queueDrawerOpen: false,
  toggleQueueDrawer: () => set((state) => ({
    queueDrawerOpen: !state.queueDrawerOpen,
  })),

  // ─── シャッフル ──────────────────────────────────────────────────────────────
  shuffleEnabled: false,
  originalQueue: [],

  // ─── ループモード ──────────────────────────────────────────────────────────
  loopMode: getStoredLoopMode(),
  toggleLoopMode: () => {
    const { loopMode } = get();
    const next: LoopMode =
      loopMode === 'none' ? 'all' : loopMode === 'all' ? 'one' : 'none';
    storage.set(LOOP_MODE_KEY, next);
    set({ loopMode: next });
  },

  // ─── ルートシード ──────────────────────────────────────────────────────────
  rootSeed: null,
  setRootSeed: (song) => {
    const { queue, queueIndex, queueSources, currentSong, currentPlaybackSource, queueTitle } = get();
    set({ rootSeed: song });
    if (queue.length > 0) {
      savePlayerQueue(queue, queueIndex, currentSong, queueSources, currentPlaybackSource, queueTitle, song);
    }
  },

  toggleShuffle: () => {
    if (get().queueRestoring) return;
    const { shuffleEnabled, queue, queueIndex, queueSources, currentSong, currentPlaybackSource, originalQueue } = get();

    if (shuffleEnabled) {
      // シャッフル解除: 今のキューを元の順序に並べ直す（外した曲は戻さない）
      const positions = new Map<number, number[]>();
      originalQueue.forEach((song, i) => positions.set(song.id, [...(positions.get(song.id) ?? []), i]));
      const isAuto = (i: number) => queueSources[i] === 'auto';
      const restored: number[] = [];
      const added: number[] = [];
      // おすすめにある曲をもう一度追加したときは、おすすめの方を元の位置に戻す
      [...queue.keys()].sort((a, b) => Number(isAuto(b)) - Number(isAuto(a))).forEach(i => {
        const rank = positions.get(queue[i].id)?.shift();
        if (rank === undefined) added.push(i);
        else restored[rank] = i;
      });
      added.sort((a, b) => a - b);
      // 外した曲の位置は空なので filter で詰まる
      const order = restored.filter(() => true);
      // シャッフル中に追加した曲: 再生中までの分は再生中の曲の直前に置く。再生中の曲自体が
      // 追加した曲なら、まだ再生していない曲がすべてその後ろに残る位置に置く。
      let at = order.indexOf(queueIndex);
      if (at < 0) at = order.findIndex(i => i > queueIndex);
      order.splice(at < 0 ? order.length : at, 0, ...added.filter(i => i <= queueIndex));
      const newIndex = order.indexOf(queueIndex);
      // これから再生する分は、追加した時と同じくおすすめの前（自動追加の分は最後）に置く。
      const upcoming = added.filter(i => i > queueIndex);
      order.splice(
        manualInsertIndex(order.map(i => queueSources[i]), newIndex, order.length),
        0,
        ...upcoming.filter(i => !isAuto(i)),
      );
      order.push(...upcoming.filter(isAuto));
      const restoredQueue = order.map(i => queue[i]);
      const restoredSources = order.map(i => queueSources[i]);
      set({
        shuffleEnabled: false,
        queue: restoredQueue,
        queueSources: restoredSources,
        originalQueue: [],
        queueIndex: newIndex,
      });
      savePlayerQueue(restoredQueue, newIndex, currentSong, restoredSources, currentPlaybackSource);
    } else {
      // シャッフル有効化: 現在曲を先頭に置き残りをランダム化
      if (queue.length === 0) { set({ shuffleEnabled: true }); return; }
      const current = queue[queueIndex];
      const rest = queue.filter((_, i) => i !== queueIndex);
      const shuffled = current ? [current, ...shuffleQueue(rest)] : shuffleQueue(rest);
      const shuffledSources = mapSourcesBySongId(shuffled, queue, queueSources);
      const shuffledIndex = current ? 0 : -1;
      set({
        shuffleEnabled: true,
        originalQueue: queue,
        queue: shuffled,
        queueSources: shuffledSources,
        queueIndex: shuffledIndex,
      });
      savePlayerQueue(shuffled, shuffledIndex, currentSong, shuffledSources, currentPlaybackSource);
    }
  },
}));

void restoreStoredPlayerQueue().catch(error => {
  console.error('[PlayerStore] Failed to restore stored queue', error);
});
