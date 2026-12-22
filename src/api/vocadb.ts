/**
 * VocaDB API Client
 * 
 * VocaDB公式RESTful APIへのリクエストを管理する。
 * - CORS対応済み（フロントエンドから直接呼び出し可能）
 * - レスポンスキャッシュ（5分間）
 * - リトライロジック（指数バックオフ）
 */

import type { AlbumSummary, Artist, ArtistSearchResult, Song, SongSearchParams, SongSearchResult } from '../types/vocadb';
import type { GlobalFilterSettings } from '../stores/globalFilterStore';
import { VOCALIST_SEARCH_ARTIST_TYPES } from '../config/voiceSynthTypes';
import { checkBackendHealth } from './backendHealth';
import { AsyncTtlCache } from '../utils/asyncTtlCache';
import { performanceNow, recordPerformanceMetric, type PerformanceSegment } from '../utils/performanceMetrics';
import { scheduleFetch, type RequestPriority } from '../utils/requestScheduler';
import { withDefaultSongName } from '../utils/entryNames';
import { hasExactSongTitleMatch } from '../search/searchModel';

const BASE_URL = 'https://vocadb.net/api';
const RECOMMENDER_API = import.meta.env.VITE_RECOMMENDER_API || '/backend-api';
const DEFAULT_LANG = 'Default';
const DEFAULT_FIELDS = 'PVs,Artists,ThumbUrl';
const CACHE_TTL = 5 * 60 * 1000; // 5分
const MAX_RETRIES = 3;
const EXTERNAL_VIEWS_BATCH_DELAY_MS = 20;
const EXTERNAL_VIEWS_BATCH_SIZE = 200;
const SONG_DETAILS_BATCH_DELAY_MS = 20;
const SONG_DETAILS_BATCH_SIZE = 100;
const DISCOVERY_ELIGIBILITY_BATCH_SIZE = 500;
// Short enough that a manual exclusion reaches open tabs within minutes.
const DISCOVERY_ELIGIBILITY_TTL_MS = 2 * 60 * 1000;
const DISCOVERY_ELIGIBILITY_CACHE_LIMIT = 20_000;

interface ExternalViewCounts {
  youtubeViews: number;
  nicoViews: number;
}

interface ExternalViewRequest {
  resolve: (value: ExternalViewCounts | undefined) => void;
  reject: (reason?: unknown) => void;
}

interface SongBatchRequest {
  resolve: (value: Song | undefined) => void;
  reject: (reason?: unknown) => void;
}

interface SongDiscoveryEligibilityItem {
  songId: number;
  discoveryEligible: boolean;
}

// 上限付きメモリキャッシュ。検索の同時実行は同じPromiseへまとめる。
// Large enough for the 300 most recent history songs plus a Home feed.
const cache = new AsyncTtlCache(CACHE_TTL, 1000);
const trendingRequests = new Map<string, Promise<Song[] | null>>();
const discoveryEligibilityCache = new Map<number, { eligible: boolean; expiresAt: number }>();
const pendingDiscoveryEligibility = new Map<number, Promise<boolean>>();
let pendingExternalViewRequests = new Map<number, ExternalViewRequest[]>();
let externalViewsBatchTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSongCardRequests = new Map<number, SongBatchRequest[]>();
let songCardsBatchTimer: ReturnType<typeof setTimeout> | null = null;
let pendingFullSongRequests = new Map<number, SongBatchRequest[]>();
let fullSongsBatchTimer: ReturnType<typeof setTimeout> | null = null;

function getCached<T>(key: string): T | null {
  return cache.peek<T>(key);
}

function setCache(key: string, data: unknown): void {
  cache.set(key, data);
}

async function flushExternalViewRequests(): Promise<void> {
  const requests = pendingExternalViewRequests;
  pendingExternalViewRequests = new Map();
  externalViewsBatchTimer = null;
  const ids = [...requests.keys()].sort((a, b) => a - b);

  try {
    const chunks: number[][] = [];
    for (let index = 0; index < ids.length; index += EXTERNAL_VIEWS_BATCH_SIZE) {
      chunks.push(ids.slice(index, index + EXTERNAL_VIEWS_BATCH_SIZE));
    }
    const responses = await Promise.all(chunks.map(async chunk => {
      const res = await fetchWithRetry(`${RECOMMENDER_API}/api/songs/views?ids=${chunk.join(',')}`);
      if (!res.ok) throw new Error(`External view request failed: ${res.status}`);
      return res.json() as Promise<Record<number, ExternalViewCounts>>;
    }));
    const viewsMap = Object.assign({}, ...responses) as Record<number, ExternalViewCounts>;
    requests.forEach((waiters, id) => {
      waiters.forEach(({ resolve }) => resolve(viewsMap[id]));
    });
  } catch (error) {
    requests.forEach(waiters => {
      waiters.forEach(({ reject }) => reject(error));
    });
  }
}

function requestExternalViews(id: number): Promise<ExternalViewCounts | undefined> {
  return new Promise((resolve, reject) => {
    const waiters = pendingExternalViewRequests.get(id) ?? [];
    waiters.push({ resolve, reject });
    pendingExternalViewRequests.set(id, waiters);
    if (externalViewsBatchTimer === null) {
      externalViewsBatchTimer = setTimeout(() => {
        void flushExternalViewRequests();
      }, EXTERNAL_VIEWS_BATCH_DELAY_MS);
    }
  });
}

async function flushSongCardRequests(): Promise<void> {
  const requests = pendingSongCardRequests;
  pendingSongCardRequests = new Map();
  songCardsBatchTimer = null;
  const ids = [...requests.keys()].sort((a, b) => a - b);

  try {
    const chunks: number[][] = [];
    for (let index = 0; index < ids.length; index += SONG_DETAILS_BATCH_SIZE) {
      chunks.push(ids.slice(index, index + SONG_DETAILS_BATCH_SIZE));
    }
    const responses = await Promise.all(chunks.map(async chunk => {
      const res = await fetchWithRetry(`${RECOMMENDER_API}/api/songs/batch?ids=${chunk.join(',')}`);
      if (!res.ok) throw new Error(`Song batch request failed: ${res.status}`);
      return res.json() as Promise<{ items: Song[] }>;
    }));
    const songsById = new Map(responses.flatMap(response => response.items).map(withDefaultSongName).map(song => [song.id, song]));
    requests.forEach((waiters, id) => {
      waiters.forEach(({ resolve }) => resolve(songsById.get(id)));
    });
  } catch (error) {
    requests.forEach(waiters => {
      waiters.forEach(({ reject }) => reject(error));
    });
  }
}

function requestSongCard(id: number): Promise<Song | undefined> {
  return new Promise((resolve, reject) => {
    const waiters = pendingSongCardRequests.get(id) ?? [];
    waiters.push({ resolve, reject });
    pendingSongCardRequests.set(id, waiters);
    if (songCardsBatchTimer === null) {
      songCardsBatchTimer = setTimeout(() => {
        void flushSongCardRequests();
      }, SONG_DETAILS_BATCH_DELAY_MS);
    }
  });
}

async function flushFullSongRequests(): Promise<void> {
  const requests = pendingFullSongRequests;
  pendingFullSongRequests = new Map();
  fullSongsBatchTimer = null;
  const ids = [...requests.keys()].sort((a, b) => a - b);

  try {
    const chunks: number[][] = [];
    for (let index = 0; index < ids.length; index += SONG_DETAILS_BATCH_SIZE) {
      chunks.push(ids.slice(index, index + SONG_DETAILS_BATCH_SIZE));
    }
    const responses = await Promise.all(chunks.map(async chunk => {
      const res = await fetchWithRetry(`${RECOMMENDER_API}/api/songs/details?ids=${chunk.join(',')}`);
      if (!res.ok) throw new Error(`Full song batch request failed: ${res.status}`);
      return res.json() as Promise<{ items: Song[] }>;
    }));
    const songsById = new Map(responses.flatMap(response => response.items).map(withDefaultSongName).map(song => [song.id, song]));
    requests.forEach((waiters, id) => {
      waiters.forEach(({ resolve }) => resolve(songsById.get(id)));
    });
  } catch (error) {
    requests.forEach(waiters => {
      waiters.forEach(({ reject }) => reject(error));
    });
  }
}

