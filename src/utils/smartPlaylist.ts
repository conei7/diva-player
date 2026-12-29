import type {
  Song,
  SongType,
  SmartPlaylistMaxSongs,
  SmartPlaylistRule,
  SmartPlaylistSortBy,
} from '../types/vocadb';
import { isVoiceSynthArtistType } from '../config/voiceSynthTypes';
import { applyGlobalSongFilter } from './globalFilters';
import {
  normalizeSmartPlaylistRule,
  SMART_PLAYLIST_SORTS,
  type NormalizedSmartPlaylistRule,
} from './smartPlaylistRule';

export {
  DEFAULT_SMART_PLAYLIST_MAX_SONGS,
  DEFAULT_SMART_PLAYLIST_SORT,
  normalizeSmartPlaylistRule,
  SMART_PLAYLIST_MAX_SONGS,
  SMART_PLAYLIST_SORTS,
  type NormalizedSmartPlaylistRule,
} from './smartPlaylistRule';

export const SMART_DERIVED_SONG_TYPES: SongType[] = ['Cover', 'Remix', 'Arrangement', 'Mashup'];
export const SMART_PLAYLIST_PRESETS: Array<{ id: string; label: string; rule: Partial<SmartPlaylistRule> }> = [
  {
    id: 'classics',
    label: '定番の原曲',
    rule: { minYoutubeViews: 10_000, minNicoViews: 1_000, excludedSongTypes: [...SMART_DERIVED_SONG_TYPES], sortBy: 'FavoritedTimes' },
  },
  {
    id: 'niconico',
    label: 'ニコニコ中心',
    rule: { minNicoViews: 10_000, pvService: 'niconico', sortBy: 'NicoViews' },
  },
  {
    id: 'audio',
    label: '解析済みの曲',
    rule: { audioComputed: 'yes', sortBy: 'FavoritedTimes' },
  },
];

/** Presets replace search conditions; only the user's selected capacity survives. */
export function applySmartPlaylistPreset(id: string, maxSongs?: SmartPlaylistMaxSongs): NormalizedSmartPlaylistRule {
  const preset = SMART_PLAYLIST_PRESETS.find(item => item.id === id);
  return normalizeSmartPlaylistRule({ ...preset?.rule, maxSongs });
}

export function validateSmartPlaylistRule(rule: SmartPlaylistRule): string | null {
  if ((rule.publishYearFrom && rule.publishYearFrom.length !== 4)
    || (rule.publishYearTo && rule.publishYearTo.length !== 4)) return '公開年は4桁で入力してください';
  if (rule.publishYearFrom && rule.publishYearTo && Number(rule.publishYearFrom) > Number(rule.publishYearTo)) {
    return '公開年の範囲が正しくありません';
  }
  if (rule.lengthMinSeconds && rule.lengthMaxSeconds && Number(rule.lengthMinSeconds) > Number(rule.lengthMaxSeconds)) {
    return '長さの範囲が正しくありません';
  }
  return null;
}

/**
 * Whether two rules select the same songs. Compares values: re-reading the playlists from storage
 * creates new rule objects, so identity says nothing.
 */
export function isSameSmartPlaylistRule(a?: SmartPlaylistRule | null, b?: SmartPlaylistRule | null): boolean {
  if (!a || !b) return !a && !b;
  return JSON.stringify(normalizeSmartPlaylistRule(a)) === JSON.stringify(normalizeSmartPlaylistRule(b));
}

/** One rule of a smart playlist, as values (the screen turns it into text with t()). */
export type SmartPlaylistRuleItem =
  | { kind: 'producer'; name: string }
  | { kind: 'minViews'; service: 'youtube' | 'niconico'; count: number }
  | { kind: 'excludedSongTypes'; types: SongType[] }
  | { kind: 'publishYear'; from: string; to: string }
  | { kind: 'length'; min: string; max: string }
  | { kind: 'video'; service: 'youtube' | 'niconico' | 'both' }
  | { kind: 'audioAnalysis'; analyzed: boolean }
  | { kind: 'noRules' }
  | { kind: 'maxSongs'; count: SmartPlaylistMaxSongs }
  | { kind: 'sort'; sortBy: SmartPlaylistSortBy };

