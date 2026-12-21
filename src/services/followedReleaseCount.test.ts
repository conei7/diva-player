import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FavoriteProducer } from '../stores/favoriteProducerStore';
import { useFavoriteProducerStore } from '../stores/favoriteProducerStore';
import { DEFAULT_GLOBAL_FILTER_SETTINGS, useGlobalFilterStore } from '../stores/globalFilterStore';
import { formatUncheckedReleaseCount, useUncheckedReleaseCountStore } from '../stores/uncheckedReleaseCountStore';
import type { Song } from '../types/vocadb';

const searchSongsBackend = vi.fn();
vi.mock('../search/searchBackendClient', () => ({ searchSongsBackend }));

const {
  RELEASE_COUNT_PAGE_SIZE, RELEASE_COUNT_STALE_MS, countUncheckedReleases,
  refreshFollowedReleaseCount, resetFollowedReleaseCountForTests, startFollowedReleaseCount,
} = await import('./followedReleaseCount');

const now = Date.parse('2026-12-22T12:00:00+09:00');
const settings = { ...DEFAULT_GLOBAL_FILTER_SETTINGS, enabled: false };
const producer: FavoriteProducer = { id: 7, name: 'P', artistType: 'Producer', createdAt: Date.parse('2026-12-01T00:00:00+09:00') };
const song = (id: number, date: string) => ({ id, songType: 'Original', publishDate: date,
  artists: [{ artist: { id: 7 }, categories: 'Producer' }] } as Song);

describe('countUncheckedReleases', () => {
  it('counts what the 新曲 feed marks 未確認, minus hidden and future songs', () => {
    const songs = [song(1, '2026-12-23'), song(2, '2026-12-22'), song(3, '2026-12-20'), song(4, '2026-11-20')];
    const hidden = { '3': { hiddenAt: now } } as unknown as Parameters<typeof countUncheckedReleases>[2];
    // 1 is not out yet, 3 is hidden, 4 came out before the follow.
    expect(countUncheckedReleases({ songs, full: false }, [producer], hidden, settings, now)).toEqual({ count: 1, more: false });
  });

  it('drops to 0 once the feed marks the releases checked', () => {
    const checked = { ...producer, releasesCheckedAt: now, checkedReleaseIds: [2] };
    const snapshot = { songs: [song(2, '2026-12-22'), song(3, '2026-12-20')], full: false };
    expect(countUncheckedReleases(snapshot, [producer], {}, settings, now).count).toBe(2);
    expect(countUncheckedReleases(snapshot, [checked], {}, settings, now).count).toBe(0);
  });

  it('shows 40+ when the whole first page is unchecked', () => {
    const songs = Array.from({ length: RELEASE_COUNT_PAGE_SIZE }, (_, index) => song(index + 1, '2026-12-20'));
    const value = countUncheckedReleases({ songs, full: true }, [producer], {}, settings, now);
    expect(value).toEqual({ count: 40, more: true });
    expect(formatUncheckedReleaseCount(value)).toBe('40+');
    expect(formatUncheckedReleaseCount({ count: 3, more: false })).toBe('3');
  });

  it('counts nothing without followed producers or a result', () => {
    expect(countUncheckedReleases(null, [producer], {}, settings, now).count).toBe(0);
    expect(countUncheckedReleases({ songs: [song(2, '2026-12-22')], full: false }, [], {}, settings, now).count).toBe(0);
  });
});

describe('refreshFollowedReleaseCount', () => {
  afterEach(() => {
    searchSongsBackend.mockReset();
    resetFollowedReleaseCountForTests();
  });

  it('shares one background request and reuses a fresh result for 30 minutes', async () => {
    searchSongsBackend.mockResolvedValue({ items: [song(2, '2026-12-22')], totalCount: 0 });
    await Promise.all([refreshFollowedReleaseCount([7, 3], settings, now), refreshFollowedReleaseCount([3, 7], settings, now)]);
    expect(searchSongsBackend).toHaveBeenCalledTimes(1);
    expect(searchSongsBackend.mock.calls[0][0]).toMatchObject({
      anyArtistIds: [7, 3], sort: 'PublishDate', sortOrder: 'desc', start: 0, maxResults: 40,
      includeTotal: false, priority: 'background',
    });
    await refreshFollowedReleaseCount([7, 3], settings, Date.now() + RELEASE_COUNT_STALE_MS - 1000);
    expect(searchSongsBackend).toHaveBeenCalledTimes(1);
    await refreshFollowedReleaseCount([7, 3], settings, Date.now() + RELEASE_COUNT_STALE_MS + 1000);
    expect(searchSongsBackend).toHaveBeenCalledTimes(2);
  });

  it('asks again at once when the follow list changes, and never for an empty one', async () => {
    searchSongsBackend.mockResolvedValue({ items: [], totalCount: 0 });
    await refreshFollowedReleaseCount([], settings, now);
    expect(searchSongsBackend).not.toHaveBeenCalled();
    await refreshFollowedReleaseCount([7], settings, now);
    await refreshFollowedReleaseCount([7, 8], settings, now);
    expect(searchSongsBackend).toHaveBeenCalledTimes(2);
  });

  it('keeps quiet when the check fails', async () => {
    searchSongsBackend.mockRejectedValue(new Error('offline'));
    await expect(refreshFollowedReleaseCount([7], settings, now)).resolves.toBeUndefined();
  });
});

describe('startFollowedReleaseCount', () => {
  afterEach(() => {
    searchSongsBackend.mockReset();
    resetFollowedReleaseCountForTests();
    useFavoriteProducerStore.setState({ producers: [] });
    useGlobalFilterStore.getState().resetSettings();
    useUncheckedReleaseCountStore.setState({ count: 0, more: false });
  });

  it('fills the nav count and clears it when the releases are marked checked', async () => {
    const today = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
    useGlobalFilterStore.getState().setSettings({ enabled: false });
    useFavoriteProducerStore.setState({ producers: [{ ...producer, createdAt: Date.now() - 86_400_000 }] });
    searchSongsBackend.mockResolvedValue({ items: [song(2, today), song(3, today)], totalCount: 0 });
    startFollowedReleaseCount();
    await vi.waitFor(() => expect(useUncheckedReleaseCountStore.getState().count).toBe(2));
    useFavoriteProducerStore.getState().markReleasesChecked([7], Date.now(), [2, 3]);
    expect(useUncheckedReleaseCountStore.getState().count).toBe(0);
    expect(searchSongsBackend).toHaveBeenCalledTimes(1);
  });
});