function requestFullSong(id: number): Promise<Song | undefined> {
  return new Promise((resolve, reject) => {
    const waiters = pendingFullSongRequests.get(id) ?? [];
    waiters.push({ resolve, reject });
    pendingFullSongRequests.set(id, waiters);
    if (fullSongsBatchTimer === null) {
      fullSongsBatchTimer = setTimeout(() => {
        void flushFullSongRequests();
      }, SONG_DETAILS_BATCH_DELAY_MS);
    }
  });
}

/** Fetches compact song cards from the SBC in one coalesced request. */
export async function getSongsByIds(ids: number[]): Promise<Song[]> {
  const normalizedIds = [...new Set(ids.filter(id => Number.isInteger(id) && id > 0))];
  if (normalizedIds.length === 0) return [];

  try {
    const songs = await Promise.all(normalizedIds.map(async id => {
      const fullSong = getCached<Song>(`song-detail:${id}`);
      if (fullSong) return fullSong;
      const { value } = await cache.get<Song | undefined>(
        `song-card:${id}`,
        () => requestSongCard(id),
      );
      return value;
    }));
    const missingIds = normalizedIds.filter((_, index) => !songs[index]);
    if (missingIds.length === 0) return songs as Song[];

    const fallbackSongs = new Map((await getSongDetailsWithConcurrency(missingIds))
      .map(song => [song.id, song]));
    return normalizedIds
      .map((id, index) => songs[index] ?? fallbackSongs.get(id))
      .filter((song): song is Song => song !== undefined);
  } catch {
    return getSongDetailsWithConcurrency(normalizedIds);
  }
}

/**
 * Rechecks local history/playlist IDs against the current server-side
 * discovery policy. This intentionally bypasses the song-card cache: an old
 * IndexedDB or playlist payload must not resurrect a manually excluded song.
 * Answers from the server are kept in memory only, for a short window, so one
 * Home load (and its next pages) does not re-ask the same thousands of IDs.
 * Failed or malformed chunks fail closed for discovery surfaces and are not kept.
 */
export async function getDiscoveryEligibleSongIds(
  ids: readonly number[],
  signal?: AbortSignal,
): Promise<Set<number>> {
  const normalizedIds = [...new Set(ids.filter(id => Number.isInteger(id) && id > 0))];
  if (normalizedIds.length === 0) return new Set<number>();

  const now = Date.now();
  const eligible = new Set<number>();
  const waits: Promise<void>[] = [];
  const missingIds: number[] = [];
  for (const id of normalizedIds) {
    const known = discoveryEligibilityCache.get(id);
    if (known && known.expiresAt > now) {
      if (known.eligible) eligible.add(id);
      continue;
    }
    const pending = pendingDiscoveryEligibility.get(id);
    if (pending) {
      waits.push(pending.then(isEligible => { if (isEligible) eligible.add(id); }));
      continue;
    }
    missingIds.push(id);
  }

  const chunks: number[][] = [];
  for (let index = 0; index < missingIds.length; index += DISCOVERY_ELIGIBILITY_BATCH_SIZE) {
    chunks.push(missingIds.slice(index, index + DISCOVERY_ELIGIBILITY_BATCH_SIZE));
  }

  const chunkResults = chunks.map(chunk => {
    const request = fetchDiscoveryEligibilityChunk(chunk, signal);
    chunk.forEach(id => {
      const result = request.then(answer => answer?.has(id) ?? false);
      pendingDiscoveryEligibility.set(id, result);
      void result.finally(() => {
        if (pendingDiscoveryEligibility.get(id) === result) pendingDiscoveryEligibility.delete(id);
      });
    });
    return request.then(answer => {
      if (!answer) return;
      const expiresAt = Date.now() + DISCOVERY_ELIGIBILITY_TTL_MS;
      chunk.forEach(id => {
        const isEligible = answer.has(id);
        rememberDiscoveryEligibility(id, isEligible, expiresAt);
        if (isEligible) eligible.add(id);
      });
    });
  });

  await Promise.all([...chunkResults, ...waits]);
  return eligible;
}

function rememberDiscoveryEligibility(id: number, eligible: boolean, expiresAt: number): void {
  discoveryEligibilityCache.delete(id);
  discoveryEligibilityCache.set(id, { eligible, expiresAt });
  while (discoveryEligibilityCache.size > DISCOVERY_ELIGIBILITY_CACHE_LIMIT) {
    const oldest = discoveryEligibilityCache.keys().next().value;
    if (oldest === undefined) break;
    discoveryEligibilityCache.delete(oldest);
  }
}

/** Resolves the eligible IDs of one chunk, or null when the answer is unusable. */
async function fetchDiscoveryEligibilityChunk(
  chunk: readonly number[],
  signal?: AbortSignal,
): Promise<Set<number> | null> {
  try {
    const response = await scheduleFetch(
      `${RECOMMENDER_API}/api/songs/discovery-eligibility?ids=${chunk.join(',')}`,
      { cache: 'no-store', signal },
      'foreground',
    );
    if (!response.ok) return null;
    const payload = await response.json() as { items?: unknown };
    if (!Array.isArray(payload.items)) return null;
    return new Set(payload.items
      .filter((item): item is SongDiscoveryEligibilityItem => (
        typeof item === 'object'
        && item !== null
        && Number.isInteger((item as { songId?: unknown }).songId)
        && (item as { discoveryEligible?: unknown }).discoveryEligible === true
      ))
      .map(item => item.songId));
  } catch {
    return null;
  }
}

/** Remembers answers the server already gave (for example inside a combined feed response). */
export function primeDiscoveryEligibility(eligibleIds: Iterable<number>, ineligibleIds: Iterable<number> = []): void {
  const expiresAt = Date.now() + DISCOVERY_ELIGIBILITY_TTL_MS;
  for (const id of eligibleIds) rememberDiscoveryEligibility(id, true, expiresAt);
  for (const id of ineligibleIds) rememberDiscoveryEligibility(id, false, expiresAt);
}

export function clearDiscoveryEligibilityCache(): void {
  discoveryEligibilityCache.clear();
  pendingDiscoveryEligibility.clear();
}

export async function filterDiscoveryEligibleSongs(songs: readonly Song[]): Promise<Song[]> {
  const eligibleIds = await getDiscoveryEligibleSongIds(songs.map(song => song.id));
  return songs.filter(song => eligibleIds.has(song.id));
}

async function getSongDetailsWithConcurrency(ids: readonly number[], concurrency = 5): Promise<Song[]> {
  const queue = [...ids];
  const songsById = new Map<number, Song>();
  const worker = async () => {
    while (queue.length > 0) {
      const id = queue.shift();
      if (id === undefined) return;
      const song = await getSongById(id).catch(() => null);
      if (song) songsById.set(id, song);
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(Math.max(1, concurrency), queue.length) },
    () => worker(),
  ));
  return ids.map(id => songsById.get(id)).filter((song): song is Song => song !== undefined);
}

/**
 * 指数バックオフ付きfetch
 */
