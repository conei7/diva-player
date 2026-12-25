import { create } from 'zustand';
import { get as idbGet, del as idbDel } from 'idb-keyval';
import type { Song } from '../types/vocadb';
import { HISTORY_STORES, openHistoryDb } from '../services/historyDatabase';
import type { CachedSongCard } from '../services/songCardCache';

// Loaded on first use, outside the initial JavaScript (DESIGN_SPEC §1-12).
const loadSongCardCache = () => import('../services/songCardCache');
const loadVocaDbApi = () => import('../api/vocadb');
import { filterHistoryEntries } from '../utils/historySearch';
import { latestPlayedAtBySongId } from '../utils/listeningCooldown';

const PLAY_STORE = HISTORY_STORES.plays;
const LEGACY_HISTORY_KEY = 'diva-history';
const LEGACY_MIGRATED_KEY = 'diva-history-log-migrated-v1';
const RECENT_ENTRY_LIMIT = 300;
const SONG_METADATA_WAVE_SIZE = 300;
const DUPLICATE_PLAY_WINDOW_MS = 2000;
const SONG_CARD_REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;
const STALE_CARD_REFRESH_DELAY_MS = 8_000;

export interface HistoryEntry {
  song: Song;
  playedAt: number;
}

export interface ListeningPlayEvent {
  id?: number;
  s: number; // songId
  t: number; // playedAt ms
  o?: 0 | 1; // 0=manual, 1=auto
  p?: number; // listened seconds
  d?: number; // duration seconds
  c?: 0 | 1; // completed-ish
  f?: 0 | 1; // finalized and eligible for statistics
}

interface LegacyHistoryEntry {
  song?: Song;
  playedAt?: number;
}

interface LegacyPersistedHistory {
  state?: {
    entries?: LegacyHistoryEntry[];
  };
}

interface HistoryState {
  entries: HistoryEntry[];
  lastPlayedAtBySongId: ReadonlyMap<number, number>;
  totalPlays: number;
  /**
   * Plays stored on this device, known from the raw event log before the song metadata of the
   * entries loads (null until it has been read). A cheap hint for placeholders while
   * `hasHydrated` is still false; after that, use the entries and totalPlays.
   */
  storedPlayCount: number | null;
  hasMoreEntries: boolean;
  isLoadingMore: boolean;
  hasHydrated: boolean;
  activePlayEventId?: number;
  activeSongId?: number;
  activePlayedAt?: number;
  activePlaybackSequence?: number;
  initializeHistory: () => Promise<void>;
  addToHistory: (song: Song, source?: 'manual' | 'auto' | 'discovery', playbackSequence?: number) => void;
  finalizeHistoryEntry: (songId: number, progressSeconds: number, durationSeconds: number, playbackSequence?: number) => void;
  reloadHistory: () => Promise<void>;
  loadMoreHistory: () => Promise<void>;
  clearHistory: () => Promise<void>;
  setHasHydrated: (hasHydrated: boolean) => void;
}

