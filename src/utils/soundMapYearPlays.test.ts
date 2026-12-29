import { describe, expect, it } from 'vitest';
import type { SoundMapPoint, SoundMapResponse } from '../api/soundMap';
import type { Song } from '../types/vocadb';
import { placeByYearAndPlays, playsTicks, playsToY, yearTicks, yearToX } from './soundMapYearPlays';

const point = (songId: number): SoundMapPoint => ({ songId, name: `${songId}`, artistString: '', x: 9, y: 9, similarity: null });
const song = (id: number, publishDate?: string, youtubeViews?: number, nicoViews?: number) =>
  ({ id, publishDate, youtubeViews, nicoViews }) as Song;
const map = (ids: number[]): SoundMapResponse => ({
  mapVersion: 'v', generatedAt: '', method: 'pca', coordinateCount: ids.length, state: 'ready', origin: point(ids[0]), items: ids.map(point),
});

describe('sound map by year and plays', () => {
  it('places songs by release date and by YouTube + Niconico plays, keeping their order', () => {
    const placed = placeByYearAndPlays(map([1, 2]), [song(2, '2020-01-01T00:00:00', 900_000, 100_000), song(1, '2010-07-02', 1000)]);
    expect(placed.items.map(item => item.songId)).toEqual([1, 2]);
    expect(placed.origin).toEqual(placed.items[0]);
    expect(placed.items[0].x).toBeCloseTo(yearToX(2010.5), 2);
    expect(placed.items[1].x).toBe(yearToX(2020));
    expect(placed.items[1].y).toBe(playsToY(1_000_000));
    expect(placed.items[1].y).toBeLessThan(placed.items[0].y);
    expect(placed.yearPlays.get(2)).toEqual({ year: 2020, plays: 1_000_000 });
  });

  it('does not make up a place for songs without a date or plays', () => {
    const placed = placeByYearAndPlays(map([1, 2, 3, 4]), [song(1, undefined, 10), song(2, '2020-01-01'), song(3, 'unknown', 10)]);
    expect(placed.yearPlays.size).toBe(0);
    expect(placed.items).toHaveLength(4);
  });

  it('thins the scale out when there is no room and refines it when zoomed in', () => {
    const years = (gap: number) => yearTicks(yearToX(2008), yearToX(2030), gap, 2026).map(tick => tick.value);
    expect(years(0.5)).toEqual([2010, 2015, 2020, 2025]);
    expect(years(0.1)).toHaveLength(19);
    const plays = (gap: number) => playsTicks(playsToY(1_000_000), playsToY(100), gap).map(tick => tick.value);
    expect(plays(0.3)).toEqual([100, 1000, 10_000, 100_000, 1_000_000]);
    expect(plays(0.5)).toEqual([100, 10_000, 1_000_000]);
    expect(plays(0.05)).toContain(2000);
  });
});