async function fetchWithRetry(
  url: string,
  retries = MAX_RETRIES,
  priority: RequestPriority = 'foreground',
  signal?: AbortSignal,
): Promise<Response> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await scheduleFetch(url, signal ? { signal } : undefined, priority);
      
      if (response.ok) return response;
      
      // 4xxエラーはリトライしない
      if (response.status >= 400 && response.status < 500) {
        if (response.status === 429) {
          const retryAfter = response.headers.get('retry-after');
          recordPerformanceMetric({
            name: 'api.rate-limit',
            startedAt: performanceNow(),
            detail: { url, retryAfter: retryAfter ?? '', status: response.status },
          });
        }
        const error = new Error(`API Error ${response.status}: ${response.statusText}`);
        error.name = 'DivaApiClientError';
        throw error;
      }
      
      // 5xxエラーはリトライ
      if (attempt < retries) {
        const delay = Math.pow(2, attempt) * 500;
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      
      throw new Error(`API Error ${response.status} after ${retries + 1} attempts`);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      if (error instanceof Error && error.name === 'DivaApiClientError') throw error;
      if (attempt === retries) throw error;
      const delay = Math.pow(2, attempt) * 500;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  
  throw new Error('Unreachable');
}

/**
 * URLパラメータを構築
 */
function buildSearchParams(params: Record<string, string | number | boolean | string[] | number[] | undefined>): string {
  const searchParams = new URLSearchParams();
  
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    
    if (Array.isArray(value)) {
      value.forEach(v => searchParams.append(key, String(v)));
    } else {
      searchParams.set(key, String(value));
    }
  }
  
  return searchParams.toString();
}

/**
 * 外部の再生回数（YouTube, NicoNico）をバックエンドから取得してマージする
 */
export async function attachExternalViews(songs: Song[]): Promise<Song[]> {
  if (!songs || songs.length === 0) return songs;
  const namedSongs = songs.map(withDefaultSongName);
  if (namedSongs.some((song, index) => song !== songs[index])) songs = namedSongs;
  const missingSongs = songs.filter(song => song.youtubeViews === undefined || song.nicoViews === undefined);
  if (missingSongs.length === 0) return songs;

  try {
    const ids = [...new Set(missingSongs.map(song => song.id))];
    const entries = await Promise.all(ids.map(async id => {
      const { value } = await cache.get<ExternalViewCounts | undefined>(
        `external-view:${id}`,
        () => requestExternalViews(id),
      );
      return [id, value] as const;
    }));
    const viewsMap = Object.fromEntries(entries) as Record<number, ExternalViewCounts | undefined>;
    return songs.map(song => {
      const views = viewsMap[song.id];
      if (views) {
        return { ...song, youtubeViews: views.youtubeViews, nicoViews: views.nicoViews };
      }
      return song;
    });
  } catch (e) {
    console.error('Failed to fetch external views', e);
  }
  return songs;
}

/**
 * 曲を検索
 */
export async function searchSongs(params: SongSearchParams): Promise<SongSearchResult> {
  const startedAt = performanceNow();
  const queryParams = buildSearchParams({
    query: params.query || '',
    'tagName[]': params.tagName,
    'tagId[]': params.tagId,
    sort: params.sort || 'FavoritedTimes',
    'songTypes': params.songTypes?.join(','),
    maxResults: params.maxResults || 24,
    start: params.start || 0,
    getTotalCount: params.getTotalCount ?? true,
    fields: params.fields || DEFAULT_FIELDS,
    lang: params.lang || DEFAULT_LANG,
    nameMatchMode: params.nameMatchMode || 'Auto',
    onlyWithPVs: params.onlyWithPVs ?? true,
    'artistId[]': (() => {
      const ids = [
        ...(params.artistId !== undefined ? [params.artistId] : []),
        ...(params.artistIds ?? []),
      ];
      return ids.length > 0 ? ids : undefined;
    })(),
    artistParticipationStatus: params.artistParticipationStatus,
    minBpm: params.minBpm,
    maxBpm: params.maxBpm,
  });

  const url = `${BASE_URL}/songs?${queryParams}`;
  const cacheKey = params.withViews === false ? `without-views:${url}` : url;
  const segments: PerformanceSegment[] = [];
  const { value, status } = await cache.get<SongSearchResult>(cacheKey, async () => {
    const fetchStartedAt = performanceNow();
    const response = await fetchWithRetry(url);
    const responseAt = performanceNow();
    const data: SongSearchResult = await response.json();
    const parsedAt = performanceNow();
    if (params.withViews !== false) data.items = await attachExternalViews(data.items);
    const enrichedAt = performanceNow();
    segments.push(
      { name: 'network', durationMs: responseAt - fetchStartedAt },
      { name: 'parse', durationMs: parsedAt - responseAt },
      { name: 'externalViews', durationMs: enrichedAt - parsedAt },
    );
    return data;
  });
  recordPerformanceMetric({
    name: 'search.vocadb',
    startedAt,
    segments,
    detail: {
      cache: status,
      query: params.query || '',
      start: params.start || 0,
      count: value.items.length,
    },
  });
  return value;
}

/**
 * 曲の詳細を取得
 */
export async function getSongById(id: number): Promise<Song> {
  const url = `${BASE_URL}/songs/${id}?fields=${DEFAULT_FIELDS},Tags&lang=${DEFAULT_LANG}`;
  const cacheKey = url;

  const detailCacheKey = `song-detail:${id}`;
  const cached = getCached<Song>(detailCacheKey) ?? getCached<Song>(cacheKey);
  if (cached) return cached;

  const { value } = await cache.get<Song>(detailCacheKey, async () => {
    try {
      const fromSbc = await requestFullSong(id);
      if (fromSbc) {
        setCache(cacheKey, fromSbc);
        return fromSbc;
      }
    } catch {
      // Older SBC versions do not expose the full-detail batch route.
    }

    const response = await fetchWithRetry(url);
    let data: Song = await response.json();
    const enriched = await attachExternalViews([data]);
    data = enriched[0];
    setCache(cacheKey, data);
    return data;
  });
  return value;
}

/**
 * 人気曲ランキングを取得
 */
export async function getTopSongs(
  durationHours: number = 720,
  maxResults: number = 24,
  start: number = 0,
): Promise<Song[]> {
  const queryParams = buildSearchParams({
    durationHours,
    maxResults,
    start,
    fields: DEFAULT_FIELDS,
    languagePreference: DEFAULT_LANG,
    filterBy: 'CreateDate',
  });

  const url = `${BASE_URL}/songs/toplisted?${queryParams}`;
  const cacheKey = url;
  
  const cached = getCached<Song[]>(cacheKey);
  if (cached) return cached;

  const response = await fetchWithRetry(url);
  let data: Song[] = await response.json();
  
  data = await attachExternalViews(data);
  
  setCache(cacheKey, data);
  return data;
}

export interface AlbumTrack {
  song: Song;
  discNumber: number;
  trackNumber: number;
}

function readAlbumCover(value: Record<string, unknown>): string | undefined {
  const direct = [value.coverUrl, value.mainPictureUrl, value.mainPicture]
    .find(candidate => typeof candidate === 'string');
  if (typeof direct === 'string') return direct;
  if (value.mainPicture && typeof value.mainPicture === 'object') {
    const nested = value.mainPicture as Record<string, unknown>;
    if (typeof nested.url === 'string') return nested.url;
    if (typeof nested.path === 'string') return nested.path;
  }
  return undefined;
}

export async function getAlbumsForSong(songId: number): Promise<AlbumSummary[]> {
  const url = `${BASE_URL}/songs/${songId}?fields=Albums&lang=${DEFAULT_LANG}`;
  const cacheKey = `albums-for-song:${songId}`;
  const cached = getCached<AlbumSummary[]>(cacheKey);
  if (cached) return cached;
  const response = await fetchWithRetry(url);
  const data = await response.json() as { albums?: unknown[] };
  const albums = (data.albums ?? []).flatMap(value => {
    if (!value || typeof value !== 'object') return [];
    const item = value as Record<string, unknown>;
    const id = typeof item.id === 'number' ? item.id : Number(item.id);
    if (!Number.isInteger(id) || id <= 0 || typeof item.name !== 'string') return [];
    return [{ id, name: item.name, releaseDate: typeof item.releaseDate === 'string' ? item.releaseDate : undefined, coverUrl: readAlbumCover(item) }];
  });
  setCache(cacheKey, albums);
  return albums;
}

