import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  calculateExposurePenalty,
  rerankDisplayedSongs,
  useRecommendationExposureStore,
} from './recommendationExposureStore';

describe('recommendation exposure', () => {
  beforeEach(() => {
    useRecommendationExposureStore.getState().clear();
  });

  it('records visible songs and increases the repeat penalty', () => {
    const now = Date.now();
    useRecommendationExposureStore.getState().recordVisible(10, 'home-recommended', 1);
    const entry = useRecommendationExposureStore.getState().entries['10'];
    expect(entry.seenCount).toBe(1);
    expect(calculateExposurePenalty(entry, now)).toBeGreaterThan(0);

    useRecommendationExposureStore.getState().recordVisible(10, 'home-recommended', 2);
    expect(useRecommendationExposureStore.getState().entries['10'].seenCount).toBe(2);
    expect(calculateExposurePenalty(useRecommendationExposureStore.getState().entries['10'], now)).toBeGreaterThanOrEqual(
      calculateExposurePenalty(entry, now),
    );
  });

  it('decays the penalty after time passes and lets interacted songs recover', () => {
    const now = Date.now();
    const entry = {
      songId: 10,
      firstSeenAt: now - 24 * 60 * 60 * 1000,
      lastSeenAt: now - 24 * 60 * 60 * 1000,
      seenCount: 3,
      lastSurface: 'home-recommended' as const,
      lastRank: 1,
      clickedCount: 0,
      playedCount: 0,
    };
    const recentPenalty = calculateExposurePenalty({ ...entry, lastSeenAt: now }, now);
    const oldPenalty = calculateExposurePenalty(entry, now);
    const playedPenalty = calculateExposurePenalty({ ...entry, lastSeenAt: now, playedCount: 1 }, now);
    expect(oldPenalty).toBeLessThan(recentPenalty);
    expect(playedPenalty).toBeLessThan(recentPenalty);
  });

  it('reorders an existing page softly without changing its candidates', () => {
    useRecommendationExposureStore.getState().recordVisible(1, 'home-recommended', 1);
    const songs = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const result = rerankDisplayedSongs(songs, 12);
    expect(result.map(song => song.id).sort()).toEqual([1, 2, 3]);
  });
});

describe('recommendation exposure log in localStorage', () => {
  const KEY = 'diva-recommendation-exposure-v1';
  const values = new Map<string, string>();
  const setItem = vi.fn((key: string, value: string) => { values.set(key, value); });
  let page: EventTarget & { visibilityState: string };
  let store: typeof import('./recommendationExposureStore').useRecommendationExposureStore;
  const stored = () => JSON.parse(values.get(KEY) ?? '{}') as Record<string, { seenCount: number; clickedCount: number }>;

  /** The module reads the log and registers its listeners when it is loaded. */
  async function openTab() {
    vi.resetModules();
    vi.stubGlobal('window', Object.assign(new EventTarget(), {
      localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem, removeItem: (key: string) => { values.delete(key); } },
    }));
    page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('document', page);
    store = (await import('./recommendationExposureStore')).useRecommendationExposureStore;
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    values.clear();
    setItem.mockClear();
    await openTab();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('writes a screenful of cards once, soon after the first, while the entries are readable at once', () => {
    for (let id = 1; id <= 12; id += 1) store.getState().recordVisible(id, 'home-recommended', id);
    store.getState().recordClicked(3);
    expect(Object.keys(store.getState().entries)).toHaveLength(12);
    expect(setItem).not.toHaveBeenCalled();

    vi.advanceTimersByTime(200);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(Object.keys(stored())).toHaveLength(12);
    expect(stored()['3'].clickedCount).toBe(1);

    store.getState().recordVisible(1, 'home-recommended', 1);
    vi.advanceTimersByTime(200);
    expect(setItem).toHaveBeenCalledTimes(2);
    expect(stored()['1'].seenCount).toBe(2);
  });

  it('writes what is waiting when the page goes away or is hidden, and only then', () => {
    store.getState().recordVisible(1, 'home-recommended', 1);
    window.dispatchEvent(new Event('pagehide'));
    expect(Object.keys(stored())).toEqual(['1']);

    store.getState().recordVisible(2, 'home-recommended', 2);
    page.dispatchEvent(new Event('visibilitychange'));
    expect(setItem).toHaveBeenCalledTimes(1);
    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    expect(Object.keys(stored())).toEqual(['1', '2']);

    // Nothing is waiting any more: another tab's newer log stays.
    values.set(KEY, '{}');
    window.dispatchEvent(new Event('pagehide'));
    vi.advanceTimersByTime(1000);
    expect(setItem).toHaveBeenCalledTimes(2);
    expect(values.get(KEY)).toBe('{}');
  });

  it('does not write a cleared log back', () => {
    store.getState().recordVisible(1, 'home-recommended', 1);
    store.getState().clear();
    window.dispatchEvent(new Event('pagehide'));
    vi.advanceTimersByTime(1000);
    expect(setItem).not.toHaveBeenCalled();
    expect(values.has(KEY)).toBe(false);
  });

  it('keeps 1,000 songs: a new one replaces the one seen longest ago', () => {
    vi.setSystemTime(1_800_000_000_000);
    for (let id = 1; id <= 1000; id += 1) {
      vi.setSystemTime(1_800_000_000_000 + id);
      store.getState().recordVisible(id, 'home-recommended', 1);
    }
    vi.setSystemTime(1_800_000_002_000);
    store.getState().recordVisible(1, 'home-recommended', 1);
    expect(Object.keys(store.getState().entries)).toHaveLength(1000);
    store.getState().recordVisible(5000, 'home-recommended', 1);
    const { entries } = store.getState();
    expect(Object.keys(entries)).toHaveLength(1000);
    expect(entries['2']).toBeUndefined();
    expect(entries['1'].seenCount).toBe(2);
    expect(entries['5000'].seenCount).toBe(1);
  });
});