/** The rules in the order shown on the detail page (then the limit and the sort). */
export function describeSmartPlaylistRule(rule: SmartPlaylistRule): SmartPlaylistRuleItem[] {
  const normalized = normalizeSmartPlaylistRule(rule);
  const items: SmartPlaylistRuleItem[] = [];
  if (normalized.producerName) items.push({ kind: 'producer', name: normalized.producerName });
  if (normalized.minYoutubeViews > 0) items.push({ kind: 'minViews', service: 'youtube', count: normalized.minYoutubeViews });
  if (normalized.minNicoViews > 0) items.push({ kind: 'minViews', service: 'niconico', count: normalized.minNicoViews });
  if (normalized.excludedSongTypes.length > 0) items.push({ kind: 'excludedSongTypes', types: normalized.excludedSongTypes });
  if (normalized.publishYearFrom || normalized.publishYearTo) {
    items.push({ kind: 'publishYear', from: normalized.publishYearFrom ?? '', to: normalized.publishYearTo ?? '' });
  }
  if (normalized.lengthMinSeconds || normalized.lengthMaxSeconds) {
    items.push({ kind: 'length', min: normalized.lengthMinSeconds ?? '', max: normalized.lengthMaxSeconds ?? '' });
  }
  if (normalized.pvService && normalized.pvService !== 'any') items.push({ kind: 'video', service: normalized.pvService });
  if (normalized.audioComputed && normalized.audioComputed !== 'any') items.push({ kind: 'audioAnalysis', analyzed: normalized.audioComputed === 'yes' });
  if (items.length === 0) items.push({ kind: 'noRules' });
  items.push({ kind: 'maxSongs', count: normalized.maxSongs });
  items.push({ kind: 'sort', sortBy: normalized.sortBy });
  return items;
}

/** Source text (for t()) of a sort choice. */
export function smartPlaylistSortLabel(sortBy: SmartPlaylistSortBy): string {
  return SMART_PLAYLIST_SORTS.find(option => option.value === sortBy)?.label ?? 'お気に入り数順';
}

export function buildSmartPlaylistSearchParams(
  rule: SmartPlaylistRule,
  maxResults?: number,
): URLSearchParams {
  const normalized = normalizeSmartPlaylistRule(rule);
  const params = new URLSearchParams({
    // 全楽曲DBには一般楽曲も含まれるため、VocaDB内で評価された曲を先に取得する。
    sort: normalized.sortBy,
    order: 'desc',
    start: '0',
    maxResults: String(maxResults ?? (normalized.maxSongs === 'all' ? 200 : normalized.maxSongs)),
    onlyWithPVs: 'true',
    voiceSynthOnly: 'true',
  });
  if (normalized.producerId) params.set('artistIds', String(normalized.producerId));
  if (normalized.minYoutubeViews > 0) params.set('minYoutubeViews', String(normalized.minYoutubeViews));
  if (normalized.minNicoViews > 0) params.set('minNicoViews', String(normalized.minNicoViews));
  if (normalized.excludedSongTypes.length > 0) {
    params.set('excludeSongTypes', normalized.excludedSongTypes.join(','));
  }
  if (normalized.publishYearFrom) params.set('publishYearFrom', String(normalized.publishYearFrom));
  if (normalized.publishYearTo) params.set('publishYearTo', String(normalized.publishYearTo));
  if (normalized.lengthMinSeconds) params.set('lengthMinSeconds', String(normalized.lengthMinSeconds));
  if (normalized.lengthMaxSeconds) params.set('lengthMaxSeconds', String(normalized.lengthMaxSeconds));
  if (normalized.pvService && normalized.pvService !== 'any') params.set('pvService', normalized.pvService);
  if (normalized.audioComputed && normalized.audioComputed !== 'any') params.set('audioComputed', normalized.audioComputed);
  return params;
}

/** DB検索結果にも同じ条件を再適用し、条件外の曲が入らないことを保証する。 */
export function filterSmartPlaylistSongs(songs: Song[], rule: SmartPlaylistRule): Song[] {
  const normalized = normalizeSmartPlaylistRule(rule);
  const matchingConditions = applyGlobalSongFilter(songs, {
    enabled: true,
    minYoutubeViews: normalized.minYoutubeViews,
    minNicoViews: normalized.minNicoViews,
    excludedSongTypes: normalized.excludedSongTypes,
    excludeSelfCovers: false,
    vocalistFilters: [],
    vocalistMatchMode: 'Any',
    cooldownHours: 0,
    excludeRatedFromDiscovery: false,
  });
  return matchingConditions.filter(song => song.artists?.some(artist =>
    artist.categories?.includes('Vocalist')
      && isVoiceSynthArtistType(artist.artist?.artistType),
  )).filter(song => {
    const from = Number(normalized.publishYearFrom);
    const to = Number(normalized.publishYearTo);
    const year = song.publishDate ? Number(song.publishDate.slice(0, 4)) : 0;
    if (normalized.publishYearFrom && (!year || year < from)) return false;
    if (normalized.publishYearTo && (!year || year > to)) return false;
    const length = song.lengthSeconds ?? 0;
    if (normalized.lengthMinSeconds && length < Number(normalized.lengthMinSeconds)) return false;
    if (normalized.lengthMaxSeconds && length > Number(normalized.lengthMaxSeconds)) return false;
    const services = new Set((song.pvs ?? []).filter(pv => !pv.disabled).map(pv => pv.service));
    if (normalized.pvService === 'youtube' && !services.has('Youtube')) return false;
    if (normalized.pvService === 'niconico' && !services.has('NicoNicoDouga')) return false;
    if (normalized.pvService === 'both' && (!services.has('Youtube') || !services.has('NicoNicoDouga'))) return false;
    if (normalized.audioComputed === 'yes' && song.audioComputed !== true) return false;
    if (normalized.audioComputed === 'no' && song.audioComputed === true) return false;
    return true;
  });
}