export async function getAlbumTracks(albumId: number): Promise<{ album: AlbumSummary; tracks: AlbumTrack[] }> {
  const url = `${BASE_URL}/albums/${albumId}?fields=MainPicture,Names&lang=${DEFAULT_LANG}`;
  const tracksUrl = `${BASE_URL}/albums/${albumId}/tracks?fields=PVs,Artists,ThumbUrl&lang=${DEFAULT_LANG}`;
  const cacheKey = `album-tracks:${albumId}`;
  const cached = getCached<{ album: AlbumSummary; tracks: AlbumTrack[] }>(cacheKey);
  if (cached) return cached;
  const [response, tracksResponse] = await Promise.all([fetchWithRetry(url), fetchWithRetry(tracksUrl)]);
  const data = await response.json() as Record<string, unknown>;
  const tracksData = await tracksResponse.json() as unknown;
  const albumIdValue = typeof data.id === 'number' ? data.id : albumId;
  const album: AlbumSummary = {
    id: albumIdValue,
    name: typeof data.name === 'string' ? data.name : `アルバム ${albumId}`,
    releaseDate: typeof data.releaseDate === 'string' ? data.releaseDate : undefined,
    coverUrl: readAlbumCover(data),
  };
  const rawTracks = Array.isArray(tracksData)
    ? tracksData
    : tracksData && typeof tracksData === 'object' && Array.isArray((tracksData as Record<string, unknown>).tracks)
      ? (tracksData as Record<string, unknown>).tracks as unknown[]
      : Array.isArray(data.tracks) ? data.tracks : [];
  const tracks = rawTracks.flatMap(value => {
    if (!value || typeof value !== 'object') return [];
    const item = value as Record<string, unknown>;
    const rawSong = item.song && typeof item.song === 'object' ? item.song : item;
    const songRecord = rawSong && typeof rawSong === 'object' ? rawSong as Record<string, unknown> : undefined;
    const songId = typeof item.songId === 'number' ? item.songId : Number(item.songId);
    const songRecordId = songRecord ? Number(songRecord.id) : NaN;
    const id = Number.isInteger(songId) && songId > 0
      ? songId
      : Number.isInteger(songRecordId) && songRecordId > 0 ? songRecordId : undefined;
    if (!id) return [];
    const discNumber = typeof item.discNumber === 'number' ? item.discNumber : 1;
    const trackNumber = typeof item.trackNumber === 'number' ? item.trackNumber : (typeof item.track === 'number' ? item.track : 0);
    return [{ songId: id, discNumber, trackNumber }];
  });
  const songs = await Promise.all(tracks.map(track => getSongById(track.songId).catch(() => null)));
  const result = tracks.flatMap((track, index) => songs[index] ? [{ song: songs[index] as Song, discNumber: track.discNumber, trackNumber: track.trackNumber }] : []);
  result.sort((a, b) => a.discNumber - b.discNumber || a.trackNumber - b.trackNumber || a.song.id - b.song.id);
  const output = { album, tracks: result };
  setCache(cacheKey, output);
  return output;
}

export async function getTrendingSongs(
  days = 30,
  maxResults = 24,
  start = 0,
  mode: 'growth' | 'alltime' | 'weekly' | 'pace' | 'popular' | 'surge' | 'recent' | 'deep' = 'growth',
  seed = 0,
  globalFilters?: GlobalFilterSettings,
  priority: RequestPriority = 'foreground',
): Promise<Song[]> {
  const params = new URLSearchParams({
    days: String(days),
    start: String(start),
    maxResults: String(maxResults),
    mode,
    seed: String(Math.max(0, Math.floor(seed)) % 64),
  });
  if (globalFilters?.enabled) {
    if (globalFilters.minYoutubeViews > 0) {
      params.set('minYoutubeViews', String(globalFilters.minYoutubeViews));
    }
    if (globalFilters.minNicoViews > 0) {
      params.set('minNicoViews', String(globalFilters.minNicoViews));
    }
    if (globalFilters.excludedSongTypes.length > 0) {
      params.set('excludeSongTypes', globalFilters.excludedSongTypes.join(','));
    }
  }
  const url = `${RECOMMENDER_API}/api/songs/trending?${params}`;
  const cacheKey = `trending:${url}`;

  const cached = getCached<Song[]>(cacheKey);
  if (cached) return cached;

  if (await isRecommenderAvailable()) {
    // Home can ask for the same page twice while its context settles; both share one request.
    let request = trendingRequests.get(cacheKey);
    if (!request) {
      const started = fetchTrendingFromRecommender(url, cacheKey, priority);
      trendingRequests.set(cacheKey, started);
      void started.finally(() => {
        if (trendingRequests.get(cacheKey) === started) trendingRequests.delete(cacheKey);
      });
      request = started;
    }
    const items = await request;
    if (items) return items;
  }

  return getTopSongs(168, maxResults, start);
}

/** One trending page from the SBC, or null when the caller falls back to VocaDB. */
async function fetchTrendingFromRecommender(
  url: string,
  cacheKey: string,
  priority: RequestPriority,
): Promise<Song[] | null> {
  try {
    const res = await scheduleFetch(url, undefined, priority);
    if (!res.ok) return null;
    const data: SongSearchResult = await res.json();
    const items = data.items.map(withDefaultSongName);
    setCache(cacheKey, items);
    return items;
  } catch {
    _recommenderAvailable = false;
    _recommenderCheckedAt = Date.now();
    return null;
  }
}

/**
 * アーティスト名でアーティストを検索し、クエリに近いアーティストを返す。
 * 曲名検索ではなくアーティスト検索にフォールバックするために使用。
 */
export async function findArtistByName(query: string): Promise<Artist | null> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return null;

  // nameMatchMode=Exact + artistTypes=Producer,Circle で完全一致のプロデューサーを優先検索
  // UTAUや絵師など非プロデューサーが先にヒットする問題を防ぐ
  const queryParams = buildSearchParams({
    query: trimmed,
    maxResults: 5,
    nameMatchMode: 'Exact',
    lang: DEFAULT_LANG,
  });

  // artistTypes で Producer / Circle / Band に絞り込む（UTAU・Illustrator などを除外）
  // sort=SongCount: 同名アーティストが複数いる場合、最も曲が多い（本命の）アーティストを優先
  const url = `${BASE_URL}/artists?${queryParams}&artistTypes=Producer%2CCircle%2CBand&sort=SongCount`;
  const cacheKey = `artist:${url}`;

  const cached = getCached<ArtistSearchResult>(cacheKey);
  const data = cached ?? await (async () => {
    const response = await fetchWithRetry(url);
    const result: ArtistSearchResult = await response.json();
    setCache(cacheKey, result);
    return result;
  })();

  // プライマリ名が完全一致するものを優先、なければ先頭を返す
  const exactPrimary = data.items.find(
    a => a.name.toLowerCase() === trimmed.toLowerCase()
  );
  return exactPrimary ?? (data.items.length > 0 ? data.items[0] : null);
}

/**
 * ボーカリスト（Vocaloid / UTAU / CeVIO など）を名前で検索してサジェスト用リストを返す。
 */
const VOCALIST_ARTIST_TYPES = encodeURIComponent(VOCALIST_SEARCH_ARTIST_TYPES.join(','));

