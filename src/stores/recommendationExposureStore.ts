import { create } from 'zustand';
import { rankingNoise, type RankingSeed } from '../utils/rankingRandomization';

export type ExposureSurface =
  | 'home-recommended'
  | 'home-discovery'
  | 'watch-producer'
  | 'watch-related'
  | 'watch-recommended'
  | 'watch-deep'
  | 'now-playing-recommend'
  | 'now-playing-related'
  | 'now-playing-deepdig'
  | 'autoplay';

export interface RecommendationExposureEntry {
  songId: number;
  firstSeenAt: number;
  lastSeenAt: number;
  seenCount: number;
  lastSurface: ExposureSurface;
  lastRank: number;
  clickedCount: number;
  playedCount: number;
}

const STORAGE_KEY = 'diva-recommendation-exposure-v1';
const MAX_ENTRIES = 1000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PERSIST_DELAY_MS = 200;

function loadEntries(): Record<string, RecommendationExposureEntry> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, RecommendationExposureEntry>;
    return Object.fromEntries(Object.entries(parsed).filter(([, entry]) => (
      entry && Number.isFinite(entry.lastSeenAt) && Date.now() - entry.lastSeenAt <= RETENTION_MS
    )));
  } catch {
    return {};
  }
}

/** Set while changes wait to be written: a screenful of cards is one write, not one per card. */
let persistTimer: ReturnType<typeof setTimeout> | undefined;

function schedulePersist(): void {
  if (typeof window !== 'undefined') persistTimer ??= setTimeout(flush, PERSIST_DELAY_MS);
}

function cancelPersist(): void {
  clearTimeout(persistTimer);
  persistTimer = undefined;
}

/** Nothing waiting, nothing written: an idle tab must not replace another tab's newer log. */
function flush(): void {
  if (persistTimer === undefined) return;
  cancelPersist();
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(getRecommendationExposureEntries()));
  } catch {
    // Storage can be disabled or full; recommendations must continue working.
  }
}

/** Removes the entry seen longest ago, other than `keep` (entries past RETENTION_MS go on load). */
function dropOldest(entries: Record<string, RecommendationExposureEntry>, keep: string): void {
  let oldest: string | undefined;
  for (const key in entries) {
    if (key !== keep && (oldest === undefined || entries[key].lastSeenAt < entries[oldest].lastSeenAt)) oldest = key;
  }
  if (oldest !== undefined) delete entries[oldest];
}

/** Returns a soft penalty in the same score range as recommendation reranking. */
export function calculateExposurePenalty(
  entry: RecommendationExposureEntry | undefined,
  now = Date.now(),
): number {
  if (!entry) return 0;
  const ageHours = Math.max(0, (now - entry.lastSeenAt) / (60 * 60 * 1000));
  const recency = Math.exp(-ageHours / 18);
  const repeat = Math.min(1.5, Math.log1p(Math.max(0, entry.seenCount - 1)) * 0.35);
  const interactionRelief = Math.min(0.55, entry.clickedCount * 0.12 + entry.playedCount * 0.20);
  return Math.max(0, recency * (0.26 + repeat) - interactionRelief);
}

interface RecommendationExposureState {
  entries: Record<string, RecommendationExposureEntry>;
  recordVisible: (songId: number, surface: ExposureSurface, rank: number) => void;
  recordClicked: (songId: number) => void;
  clear: () => void;
}

export const useRecommendationExposureStore = create<RecommendationExposureState>((set) => ({
  entries: loadEntries(),
  recordVisible: (songId, surface, rank) => set(state => {
    const now = Date.now();
    const current = state.entries[String(songId)];
    const nextEntry: RecommendationExposureEntry = current
      ? { ...current, lastSeenAt: now, seenCount: current.seenCount + 1, lastSurface: surface, lastRank: rank }
      : {
        songId,
        firstSeenAt: now,
        lastSeenAt: now,
        seenCount: 1,
        lastSurface: surface,
        lastRank: rank,
        clickedCount: 0,
        playedCount: 0,
      };
    const entries = { ...state.entries, [String(songId)]: nextEntry };
    if (!current && Object.keys(entries).length > MAX_ENTRIES) dropOldest(entries, String(songId));
    schedulePersist();
    return { entries };
  }),
  recordClicked: (songId) => set(state => {
    const current = state.entries[String(songId)];
    if (!current) return state;
    const entries = { ...state.entries, [String(songId)]: { ...current, clickedCount: current.clickedCount + 1 } };
    schedulePersist();
    return { entries };
  }),
  clear: () => {
    cancelPersist();
    if (typeof window !== 'undefined') window.localStorage.removeItem(STORAGE_KEY);
    set({ entries: {} });
  },
}));

// A page about to go away (or be frozen in the background) must not lose what is waiting.
if (typeof window !== 'undefined') window.addEventListener?.('pagehide', flush);
if (typeof document !== 'undefined') {
  document.addEventListener?.('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
}

export function getRecommendationExposureEntries(): Record<string, RecommendationExposureEntry> {
  return useRecommendationExposureStore.getState().entries;
}

/** Reorders an already-ranked API page without replacing its candidate pool. */
export function rerankDisplayedSongs<T extends { id: number }>(songs: T[], seed: RankingSeed): T[] {
  const entries = getRecommendationExposureEntries();
  const now = Date.now();
  return songs
    .map((song, index) => ({
      song,
      score: 1 - index / Math.max(1, songs.length) - calculateExposurePenalty(entries[String(song.id)], now) * 0.45
        + rankingNoise(seed, song.id) * 0.02,
    }))
    .sort((a, b) => b.score - a.score)
    .map(item => item.song);
}