let initializePromise: Promise<void> | null = null;
let oldestLoadedEvent: ListeningPlayEvent | undefined;
let historyPageHasMore = false;
const pendingFinalizations = new Map<number, { progressSeconds: number; durationSeconds: number }>();

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function appendPlayEvent(event: ListeningPlayEvent): Promise<number | undefined> {
  const db = await openHistoryDb();
  return new Promise<number | undefined>((resolve, reject) => {
    const tx = db.transaction([PLAY_STORE, HISTORY_STORES.pending], 'readwrite');
    const request = tx.objectStore(PLAY_STORE).add(event);
    let generatedId: number | undefined;
    request.onsuccess = () => {
      generatedId = typeof request.result === 'number' ? request.result : Number(request.result);
    };
    tx.oncomplete = () => resolve(generatedId);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function buildPlayEventDetails(progressSeconds: number, durationSeconds: number): Pick<ListeningPlayEvent, 'p' | 'd' | 'c'> {
  const duration = Math.max(0, Math.round(Number.isFinite(durationSeconds) ? durationSeconds : 0));
  const rawProgress = Math.max(0, Math.round(Number.isFinite(progressSeconds) ? progressSeconds : 0));
  const progress = duration > 0 ? Math.min(rawProgress, duration) : rawProgress;

  return {
    p: progress,
    d: duration,
    c: duration > 0 && progress / duration >= 0.7 ? 1 : 0,
  };
}

export async function updatePlayEventDetails(
  eventId: number,
  progressSeconds: number,
  durationSeconds: number,
  expected?: { s: number; t: number },
): Promise<void> {
  const db = await openHistoryDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([PLAY_STORE, HISTORY_STORES.pending], 'readwrite');
    const store = tx.objectStore(PLAY_STORE);
    const request = store.get(eventId);

    request.onsuccess = () => {
      const event = request.result as ListeningPlayEvent | undefined;
      if (!event) return;
      if (expected && (event.s !== expected.s || event.t !== expected.t || event.f !== 0)) return;
      store.put({
        ...event,
        ...buildPlayEventDetails(progressSeconds, durationSeconds),
        f: 1,
      });
      tx.objectStore(HISTORY_STORES.pending).put({ eventId });
    };

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function appendPlayEvents(events: ListeningPlayEvent[]): Promise<void> {
  if (events.length === 0) return;
  const db = await openHistoryDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(Object.values(HISTORY_STORES), 'readwrite');
    const store = tx.objectStore(PLAY_STORE);
    for (const event of events) store.add(event);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function readAllPlayEvents(): Promise<ListeningPlayEvent[]> {
  const db = await openHistoryDb();
  const tx = db.transaction(PLAY_STORE, 'readonly');
  return requestToPromise(tx.objectStore(PLAY_STORE).getAll());
}

/** By play time: imported older plays have higher ids than the plays already here. */
const newestFirst = (a: ListeningPlayEvent, b: ListeningPlayEvent) => b.t - a.t || (b.id ?? 0) - (a.id ?? 0);

/** Search the complete raw event log, not only the 300 entries shown initially. */
export async function searchHistoryEntries(query: string): Promise<HistoryEntry[]> {
  if (!query.trim() || typeof indexedDB === 'undefined') return [];
  const events = await readAllPlayEvents();
  events.sort(newestFirst);
  const entries = await loadEntriesFromEvents(events);
  return filterHistoryEntries(entries, query);
}

type HistorySnapshot = Pick<HistoryState, 'entries' | 'lastPlayedAtBySongId' | 'totalPlays' | 'storedPlayCount' | 'hasMoreEntries'>;

async function loadHistorySnapshot(allEvents?: ListeningPlayEvent[]): Promise<HistorySnapshot> {
  // Raw events are compact. Restore cooldowns from all of them while keeping
  // the expensive metadata lookup limited to the latest 300 display entries.
  allEvents ??= await readAllPlayEvents();
  const events = [...allEvents].sort(newestFirst).slice(0, RECENT_ENTRY_LIMIT);
  const entries = await loadEntriesFromEvents(events);
  const totalPlays = allEvents.length;
  oldestLoadedEvent = events.at(-1);
  historyPageHasMore = events.length >= RECENT_ENTRY_LIMIT;
  return {
    entries,
    lastPlayedAtBySongId: latestPlayedAtBySongId(allEvents),
    totalPlays,
    storedPlayCount: totalPlays,
    hasMoreEntries: historyPageHasMore,
  };
}

async function readPlayEventsBefore(before: ListeningPlayEvent, limit: number): Promise<ListeningPlayEvent[]> {
  const db = await openHistoryDb();

  return new Promise((resolve, reject) => {
    const tx = db.transaction(PLAY_STORE, 'readonly');
    // Walks back by play time, then by id.
    const request = tx.objectStore(PLAY_STORE).index('playedAt').openCursor(IDBKeyRange.upperBound(before.t), 'prev');
    const events: ListeningPlayEvent[] = [];

    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor || events.length >= limit) {
        resolve(events);
        return;
      }

      const event = cursor.value as ListeningPlayEvent;
      if (newestFirst(before, event) < 0) events.push(event);
      cursor.continue();
    };

    request.onerror = () => reject(request.error);
    tx.onerror = () => reject(tx.error);
  });
}

async function clearPlayEvents(): Promise<void> {
  const db = await openHistoryDb();
  await new Promise<void>((resolve, reject) => {
    // Every history store (plays and the statistics built from them) has to be in the
    // transaction's scope; objectStore() throws for a store outside it.
    const tx = db.transaction(Object.values(HISTORY_STORES), 'readwrite');
    for (const storeName of Object.values(HISTORY_STORES)) {
      tx.objectStore(storeName).clear();
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function fetchSongCards(songIds: readonly number[]): Promise<Song[]> {
  const songs: Song[] = [];
  for (let index = 0; index < songIds.length; index += SONG_METADATA_WAVE_SIZE) {
    try {
      // Each 300-ID wave becomes at most three parallel compact requests.
      // Walking the initial snapshot eight songs at a time made Home wait for
      // up to 38 sequential round trips, while one unbounded wave would make a
      // full-history search fan out too aggressively.
      const { getSongsByIds } = await loadVocaDbApi();
      songs.push(...await getSongsByIds(songIds.slice(index, index + SONG_METADATA_WAVE_SIZE)));
    } catch {
      // History is best-effort during startup. A failed metadata wave must not
      // block the rest of the application from hydrating.
    }
  }
  return songs;
}

let staleCardRefreshTimer: ReturnType<typeof setTimeout> | null = null;
const staleCardIds = new Set<number>();

/** Refreshes old device copies after startup, off Home's critical path. */
function scheduleStaleCardRefresh(ids: readonly number[]): void {
  ids.forEach(id => staleCardIds.add(id));
  if (staleCardRefreshTimer !== null || staleCardIds.size === 0) return;
  staleCardRefreshTimer = setTimeout(() => {
    staleCardRefreshTimer = null;
    const refreshIds = [...staleCardIds];
    staleCardIds.clear();
    void fetchSongCards(refreshIds)
      .then(async songs => (await loadSongCardCache()).saveCachedSongCards(songs))
      .catch(() => undefined);
  }, STALE_CARD_REFRESH_DELAY_MS);
}

async function loadEntriesFromEvents(events: ListeningPlayEvent[]): Promise<HistoryEntry[]> {
  const songIds = [...new Set(events.map(event => event.s))];
  // The device copy answers first; the network is asked only for songs it does not have.
  const cardCache = await loadSongCardCache().catch(() => null);
  const cachedCards = await (cardCache?.loadCachedSongCards(songIds) ?? Promise.resolve(new Map<number, CachedSongCard>()))
    .catch(() => new Map<number, CachedSongCard>());
  const missingIds = songIds.filter(id => !cachedCards.has(id));
  const fetchedSongs = await fetchSongCards(missingIds);
  if (fetchedSongs.length > 0) void cardCache?.saveCachedSongCards(fetchedSongs).catch(() => undefined);
  const staleBefore = Date.now() - SONG_CARD_REFRESH_AFTER_MS;
  scheduleStaleCardRefresh([...cachedCards.values()]
    .filter(card => card.savedAt < staleBefore)
    .map(card => card.song.id));

  const songMap = new Map<number, Song>([...cachedCards].map(([id, card]) => [id, card.song]));
  fetchedSongs.forEach(song => songMap.set(song.id, song));

  return events.flatMap(event => {
    const song = songMap.get(event.s);
    return song ? [{ song, playedAt: event.t }] : [];
  });
}

function parseLegacyEntries(raw: string | null): LegacyHistoryEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as LegacyPersistedHistory;
    return parsed.state?.entries?.filter(entry => entry.song?.id && entry.playedAt) ?? [];
  } catch {
    return [];
  }
}

async function migrateLegacyHistory(): Promise<void> {
  if (typeof localStorage === 'undefined') return;
  if (localStorage.getItem(LEGACY_MIGRATED_KEY) === '1') return;

  const localEntries = parseLegacyEntries(localStorage.getItem(LEGACY_HISTORY_KEY));
  const idbEntries = parseLegacyEntries((await idbGet<string>(LEGACY_HISTORY_KEY)) ?? null);
  const legacyEntries = localEntries.length > 0 ? localEntries : idbEntries;

  const events = legacyEntries
    .filter(entry => entry.song?.id && entry.playedAt)
    .map(entry => ({
      s: entry.song!.id,
      t: entry.playedAt!,
      o: 0 as const,
      f: 1 as const,
    }));

  await appendPlayEvents(events);
  localStorage.removeItem(LEGACY_HISTORY_KEY);
  await idbDel(LEGACY_HISTORY_KEY);
  localStorage.setItem(LEGACY_MIGRATED_KEY, '1');
}

export const useHistoryStore = create<HistoryState>((set, get) => ({
  entries: [],
  lastPlayedAtBySongId: new Map(),
  totalPlays: 0,
  storedPlayCount: null,
  hasMoreEntries: false,
  isLoadingMore: false,
  hasHydrated: false,
  activePlayEventId: undefined,
  activeSongId: undefined,
  activePlayedAt: undefined,
  activePlaybackSequence: undefined,

  initializeHistory: async () => {
    if (initializePromise) return initializePromise;

    initializePromise = (async () => {
      if (typeof indexedDB === 'undefined') {
        set({ hasHydrated: true, hasMoreEntries: false });
        return;
      }
      await migrateLegacyHistory();
      // The local read takes milliseconds, the song metadata a network round trip: say early
      // whether there is any history, so Home can keep the 最近再生した曲 shelf's place meanwhile.
      const allEvents = await readAllPlayEvents();
      set({ storedPlayCount: allEvents.length });
      const snapshot = await loadHistorySnapshot(allEvents);
      set({ ...snapshot, hasHydrated: true });
    })().catch(error => {
      console.error('[History] Failed to initialize listening history', error);
      set({ hasHydrated: true });
    });

    return initializePromise;
  },

  reloadHistory: async () => {
    const snapshot = await loadHistorySnapshot();
    set({ ...snapshot, hasHydrated: true });
  },

  loadMoreHistory: async () => {
    const { hasMoreEntries, isLoadingMore } = get();
    if (!hasMoreEntries || isLoadingMore || !oldestLoadedEvent) return;
    set({ isLoadingMore: true });
    try {
      const events = await readPlayEventsBefore(oldestLoadedEvent, RECENT_ENTRY_LIMIT);
      const olderEntries = await loadEntriesFromEvents(events);
      oldestLoadedEvent = events.at(-1);
      historyPageHasMore = events.length >= RECENT_ENTRY_LIMIT;
      const latestEntries = get().entries;
      set({
        entries: [...latestEntries, ...olderEntries],
        hasMoreEntries: historyPageHasMore,
        isLoadingMore: false,
      });
    } catch (error) {
      console.error('[History] Failed to load more listening history', error);
      set({ isLoadingMore: false });
    }
  },

  addToHistory: (song, source = 'manual', playbackSequence) => {
    if (!get().hasHydrated) return;
    const playedAt = Date.now();
    const { entries, totalPlays, activePlaybackSequence } = get();
    if (playbackSequence !== undefined && activePlaybackSequence === playbackSequence) return;
    const recentEntry = entries[0];
    const isDuplicate = playbackSequence === undefined
      && recentEntry?.song.id === song.id
      && playedAt - recentEntry.playedAt < DUPLICATE_PLAY_WINDOW_MS;
    const newEntry: HistoryEntry = { song, playedAt };
    const lastPlayedAtBySongId = new Map(get().lastPlayedAtBySongId);
    lastPlayedAtBySongId.set(song.id, Math.max(lastPlayedAtBySongId.get(song.id) ?? -Infinity, playedAt));

    if (isDuplicate) {
      set({ entries: [newEntry, ...entries.slice(1)], lastPlayedAtBySongId });
      return;
    }

    const event: ListeningPlayEvent = {
      s: song.id,
      t: playedAt,
      o: source === 'auto' ? 1 : 0,
      f: 0,
    };

    void appendPlayEvent(event)
      .then(eventId => {
        if (!eventId) return;
        const state = get();
        if (state.activeSongId === song.id && state.activePlayedAt === playedAt) {
          set({ activePlayEventId: eventId });
        }

        const pending = pendingFinalizations.get(playedAt);
        if (pending) {
          pendingFinalizations.delete(playedAt);
          void updatePlayEventDetails(eventId, pending.progressSeconds, pending.durationSeconds).catch(error => {
            console.error('[History] Failed to finalize delayed play event', error);
          });
        }
      })
      .catch(error => {
        console.error('[History] Failed to append play event', error);
      });

    set({
      entries: [newEntry, ...entries],
      lastPlayedAtBySongId,
      totalPlays: totalPlays + 1,
      activePlayEventId: undefined,
      activeSongId: song.id,
      activePlayedAt: playedAt,
      activePlaybackSequence: playbackSequence,
    });
  },

  finalizeHistoryEntry: (songId, progressSeconds, durationSeconds, playbackSequence) => {
    const { activePlayEventId, activeSongId, activePlayedAt, activePlaybackSequence } = get();
    if (activeSongId !== songId || !activePlayedAt) return;
    if (playbackSequence !== undefined && activePlaybackSequence !== playbackSequence) return;

    if (!activePlayEventId) {
      pendingFinalizations.set(activePlayedAt, { progressSeconds, durationSeconds });
      return;
    }

    void updatePlayEventDetails(activePlayEventId, progressSeconds, durationSeconds).catch(error => {
      console.error('[History] Failed to finalize play event', error);
    });
  },

  clearHistory: async () => {
    await clearPlayEvents();
    pendingFinalizations.clear();
    oldestLoadedEvent = undefined;
    historyPageHasMore = false;
    set({
      entries: [],
      lastPlayedAtBySongId: new Map(),
      totalPlays: 0,
      storedPlayCount: 0,
      hasMoreEntries: false,
      isLoadingMore: false,
      activePlayEventId: undefined,
      activeSongId: undefined,
      activePlayedAt: undefined,
      activePlaybackSequence: undefined,
    });
  },

  setHasHydrated: (hasHydrated) => set({ hasHydrated }),
}));

void useHistoryStore.getState().initializeHistory();