export async function searchVocalistsByName(query: string, maxResults = 20): Promise<Artist[]> {
  const trimmed = query.trim();
  if (trimmed.length < 1) return [];

  const queryParams = buildSearchParams({
    query: trimmed,
    maxResults,
    nameMatchMode: 'StartsWith',
    lang: DEFAULT_LANG,
  });

  const url = `${BASE_URL}/artists?${queryParams}&artistTypes=${VOCALIST_ARTIST_TYPES}`;
  const cacheKey = `vocalist:${url}`;

  const cached = getCached<ArtistSearchResult>(cacheKey);
  const data = cached ?? await (async () => {
    const response = await fetchWithRetry(url);
    const result: ArtistSearchResult = await response.json();
    setCache(cacheKey, result);
    return result;
  })();

  return rankArtistsByName(data.items, trimmed);
}

/** Groups voicebank variants such as ずんだもん (VOICEPEAK) under one singer query. */
export function selectVocalistVariants(artists: Artist[], query: string): Artist[] {
  const normalizedQuery = query.normalize('NFKC').trim().toLocaleLowerCase('ja-JP');
  if (!normalizedQuery) return [];
  return artists.filter(artist => {
    const normalizedName = artist.name.normalize('NFKC').trim().toLocaleLowerCase('ja-JP');
    return normalizedName === normalizedQuery
      || normalizedName.startsWith(`${normalizedQuery} `)
      || normalizedName.startsWith(`${normalizedQuery} (`);
  });
}

export type SearchSuggestion =
  | { kind: 'song'; id: number; label: string; sublabel: string; song: Song }
  | { kind: 'producer'; id: number; label: string; sublabel: string; artist: Artist }
  | { kind: 'vocalist'; id: number; label: string; sublabel: string; artist: Artist };

const PRODUCER_ARTIST_TYPES = 'Producer%2CCircle%2CBand';
/** VocaDB sorts by song count only, so ask for enough names to find the one that was typed. */
const NAME_CANDIDATES = 20;
const SUGGESTED_ARTISTS = 4;

function normalizeArtistQuery(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('ja-JP').replace(/[\s・._-]+/g, '');
}

/** 0: the name, 1: another name of the artist, 2: starts with it, 3: contains it, 4: only another name is similar. */
function artistNameRank(artist: Artist, query: string): number {
  const normalizedQuery = normalizeArtistQuery(query);
  const normalizedName = normalizeArtistQuery(artist.name);
  if (normalizedName === normalizedQuery) return 0;
  if (artist.additionalNames?.split(',').some(name => normalizeArtistQuery(name) === normalizedQuery)) return 1;
  if (normalizedName.startsWith(normalizedQuery)) return 2;
  return normalizedName.includes(normalizedQuery) ? 3 : 4;
}

/** The query is this artist's name or one of their other names (Kikuo for きくお, 米津玄師 for ハチ). */
function isArtistNamed(artist: Artist, query: string): boolean {
  return artistNameRank(artist, query) <= 1;
}

