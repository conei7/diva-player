import type { SoundMapPoint, SoundMapResponse } from '../api/soundMap';
import type { Song } from '../types/vocadb';

/*
 * 曲調マップの「公開年と再生数」配置: the songs are still the ones that sound alike, but each dot stands at
 * its release date (right = newer) and its YouTube + Niconico plays (up = more, one step per ×10).
 * The scale is absolute, so a shared URL's zoom and center show the same place for everyone.
 */
const CENTER_YEAR = 2017;
const YEARS_PER_UNIT = 10;
const CENTER_DECADE = 5;
const DECADES_PER_UNIT = 2.75;

export interface YearPlays {
  year: number;
  plays: number;
}

/** A song map whose points were moved to year × plays. */
export interface YearPlaysSoundMap extends SoundMapResponse {
  /** Songs with a known date and play count; the others are not drawn. */
  yearPlays: ReadonlyMap<number, YearPlays>;
}

export interface AxisTick {
  value: number;
  position: number;
}

export const yearToX = (year: number) => (year - CENTER_YEAR) / YEARS_PER_UNIT;
export const playsToY = (plays: number) => (CENTER_DECADE - Math.log10(plays)) / DECADES_PER_UNIT;

function releaseDate(song: Song): { year: number; exact: number } | null {
  const time = Date.parse((song.publishDate ?? '').slice(0, 10));
  if (!Number.isFinite(time)) return null;
  const year = new Date(time).getUTCFullYear();
  if (year < 1950 || year > 2100) return null;
  const start = Date.UTC(year, 0);
  return { year, exact: year + (time - start) / (Date.UTC(year + 1, 0) - start) };
}

/** Moves every song with a known date and play count to its place; similarity order is unchanged. */
export function placeByYearAndPlays(map: SoundMapResponse, songs: readonly Song[]): YearPlaysSoundMap {
  const songsById = new Map(songs.map(song => [song.id, song]));
  const yearPlays = new Map<number, YearPlays>();
  const place = (point: SoundMapPoint): SoundMapPoint => {
    const song = songsById.get(point.songId);
    const date = song ? releaseDate(song) : null;
    const plays = (song?.youtubeViews ?? 0) + (song?.nicoViews ?? 0);
    if (!date || !(plays >= 1)) return point;
    yearPlays.set(point.songId, { year: date.year, plays });
    return { ...point, x: yearToX(date.exact), y: playsToY(plays) };
  };
  return { ...map, origin: place(map.origin), items: map.items.map(place), yearPlays };
}

/** Years up to `lastYear` between two map positions, as dense as `minGap` (map units between ticks) allows. */
export function yearTicks(minX: number, maxX: number, minGap: number, lastYear = new Date().getFullYear()): AxisTick[] {
  const step = [1, 2, 5, 10].find(years => years / YEARS_PER_UNIT >= minGap) ?? 20;
  const first = Math.ceil((minX * YEARS_PER_UNIT + CENTER_YEAR) / step) * step;
  const last = Math.min(lastYear, Math.floor(maxX * YEARS_PER_UNIT + CENTER_YEAR));
  const ticks: AxisTick[] = [];
  for (let value = first; value <= last; value += step) ticks.push({ value, position: yearToX(value) });
  return ticks;
}

/** 1, 10, 100, … plays between two map positions (1-2-5 steps when zoomed in, every other ×10 when far out). */
export function playsTicks(minY: number, maxY: number, minGap: number): AxisTick[] {
  const decadeGap = 1 / DECADES_PER_UNIT;
  const step = decadeGap >= minGap ? 1 : 2;
  const factors = Math.log10(2) * decadeGap >= minGap ? [1, 2, 5] : [1];
  const lowest = Math.max(0, Math.floor(CENTER_DECADE - maxY * DECADES_PER_UNIT));
  const highest = Math.min(10, Math.floor(CENTER_DECADE - minY * DECADES_PER_UNIT));
  const ticks: AxisTick[] = [];
  for (let decade = lowest; decade <= highest; decade++) {
    if (decade % step !== 0) continue;
    for (const factor of factors) {
      const value = factor * 10 ** decade;
      const position = playsToY(value);
      if (position >= minY && position <= maxY) ticks.push({ value, position });
    }
  }
  return ticks;
}
