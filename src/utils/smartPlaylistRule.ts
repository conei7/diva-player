import type { SmartPlaylistMaxSongs, SmartPlaylistRule, SmartPlaylistSortBy, SongType } from '../types/vocadb';
import { SONG_TYPES } from '../stores/globalFilterStore';

// Normalizing a saved rule lives apart from smartPlaylist.ts: the playlist store needs it at startup,
// the song filters behind the rest of smartPlaylist.ts do not (DESIGN_SPEC §1-12).

export const SMART_PLAYLIST_MAX_SONGS: SmartPlaylistMaxSongs[] = [50, 100, 200, 'all'];
export const SMART_PLAYLIST_SORTS: Array<{ value: SmartPlaylistSortBy; label: string }> = [
  { value: 'FavoritedTimes', label: 'お気に入り数順' },
  { value: 'YoutubeViews', label: 'YouTube再生数順' },
  { value: 'NicoViews', label: 'ニコニコ再生数順' },
  { value: 'PublishDate', label: '新着順' },
];
export const DEFAULT_SMART_PLAYLIST_MAX_SONGS: SmartPlaylistMaxSongs = 200;
export const DEFAULT_SMART_PLAYLIST_SORT: SmartPlaylistSortBy = 'FavoritedTimes';

export interface NormalizedSmartPlaylistRule extends Omit<SmartPlaylistRule, 'maxSongs' | 'sortBy'> {
  maxSongs: SmartPlaylistMaxSongs;
  sortBy: SmartPlaylistSortBy;
}

export function normalizeSmartPlaylistRule(rule?: Partial<SmartPlaylistRule> | null): NormalizedSmartPlaylistRule {
  const maxSongs = rule?.maxSongs;
  const sortBy = rule?.sortBy;
  const normalizeViews = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : 0;
  const excludedSongTypes = Array.isArray(rule?.excludedSongTypes)
    ? rule.excludedSongTypes.filter((type): type is SongType => typeof type === 'string' && SONG_TYPES.includes(type as SongType))
    : [];
  const producerId = typeof rule?.producerId === 'number' && Number.isInteger(rule.producerId) && rule.producerId > 0
    ? rule.producerId
    : undefined;
  const normalizeText = (value: unknown) => typeof value === 'string' && /^\d*$/.test(value) ? value : '';
  const pvService = rule?.pvService === 'youtube' || rule?.pvService === 'niconico' || rule?.pvService === 'both' ? rule.pvService : 'any';
  const audioComputed = rule?.audioComputed === 'yes' || rule?.audioComputed === 'no' ? rule.audioComputed : 'any';
  return {
    minYoutubeViews: normalizeViews(rule?.minYoutubeViews),
    minNicoViews: normalizeViews(rule?.minNicoViews),
    excludedSongTypes,
    producerId,
    producerName: typeof rule?.producerName === 'string' ? rule.producerName : undefined,
    publishYearFrom: normalizeText(rule?.publishYearFrom),
    publishYearTo: normalizeText(rule?.publishYearTo),
    lengthMinSeconds: normalizeText(rule?.lengthMinSeconds),
    lengthMaxSeconds: normalizeText(rule?.lengthMaxSeconds),
    pvService,
    audioComputed,
    maxSongs: SMART_PLAYLIST_MAX_SONGS.includes(maxSongs as SmartPlaylistMaxSongs)
      ? maxSongs as SmartPlaylistMaxSongs : DEFAULT_SMART_PLAYLIST_MAX_SONGS,
    sortBy: SMART_PLAYLIST_SORTS.some(option => option.value === sortBy)
      ? sortBy as SmartPlaylistSortBy : DEFAULT_SMART_PLAYLIST_SORT,
  };
}