/** APIの曲数順だけに依存せず、入力名との一致度を最優先する。 */
export function rankArtistsByName(artists: Artist[], query: string): Artist[] {
  return artists
    .map((artist, index) => ({ artist, rank: artistNameRank(artist, query), index }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(item => item.artist);
}

/** Artists with a name (or other name) that starts with the query, the one with the most songs first. */
async function fetchArtistsByName(
  query: string,
  artistTypes: string,
  maxResults: number,
  cachePrefix: string,
): Promise<Artist[]> {
  const trimmed = query.trim();
  if (trimmed.length < 1) return [];

  const queryParams = buildSearchParams({
    query: trimmed,
    maxResults,
    nameMatchMode: 'StartsWith',
    lang: DEFAULT_LANG,
  });

  const url = `${BASE_URL}/artists?${queryParams}&artistTypes=${artistTypes}&sort=SongCount&fields=AdditionalNames`;
  const cacheKey = `${cachePrefix}:${url}`;

  const cached = getCached<ArtistSearchResult>(cacheKey);
  const data = cached ?? await (async () => {
    const response = await fetchWithRetry(url);
    const result: ArtistSearchResult = await response.json();
    setCache(cacheKey, result);
    return result;
  })();

  return data.items;
}

async function searchArtistsByName(
  query: string,
  artistTypes: string,
  maxResults: number,
  cachePrefix: string,
): Promise<Artist[]> {
  return rankArtistsByName(await fetchArtistsByName(query, artistTypes, maxResults, cachePrefix), query);
}

export async function searchProducersByName(query: string, maxResults = 8): Promise<Artist[]> {
  return searchArtistsByName(query, PRODUCER_ARTIST_TYPES, maxResults, 'producer');
}

/** 作曲・作詞・絵・動画・演奏など、役割を問わず参加者候補を検索する。 */
export async function searchCreditArtistsByName(query: string, maxResults = 12): Promise<Artist[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const queryParams = buildSearchParams({
    query: trimmed,
    maxResults,
    nameMatchMode: 'StartsWith',
    lang: DEFAULT_LANG,
  });
  const url = `${BASE_URL}/artists?${queryParams}&sort=SongCount`;
  const cacheKey = `credit-artist:${url}`;
  const cached = getCached<ArtistSearchResult>(cacheKey);
  const data = cached ?? await (async () => {
    const response = await fetchWithRetry(url);
    const result: ArtistSearchResult = await response.json();
    setCache(cacheKey, result);
    return result;
  })();
  return rankArtistsByName(data.items, trimmed);
}

/**
 * Resolve a producer entered in the dedicated producer-search mode.
 *
 * VocaDB sorts prefix matches by song count, so the exact match is not
 * necessarily the first API result (for example, "MIMI" may be preceded by
 * another producer). Fetch enough candidates before applying our exact-name
 * ranking instead of asking the API for a single result.
 */
export async function resolveProducerByName(query: string): Promise<Artist | null> {
  const producers = await searchProducersByName(query, NAME_CANDIDATES);
  return producers[0] ?? null;
}

/**
 * The producer people usually mean when the exact match `found` has next to no songs: 「deco」 is a
 * producer with two songs, but also how DECO*27 starts. VocaDB lists the producers by song count, so
 * one listed before `found` has more songs.
 */
export async function findBetterKnownNamesake(query: string, found: { id: number }): Promise<Artist | null> {
  const artists = await fetchArtistsByName(query, PRODUCER_ARTIST_TYPES, NAME_CANDIDATES, 'producer');
  const normalizedQuery = normalizeArtistQuery(query);
  const best = artists.find(artist => (
    artist.id === found.id || normalizeArtistQuery(artist.name).startsWith(normalizedQuery)
  ));
  return best && best.id !== found.id ? best : null;
}

/**
 * 検索バー用サジェスト候補を取得する。
 * 曲名、P/サークル/バンド、シンガーを並行取得し、UI側でそのまま選べる形にする。
 */
export async function getSearchSuggestions(query: string): Promise<SearchSuggestion[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];

  const [songResult, producers, vocalists] = await Promise.all([
    searchSongs({
      query: trimmed,
      sort: 'FavoritedTimes',
      maxResults: 5,
      start: 0,
      getTotalCount: false,
      onlyWithPVs: true,
      nameMatchMode: 'Auto',
      // The suggestions show no view counts, so do not wait for them.
      withViews: false,
    }),
    searchArtistsByName(trimmed, PRODUCER_ARTIST_TYPES, NAME_CANDIDATES, 'producer'),
    searchArtistsByName(trimmed, VOCALIST_ARTIST_TYPES, NAME_CANDIDATES, 'suggest-vocalist'),
  ]);

  const suggestions: SearchSuggestion[] = [];
  const seen = new Set<string>();

  for (const song of songResult.items) {
    const key = `song:${song.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Sub labels are data only (artist line / artist type); the search box builds and
    // translates the visible text (e.g. 「ボカロP」 from the type).
    suggestions.push({
      kind: 'song',
      id: song.id,
      label: song.name,
      sublabel: song.artistString,
      song,
    });
  }

  for (const artist of producers.slice(0, SUGGESTED_ARTISTS)) {
    const key = `producer:${artist.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    suggestions.push({
      kind: 'producer',
      id: artist.id,
      label: artist.name,
      sublabel: artist.artistType,
      artist,
    });
  }

  for (const artist of vocalists.slice(0, SUGGESTED_ARTISTS)) {
    const key = `vocalist:${artist.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    suggestions.push({
      kind: 'vocalist',
      id: artist.id,
      label: artist.name,
      sublabel: artist.artistType,
      artist,
    });
  }

  // A typed artist name comes first; a song with exactly that title still goes before it, as in the search itself.
  const isNamed = (suggestion: SearchSuggestion) => suggestion.kind === 'song'
    ? hasExactSongTitleMatch([suggestion.song], trimmed)
    : isArtistNamed(suggestion.artist, trimmed);
  const named = suggestions.filter(isNamed);
  return [...named, ...suggestions.filter(suggestion => !isNamed(suggestion))].slice(0, 10);
}

/**
 * 関連曲を取得（サジェスト・連続再生用）
 * /api/songs/{id}/related: likeMatches / artistMatches / tagMatches を結合して返す
 */
interface RelatedSongsResponse {
  likeMatches: Song[];
  artistMatches: Song[];
  tagMatches: Song[];
}

export async function getRelatedSongs(id: number): Promise<Song[]> {
  const url = `${BASE_URL}/songs/${id}/related?fields=${DEFAULT_FIELDS}&lang=${DEFAULT_LANG}`;
  const cacheKey = `related:${url}`;

  const cached = getCached<RelatedSongsResponse>(cacheKey);
  const data = cached ?? await (async () => {
    const response = await fetchWithRetry(url);
    const result: RelatedSongsResponse = await response.json();
    setCache(cacheKey, result);
    return result;
  })();

  // likeMatches → artistMatches → tagMatches の優先順位で重複排除
  const seen = new Set<number>();
  let result: Song[] = [];
  for (const song of [...data.likeMatches, ...data.artistMatches, ...data.tagMatches]) {
    if (!seen.has(song.id)) {
      seen.add(song.id);
      result.push(song);
    }
  }
  
  result = await attachExternalViews(result);
  return result;
}

/**
 * ローカル推薦バックエンド API (オプション)
 * backend/ の C# API が localhost:5000 で動作している場合に使用。
 * 利用できない場合は VocaDB の /related にフォールバックする。
 */

interface RecommendItem {
  songId:  number;
  name:    string;
  artist:  string;
  score:   number;
  reason:  string;
}

interface RecommendResponse {
  items: RecommendItem[];
  error: string | null;
  cards?: Song[];
}

let _recommenderAvailable: boolean | null = null;
let _recommenderCheckPromise: Promise<boolean> | null = null;
let _recommenderCheckedAt = 0;
const RECOMMENDER_CHECK_TTL = 30_000;

function startRecommenderCheck(): Promise<boolean> {
  // 並行呼び出しでも1回だけヘルスチェックを実行
  if (!_recommenderCheckPromise) {
    _recommenderCheckPromise = (async () => {
      const available = await checkBackendHealth({ baseUrl: RECOMMENDER_API });
      _recommenderAvailable = available;
      _recommenderCheckedAt = Date.now();
      return available;
    })().finally(() => {
      _recommenderCheckPromise = null;
    });
  }
  return _recommenderCheckPromise;
}

/**
 * The recommender is assumed up until a request or a readiness check says otherwise, so the
 * first recommendation does not wait for an extra round trip. A failed request marks it down
 * (each caller below), and only then does the next call wait for a fresh readiness answer.
 */
async function isRecommenderAvailable(): Promise<boolean> {
  const fresh = Date.now() - _recommenderCheckedAt < RECOMMENDER_CHECK_TTL;
  if (_recommenderAvailable === false) {
    return fresh ? false : startRecommenderCheck();
  }
  if (_recommenderAvailable === null || !fresh) void startRecommenderCheck().catch(() => undefined);
  return true;
}

export interface MultiRecommendationSeed {
  songId: number;
  weight: number;
}

export interface DigRecommendationSeed {
  songId: number;
  weight: number;
}

interface DigRecommendationResponse {
  items: unknown[];
  error?: string | null;
}

function isSongPayload(value: unknown): value is Song {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { id?: unknown }).id === 'number'
    && typeof (value as { name?: unknown }).name === 'string';
}

export function buildDigRecommendationRequest(
  seeds: DigRecommendationSeed[],
  count: number,
  excludeSongIds: number[],
  offset: number,
  generationSeed: number,
  globalFilters?: GlobalFilterSettings,
) {
  const normalizedSeeds = seeds
    .filter(seed => Number.isInteger(seed.songId) && seed.songId > 0 && Number.isFinite(seed.weight) && seed.weight > 0)
    .slice(0, 24);
  return {
    seeds: normalizedSeeds,
    count: Math.min(100, Math.max(1, count)),
    offset: Math.max(0, offset),
    generationSeed,
    excludeSongIds: excludeSongIds.slice(0, 500),
    minYoutubeViews: globalFilters?.enabled ? globalFilters.minYoutubeViews : 0,
    minNicoViews: globalFilters?.enabled ? globalFilters.minNicoViews : 0,
    excludedSongTypes: globalFilters?.enabled ? globalFilters.excludedSongTypes : [],
    vocalistFilters: globalFilters?.enabled
      ? globalFilters.vocalistFilters.map(filter => ({ id: filter.id, variantGroup: filter.variantGroup }))
      : [],
    vocalistMatchMode: globalFilters?.vocalistMatchMode ?? 'Any',
  };
}

/** Fetches a privacy-preserving, quality-filtered discovery page for Dig. */
export async function getDigRecommendedSongs(
  seeds: DigRecommendationSeed[],
  count = 100,
  excludeSongIds: number[] = [],
  offset = 0,
  generationSeed = 0,
  globalFilters?: GlobalFilterSettings,
): Promise<Song[]> {
  if (await isRecommenderAvailable()) {
    try {
      const res = await scheduleFetch(`${RECOMMENDER_API}/api/recommend/dig`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildDigRecommendationRequest(
          seeds, count, excludeSongIds, offset, generationSeed, globalFilters,
        )),
      }, 'foreground');
      if (res.ok) {
        const data: DigRecommendationResponse = await res.json();
        if (!data.error && Array.isArray(data.items)) {
          const directSongs = data.items.filter(isSongPayload);
          if (directSongs.length > 0) return attachExternalViews(directSongs);
          const ids = data.items
            .filter(item => typeof item === 'object' && item !== null && typeof (item as { songId?: unknown }).songId === 'number')
            .map(item => (item as { songId: number }).songId);
          if (ids.length > 0) {
            return getSongsByIds(ids);
          }
        }
        return [];
      }
    } catch (error) {
      throw error instanceof Error ? error : new Error('Dig recommendation failed');
    }
  }

  throw new Error('Dig recommendation backend is unavailable');
}

/**
 * Recommendation lists are deterministic per seed and request window, so an identical request
 * within five minutes (Home's next pages, the same song's page again) reuses the answer.
 */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new DOMException('Request was aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new DOMException('Request was aborted', 'AbortError'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function loadRecommendationWindow(
  path: '/api/recommend' | '/api/recommend/audio',
  params: Record<string, string>,
  offset: number,
  count: number,
  signal?: AbortSignal,
): Promise<Song[]> {
  const key = recommendationWindowKey(path, params, offset, count);
  const { value } = await abortable(cache.get<Song[]>(key, async () => {
    // Shared by every caller, so it is not tied to one caller's AbortSignal.
    const res = await scheduleFetch(`${RECOMMENDER_API}${key}`, undefined, 'foreground');
    if (!res.ok) throw new Error(`Recommendation request failed: ${res.status}`);
    const data = await res.json() as { items?: { songId: number }[]; cards?: unknown; error?: string | null };
    // An unknown seed answers with an error and no items: an empty list, not an outage.
    if (data.error) return [];
    const cards = readCompactCards(data.cards);
    if (cards) return cards;
    const ids = (data.items ?? []).map(item => item.songId);
    return ids.length > 0 ? getSongsByIds(ids) : [];
  }), signal);
  return value;
}

function recommendationWindowKey(path: '/api/recommend' | '/api/recommend/audio', params: Record<string, string>, offset: number, count: number): string {
  return `${path}?${new URLSearchParams({ ...params, count: String(count), offset: String(offset), cards: 'true' })}`;
}

export interface HomeFeedRequest {
  knownIds: number[];
  seedCandidates: number[];
  window: number;
}

export interface HomeFeed {
  seeds: number[];
}

/** Saved by Home so startup.js can send the next start's request before React loads. */
export const HOME_FEED_REQUEST_STORAGE_KEY = 'diva-home-feed-request';

declare global {
  interface Window {
    __DIVA_STARTUP_HOME_FEED__?: { body: string; seedCandidates: string; response: Promise<Response> };
  }
}

/**
 * Home's personal sources in one request: eligibility of the known songs, the seeds and their
 * recommendation windows. The answer primes the caches the regular calls read, so Home's code
 * path stays the same; null (old API, outage) leaves those calls to fetch as before.
 */
/** Until this time (ms) the API is known not to have the combined endpoint; startup.js reads it too. */
export const HOME_FEED_UNSUPPORTED_UNTIL_KEY = 'diva-home-feed-unsupported-until';
const HOME_FEED_UNSUPPORTED_RETRY_MS = 60 * 60 * 1000;

function homeFeedKnownUnsupported(): boolean {
  try {
    return Number(localStorage.getItem(HOME_FEED_UNSUPPORTED_UNTIL_KEY) ?? 0) > Date.now();
  } catch {
    return false;
  }
}

export async function getHomeFeed(request: HomeFeedRequest): Promise<HomeFeed | null> {
  if (request.seedCandidates.length === 0 || request.knownIds.length > 5000) return null;
  // An older API answers 404: skip the extra round trip for an hour instead of paying it each load.
  if (homeFeedKnownUnsupported()) return null;
  if (!await isRecommenderAvailable()) return null;
  const body = JSON.stringify(request);
  try {
    localStorage.setItem(HOME_FEED_REQUEST_STORAGE_KEY, body);
  } catch { /* Storage full or unavailable: the next start sends the request after React. */ }

  // startup.js sent last session's request; its seeds decide the recommendations, so it can be
  // used when they still match. Songs added since are checked by the regular eligibility call.
  const startup = typeof window === 'undefined' ? undefined : window.__DIVA_STARTUP_HOME_FEED__;
  if (startup) delete window.__DIVA_STARTUP_HOME_FEED__;
  let checkedIds = request.knownIds;
  let response: Response;
  try {
    if (startup && startup.seedCandidates === JSON.stringify(request.seedCandidates)) {
      response = await startup.response;
      checkedIds = (JSON.parse(startup.body) as HomeFeedRequest).knownIds;
    } else {
      response = await scheduleFetch(`${RECOMMENDER_API}/api/recommend/home-feed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      }, 'foreground');
    }
    if (response.status === 404 || response.status === 405) {
      try {
        localStorage.setItem(HOME_FEED_UNSUPPORTED_UNTIL_KEY, String(Date.now() + HOME_FEED_UNSUPPORTED_RETRY_MS));
      } catch { /* Storage unavailable: the next load asks again. */ }
      return null;
    }
    if (!response.ok) return null;
    const data = await response.json() as {
      seeds?: number[];
      ineligibleIds?: number[];
      recommendations?: { seed: number; ids: number[] }[];
      audio?: { seed: number; ids: number[] };
      cards?: unknown;
    };
    const cards = readCompactCards(data.cards);
    if (!cards || !Array.isArray(data.seeds) || !Array.isArray(data.ineligibleIds)) return null;
    const cardsById = new Map(cards.map(song => [song.id, song]));
    const songsFor = (ids: number[]) => ids.flatMap(id => cardsById.get(id) ?? []);
    const ineligible = new Set(data.ineligibleIds);
    primeDiscoveryEligibility(
      [...checkedIds.filter(id => !ineligible.has(id)), ...cards.map(song => song.id)],
      ineligible,
    );
    for (const item of data.recommendations ?? []) {
      cache.set(recommendationWindowKey('/api/recommend', { songId: String(item.seed), sessionProgress: '0' }, 0, request.window), songsFor(item.ids));
    }
    if (data.audio?.seed) {
      cache.set(recommendationWindowKey('/api/recommend/audio', { songId: String(data.audio.seed) }, 0, request.window), songsFor(data.audio.ids));
    }
    return { seeds: data.seeds };
  } catch {
    return null;
  }
}

