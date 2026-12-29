import type { Playlist, PlaylistFolder, Song, SmartPlaylistRule } from '../types/vocadb';
import type { AppLanguage } from '../stores/languageStore';
import { normalizeSmartPlaylistRule } from './smartPlaylist';
import { formatTotalDuration as formatTotalDurationForLanguage } from './songMeta';

export type PlaylistBackupFolder = {
  id: string;
  name: string;
  parentId?: string;
};

export type PlaylistBackupItem = {
  name: string;
  description?: string;
  coverArtUrl?: string;
  folderId?: string;
  smartRule?: Playlist['smartRule'];
  youtubeSync?: Playlist['youtubeSync'];
  nicoSync?: Playlist['nicoSync'];
  songs: Song[];
};

export function toSafeFileName(name: string): string {
  return name.trim().replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, '_') || 'playlist';
}

/** Total length of a playlist: 1時間19分 / 34分 (English: 1 hr 19 min / 34 min). */
export function formatTotalDuration(totalSeconds: number, language: AppLanguage = 'ja'): string {
  return formatTotalDurationForLanguage(totalSeconds, language);
}

/** The name itself when it is free, otherwise 「{name} (2)」, 「{name} (3)」… */
export function uniquePlaylistName(name: string, existingNames: Iterable<string>): string {
  const base = name.trim();
  const used = new Set(existingNames);
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base} (${suffix})`)) suffix += 1;
  return `${base} (${suffix})`;
}

export function downloadJson(fileName: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function parseYouTubePlaylistSync(value: unknown): Playlist['youtubeSync'] | undefined {
  if (!isRecord(value)
    || typeof value.playlistId !== 'string'
    || !/^[A-Za-z0-9_-]{8,100}$/.test(value.playlistId)
    || typeof value.sourceUrl !== 'string'
    || typeof value.enabled !== 'boolean'
    || typeof value.intervalHours !== 'number'
    || !Number.isInteger(value.intervalHours)
    || value.intervalHours < 1
    || value.intervalHours > 168) return undefined;
  const statuses = ['never', 'success', 'partial', 'error'] as const;
  const nonNegativeInteger = (item: unknown): number | undefined =>
    typeof item === 'number' && Number.isInteger(item) && item >= 0 ? item : undefined;
  return {
    playlistId: value.playlistId,
    sourceUrl: value.sourceUrl,
    enabled: value.enabled,
    intervalHours: value.intervalHours,
    lastAttemptAt: nonNegativeInteger(value.lastAttemptAt),
    lastSuccessfulAt: nonNegativeInteger(value.lastSuccessfulAt),
    nextSyncAt: nonNegativeInteger(value.nextSyncAt),
    lastStatus: typeof value.lastStatus === 'string' && statuses.includes(value.lastStatus as typeof statuses[number])
      ? value.lastStatus as typeof statuses[number]
      : undefined,
    lastVideoCount: nonNegativeInteger(value.lastVideoCount),
    lastMatchedCount: nonNegativeInteger(value.lastMatchedCount),
    lastUnmatchedCount: nonNegativeInteger(value.lastUnmatchedCount),
    lastError: typeof value.lastError === 'string' ? value.lastError.slice(0, 500) : undefined,
  };
}

export function parseNicoPlaylistSync(value: unknown): Playlist['nicoSync'] | undefined {
  if (!isRecord(value)
    || (value.sourceKind !== 'mylist' && value.sourceKind !== 'series')
    || typeof value.sourceId !== 'string'
    || !/^\d{1,20}$/.test(value.sourceId)
    || typeof value.sourceUrl !== 'string'
    || typeof value.enabled !== 'boolean'
    || typeof value.intervalHours !== 'number'
    || !Number.isInteger(value.intervalHours)
    || value.intervalHours < 1
    || value.intervalHours > 168) return undefined;
  const statuses = ['never', 'success', 'partial', 'error'] as const;
  const nonNegativeInteger = (item: unknown): number | undefined =>
    typeof item === 'number' && Number.isInteger(item) && item >= 0 ? item : undefined;
  return {
    sourceKind: value.sourceKind,
    sourceId: value.sourceId,
    sourceUrl: value.sourceUrl,
    enabled: value.enabled,
    intervalHours: value.intervalHours,
    lastAttemptAt: nonNegativeInteger(value.lastAttemptAt),
    lastSuccessfulAt: nonNegativeInteger(value.lastSuccessfulAt),
    nextSyncAt: nonNegativeInteger(value.nextSyncAt),
    lastStatus: typeof value.lastStatus === 'string' && statuses.includes(value.lastStatus as typeof statuses[number])
      ? value.lastStatus as typeof statuses[number]
      : undefined,
    lastVideoCount: nonNegativeInteger(value.lastVideoCount),
    lastMatchedCount: nonNegativeInteger(value.lastMatchedCount),
    lastUnmatchedCount: nonNegativeInteger(value.lastUnmatchedCount),
    lastError: typeof value.lastError === 'string' ? value.lastError.slice(0, 500) : undefined,
  };
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseImportedSong(value: unknown): Song | null {
  if (!isRecord(value) || typeof value.id !== 'number' || typeof value.name !== 'string') return null;

  const pvs = Array.isArray(value.pvs) ? value.pvs : undefined;
  const songType = typeof value.songType === 'string' ? value.songType as Song['songType'] : 'Original';
  const artistString = typeof value.artistString === 'string' ? value.artistString : '';

  return {
    artistString,
    createDate: '',
    defaultName: value.name,
    defaultNameLanguage: 'Unspecified',
    favoritedTimes: nonNegativeNumber(value.favoritedTimes) ?? 0,
    id: value.id,
    lengthSeconds: nonNegativeNumber(value.lengthSeconds) ?? 0,
    name: value.name,
    // Unknown views stay unknown: 0 would count as a real number of plays.
    nicoViews: nonNegativeNumber(value.nicoViews),
    publishDate: typeof value.publishDate === 'string' ? value.publishDate : undefined,
    pvs: pvs as Song['pvs'],
    pvServices: '',
    ratingScore: 0,
    songType,
    status: 'Finished',
    thumbUrl: typeof value.thumbUrl === 'string' ? value.thumbUrl : undefined,
    version: 0,
    youtubeViews: nonNegativeNumber(value.youtubeViews),
  };
}

/** Shared with the full backup. */
export function parseSmartRule(value: unknown): SmartPlaylistRule | undefined {
  if (!isRecord(value)) return undefined;
  const excludedSongTypes = Array.isArray(value.excludedSongTypes)
    ? value.excludedSongTypes.filter((item): item is SmartPlaylistRule['excludedSongTypes'][number] => typeof item === 'string' && [
      'Original', 'Remaster', 'Remix', 'Cover', 'Arrangement', 'Instrumental', 'Mashup', 'MusicPV', 'DramaPV', 'Other', 'Unspecified',
    ].includes(item))
    : [];
  if (typeof value.minYoutubeViews !== 'number' || !Number.isInteger(value.minYoutubeViews) || value.minYoutubeViews < 0) return undefined;
  if (typeof value.minNicoViews !== 'number' || !Number.isInteger(value.minNicoViews) || value.minNicoViews < 0) return undefined;
  const producerId = typeof value.producerId === 'number' && Number.isInteger(value.producerId) && value.producerId > 0
    ? value.producerId
    : undefined;
  return normalizeSmartPlaylistRule({
    minYoutubeViews: value.minYoutubeViews,
    minNicoViews: value.minNicoViews,
    excludedSongTypes,
    maxSongs: value.maxSongs as SmartPlaylistRule['maxSongs'],
    sortBy: value.sortBy as SmartPlaylistRule['sortBy'],
    producerId,
    producerName: typeof value.producerName === 'string' ? value.producerName : undefined,
    publishYearFrom: typeof value.publishYearFrom === 'string' ? value.publishYearFrom : undefined,
    publishYearTo: typeof value.publishYearTo === 'string' ? value.publishYearTo : undefined,
    lengthMinSeconds: typeof value.lengthMinSeconds === 'string' ? value.lengthMinSeconds : undefined,
    lengthMaxSeconds: typeof value.lengthMaxSeconds === 'string' ? value.lengthMaxSeconds : undefined,
    pvService: value.pvService as SmartPlaylistRule['pvService'],
    audioComputed: value.audioComputed as SmartPlaylistRule['audioComputed'],
  });
}

export function parsePlaylistImport(data: unknown): { name: string; description?: string; coverArtUrl?: string; songs: Song[] } | null {
  if (!isRecord(data)) return null;
  const playlist = isRecord(data.playlist) ? data.playlist : data;
  if (!isRecord(playlist) || typeof playlist.name !== 'string' || !Array.isArray(playlist.songs)) return null;

  const songs = playlist.songs.map(parseImportedSong).filter((song): song is Song => song !== null);
  if (songs.length === 0) return null;

  return {
    name: playlist.name,
    description: typeof playlist.description === 'string' ? playlist.description : undefined,
    coverArtUrl: typeof playlist.coverArtUrl === 'string' ? playlist.coverArtUrl : undefined,
    songs,
  };
}

export function parsePlaylistBackup(data: unknown): { folders: PlaylistBackupFolder[]; playlists: PlaylistBackupItem[] } | null {
  if (!isRecord(data) || !Array.isArray(data.folders) || !Array.isArray(data.playlists)) return null;

  const folders = data.folders
    .filter(isRecord)
    .filter(folder => typeof folder.id === 'string' && typeof folder.name === 'string')
    .map(folder => ({
      id: folder.id as string,
      name: folder.name as string,
      parentId: typeof folder.parentId === 'string' ? folder.parentId : undefined,
    }));

  const playlists = data.playlists
    .filter(isRecord)
    .filter(playlist => typeof playlist.name === 'string' && Array.isArray(playlist.songs))
    .map(playlist => ({
      name: playlist.name as string,
      description: typeof playlist.description === 'string' ? playlist.description : undefined,
      coverArtUrl: typeof playlist.coverArtUrl === 'string' ? playlist.coverArtUrl : undefined,
      folderId: typeof playlist.folderId === 'string' ? playlist.folderId : undefined,
      smartRule: parseSmartRule(playlist.smartRule),
      youtubeSync: parseYouTubePlaylistSync(playlist.youtubeSync),
      nicoSync: parseNicoPlaylistSync(playlist.nicoSync),
      songs: (playlist.songs as unknown[]).map(parseImportedSong).filter((song): song is Song => song !== null),
    }));

  if (folders.length === 0 && playlists.length === 0) return null;
  return { folders, playlists };
}

function serializeSong(song: Song, index: number) {
  return {
    index,
    id: song.id,
    name: song.name,
    artistString: song.artistString,
    songType: song.songType,
    publishDate: song.publishDate,
    lengthSeconds: song.lengthSeconds,
    favoritedTimes: song.favoritedTimes,
    youtubeViews: song.youtubeViews,
    nicoViews: song.nicoViews,
    thumbUrl: song.thumbUrl,
    pvs: song.pvs,
  };
}

export function createPlaylistExportPayload(playlist: Playlist, exportedAt = new Date().toISOString()) {
  return {
    version: 1,
    exportedAt,
    playlist: {
      id: playlist.id,
      name: playlist.name,
      description: playlist.description,
      coverArtUrl: playlist.coverArtUrl,
      isPinned: playlist.isPinned,
      createdAt: playlist.createdAt,
      updatedAt: playlist.updatedAt,
      songs: playlist.songs.map(serializeSong),
    },
  };
}

export function createAllPlaylistsBackupPayload(
  folders: PlaylistFolder[],
  playlists: Playlist[],
  exportedAt = new Date().toISOString(),
) {
  return {
    version: 1,
    exportedAt,
    folders: folders.map(folder => ({
      id: folder.id,
      name: folder.name,
      parentId: folder.parentId,
      createdAt: folder.createdAt,
      updatedAt: folder.updatedAt,
    })),
    playlists: playlists.map(playlist => ({
      id: playlist.id,
      name: playlist.name,
      description: playlist.description,
      coverArtUrl: playlist.coverArtUrl,
      folderId: playlist.folderId,
      smartRule: playlist.smartRule,
      youtubeSync: playlist.youtubeSync,
      nicoSync: playlist.nicoSync,
      isPinned: playlist.isPinned,
      createdAt: playlist.createdAt,
      updatedAt: playlist.updatedAt,
      songs: playlist.songs.map(serializeSong),
    })),
  };
}