/**
 * 推薦曲を取得 (バックエンドAPIまたはVocaDBにフォールバック)
 */
export async function getRecommendedSongs(
  seedSongId: number,
  count = 10,
  sessionProgress = 0.0,
  ratings?: Record<string, number>,
  offset = 0,
  signal?: AbortSignal,
): Promise<Song[]> {
  void ratings;
  // ローカルバックエンドを優先
  if (await isRecommenderAvailable()) {
    try {
      const songs = await loadRecommendationWindow(
        '/api/recommend',
        { songId: String(seedSongId), sessionProgress: String(sessionProgress) },
        offset,
        count,
        signal,
      );
      if (songs.length > 0 || offset > 0) return songs;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      _recommenderAvailable = false; // 次回からフォールバック
      _recommenderCheckedAt = Date.now();
    }
  }

  // フォールバック: VocaDB /related
  const fallback = await getRelatedSongs(seedSongId);
  return fallback.slice(offset, offset + count);
}

/**
 * Sends only temporary seed IDs and exclusions to the SBC. Older SBC versions
 * transparently fall back to the existing per-seed endpoint.
 */
export async function getMultiRecommendedSongs(
  seeds: MultiRecommendationSeed[],
  count = 30,
  excludeSongIds: number[] = [],
  offset = 0,
): Promise<Song[]> {
  const normalizedSeeds = seeds
    .filter(seed => Number.isInteger(seed.songId) && seed.songId > 0 && Number.isFinite(seed.weight) && seed.weight > 0)
    .slice(0, 8);
  if (normalizedSeeds.length === 0) return [];

  if (await isRecommenderAvailable()) {
    try {
      const res = await scheduleFetch(`${RECOMMENDER_API}/api/recommend/multi`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seeds: normalizedSeeds,
          count,
          offset,
          excludeSongIds: excludeSongIds.slice(0, 500),
        }),
      }, 'foreground');
      if (res.ok) {
        const data: RecommendResponse = await res.json();
        if (!data.error && data.items.length > 0) {
          return getSongsByIds(data.items.map(item => item.songId));
        }
      }
    } catch {
      // The existing per-seed path below remains available even if an older
      // SBC does not provide the multi-seed endpoint yet.
    }
  }

  const results = await Promise.all(normalizedSeeds.map(async seed => ({
    weight: seed.weight,
    songs: await getRecommendedSongs(seed.songId, count, 0.0, undefined, offset),
  })));
  const scoreBySongId = new Map<number, { song: Song; score: number }>();
  const excluded = new Set(excludeSongIds);
  normalizedSeeds.forEach(seed => excluded.add(seed.songId));
  for (const { weight, songs } of results) {
    songs.forEach((song, index) => {
      if (excluded.has(song.id)) return;
      const current = scoreBySongId.get(song.id) ?? { song, score: 0 };
      current.score += weight / (60 + index + 1);
      scoreBySongId.set(song.id, current);
    });
  }
  return [...scoreBySongId.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, count)
    .map(entry => entry.song);
}

/**
 * ローカルバックエンド経由で同一プロデューサーの曲を取得
 * バックエンド不可時は VocaDB artistId 検索にフォールバック
 */
interface ProducerSongItem { songId: number; name: string; artistString: string; }
interface ProducerSongResponse { items: ProducerSongItem[]; cards?: Song[]; }

export async function getSongsByProducerFromBackend(
  seedSongId: number,
  producerIds: number[],
  count = 20,
  offset = 0,
  signal?: AbortSignal,
): Promise<Song[]> {
  if (await isRecommenderAvailable()) {
    try {
      const params = new URLSearchParams({
        songId: String(seedSongId),
        count:  String(count),
        offset: String(offset),
        cards: 'true',
      });
      const res = await scheduleFetch(`${RECOMMENDER_API}/api/recommend/producer?${params}`, signal ? { signal } : undefined, 'foreground');
      if (res.ok) {
        const data: ProducerSongResponse = await res.json();
        if (Array.isArray(data.cards) && data.cards.every(isSongPayload)) return data.cards.map(withDefaultSongName);
        if (data.items.length > 0) {
          return getSongsByIds(data.items.map(item => item.songId));
        }
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      _recommenderAvailable = false;
      _recommenderCheckedAt = Date.now();
    }
  }
  // フォールバック: VocaDB artistId 検索
  if (producerIds.length === 0) return [];
  const { items } = await getSongsByProducer(producerIds, seedSongId, count, offset);
  return items;
}

/**
 * 同一プロデューサーの他の曲を取得
 * producerIds: Song.artists から category=Producer の artist.id を抽出して渡す
 */
export async function getSongsByProducer(
  producerIds: number[],
  excludeId: number,
  maxResults = 20,
  start = 0,
): Promise<{ items: Song[]; totalCount: number }> {
  if (producerIds.length === 0) return { items: [], totalCount: 0 };
  // 最初のプロデューサーIDで検索（複数の場合は最も重要なもの優先）
  const params = buildSearchParams({
    'artistId[]': producerIds[0],
    sort: 'FavoritedTimes',
    maxResults,
    start,
    getTotalCount: true,
    fields: DEFAULT_FIELDS,
    lang: DEFAULT_LANG,
    onlyWithPVs: true,
  });
  const url = `${BASE_URL}/songs?${params}`;
  const cacheKey = `producer:${url}`;

  const cached = getCached<SongSearchResult>(cacheKey);
  const data = cached ?? await (async () => {
    const response = await fetchWithRetry(url);
    const result: SongSearchResult = await response.json();
    result.items = await attachExternalViews(result.items);
    setCache(cacheKey, result);
    return result;
  })();

  const items = data.items.filter(s => s.id !== excludeId);
  return { items, totalCount: data.totalCount };
}

/**
 * タグベースの類似曲を取得（VocaDB タグ ID で絞り込み）
 */
export async function getSongsByTags(
  tagIds: number[],
  excludeId: number,
  maxResults = 20,
  start = 0,
): Promise<{ items: Song[]; totalCount: number }> {
  if (tagIds.length === 0) return { items: [], totalCount: 0 };
  const params = buildSearchParams({
    'tagId[]': tagIds.slice(0, 3), // 上位3タグに絞る
    sort: 'FavoritedTimes',
    maxResults,
    start,
    getTotalCount: true,
    fields: DEFAULT_FIELDS,
    lang: DEFAULT_LANG,
    onlyWithPVs: true,
  });
  const url = `${BASE_URL}/songs?${params}`;
  const cacheKey = `tags:${url}`;

  const cached = getCached<SongSearchResult>(cacheKey);
  const data = cached ?? await (async () => {
    const response = await fetchWithRetry(url);
    const result: SongSearchResult = await response.json();
    result.items = await attachExternalViews(result.items);
    setCache(cacheKey, result);
    return result;
  })();

  const items = data.items.filter(s => s.id !== excludeId);
  return { items, totalCount: data.totalCount };
}

/**
 * Qdrant ハイブリッドベクトルによる音響類似曲取得
 * バックエンドが利用不可の場合は VocaDB /related にフォールバック
 */
interface SimilarItem { songId: number; name: string; artist: string; score: number; relatedEvidence?: string[]; }
interface SimilarResponse { items: SimilarItem[]; cards?: Song[]; }

function readCompactCards(cards: unknown): Song[] | null {
  if (!Array.isArray(cards) || !cards.every(isSongPayload)) return null;
  return cards.map(withDefaultSongName);
}

export async function getSimilarSongs(
  seedSongId: number,
  count = 20,
  offset = 0,
  signal?: AbortSignal,
): Promise<Song[]> {
  if (await isRecommenderAvailable()) {
    try {
      const params = new URLSearchParams({
        songId: String(seedSongId),
        count:  String(count),
        offset: String(offset),
        cards: 'true',
      });
      const res = await scheduleFetch(`${RECOMMENDER_API}/api/recommend/similar?${params}`, signal ? { signal } : undefined, 'foreground');
      if (res.ok) {
        const data: SimilarResponse = await res.json();
        const cards = readCompactCards(data.cards);
        if (cards) return cards;
        if (data.items.length > 0) {
          return getSongsByIds(data.items.map(item => item.songId));
        }
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      _recommenderAvailable = false;
      _recommenderCheckedAt = Date.now();
    }
  }
  // フォールバック: VocaDB /related は全件一括（offset/pagination なし）
  // offset=0 のページだけ全件返す
  if (offset === 0) return getRelatedSongs(seedSongId);
  return [];
}

/**
 * メタデータベクトルのみによる類似検索 (関連曲タブ)
 * バックエンドが利用不可の場合は VocaDB /related にフォールバック
 */
export async function getMetadataSimilarSongs(
  seedSongId: number,
  count = 20,
  offset = 0,
  signal?: AbortSignal,
): Promise<Song[]> {
  if (await isRecommenderAvailable()) {
    try {
      const params = new URLSearchParams({
        songId: String(seedSongId),
        count:  String(count),
        offset: String(offset),
        cards: 'true',
      });
      const res = await scheduleFetch(`${RECOMMENDER_API}/api/recommend/metadata?${params}`, signal ? { signal } : undefined, 'foreground');
      if (res.ok) {
        const data: SimilarResponse = await res.json();
        const cards = readCompactCards(data.cards);
        if (cards) return cards;
        if (data.items.length > 0) {
          return getSongsByIds(data.items.map(item => item.songId));
        }
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      _recommenderAvailable = false;
      _recommenderCheckedAt = Date.now();
    }
  }
  if (offset === 0) return getRelatedSongs(seedSongId);
  return [];
}

/**
 * 音響ベクトルのみによる類似検索 (deep dig タブ)
 * バックエンドで音響特徴が見つからない場合は空配列を返し、フロントエンドで未対応表示を行う
 */
export async function getAudioSimilarSongs(
  seedSongId: number,
  count = 20,
  offset = 0,
  signal?: AbortSignal,
): Promise<Song[]> {
  if (await isRecommenderAvailable()) {
    try {
      return await loadRecommendationWindow(
        '/api/recommend/audio',
        { songId: String(seedSongId) },
        offset,
        count,
        signal,
      );
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      _recommenderAvailable = false;
      _recommenderCheckedAt = Date.now();
    }
  }
  return [];
}

/**
 * 暗黙的フィードバック送信 (再生完了率 / キュー削除)
 * completionRate: 0.0 (即スキップ) 〜 1.0 (最後まで再生)
 * action: 'queue_remove' でキュー削除ペナルティを送信
 * fire-and-forget: エラーは無視
 */
