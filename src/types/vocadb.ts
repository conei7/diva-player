/**
 * VocaDB API response types
 * Based on: https://vocadb.net/swagger/index.html
 */

import type { VoiceSynthArtistType } from '../config/voiceSynthTypes';

// ─── PV (動画) ───
export type PVService = 'Youtube' | 'NicoNicoDouga' | 'SoundCloud' | 'Vimeo' | 'Piapro' | 'Bilibili' | 'File' | 'LocalFile' | 'Creofuga' | 'Bandcamp';
export type PVType = 'Original' | 'Reprint' | 'Other';
export type PVPreference = 'auto' | 'Youtube' | 'NicoNicoDouga';

export interface PV {
  author: string;
  disabled: boolean;
  id: number;
  length: number;
  name: string;
  publishDate?: string;
  pvId: string;
  service: PVService;
  pvType: PVType;
  thumbUrl?: string;
  url: string;
  description?: string;
}

// ─── アーティスト ───
export type ArtistType = VoiceSynthArtistType | 'Producer' | 'Vocalist' | 'Illustrator' | 'Lyricist' | 'Animator' | 'CoverArtist' | 'OtherVocalist' | 'OtherGroup' | 'OtherIndividual' | 'Unknown' | 'Band' | 'Circle' | 'Label' | 'Instrumentalist' | 'Designer';
export type ArtistCategory = 'Producer' | 'Vocalist' | 'Illustrator' | 'Lyricist' | 'Animator' | 'Band' | 'Circle' | 'Label' | 'Subject' | 'Nothing' | 'Other';

export interface ArtistRef {
  additionalNames: string;
  artistType: ArtistType;
  deleted: boolean;
  id: number;
  name: string;
  pictureMime?: string;
  releaseDate?: string;
  status: string;
  version: number;
}

export interface ArtistForSong {
  // VocaDB omits the nested artist object for custom-name credits while
  // retaining the display name and song-artist row id.
  artist?: ArtistRef;
  categories: ArtistCategory;
  effectiveRoles: string;
  id: number;
  isCustomName: boolean;
  isSupport: boolean;
  name: string;
  roles: string;
}

// ─── 曲 ───
export type SongType = 'Original' | 'Remaster' | 'Remix' | 'Cover' | 'Arrangement' | 'Instrumental' | 'Mashup' | 'MusicPV' | 'DramaPV' | 'Other' | 'Unspecified';

export interface SongTagRef {
  tag: {
    name: string;
  };
}

export interface Song {
  artists?: ArtistForSong[];
  artistString: string;
  createDate: string;
  defaultName: string;
  defaultNameLanguage: string;
  favoritedTimes: number;
  id: number;
  lengthSeconds: number;
  name: string;
  originalVersionId?: number;
  isSelfCover?: boolean;
  hasLyrics?: boolean;
  publishDate?: string;
  pvs?: PV[];
  pvServices: string;
  ratingScore: number;
  songType: SongType;
  status: string;
  tags?: SongTagRef[];
  thumbUrl?: string;
  version: number;
  youtubeViews?: number;
  nicoViews?: number;
  viewGrowth?: number;
  averageDailyGrowth?: number;
  growthRate?: number;
  surgeRate?: number;
  trendTier?: number;
  trendWindowDays?: number;
  audioComputed?: boolean;
  bpm?: number;
  bpmAlternative?: number;
  bpmConfidence?: number;
  musicalKey?: string;
  keyMode?: 'major' | 'minor';
  keyConfidence?: number;
  chorusStartSeconds?: number;
  chorusEndSeconds?: number;
  chorusConfidence?: number;
  audioInstruments?: { key: string; score: number }[];
}

export interface AlbumSummary {
  id: number;
  name: string;
  releaseDate?: string;
  coverUrl?: string;
}

// ─── 検索結果 ───
export interface PartialFindResult<T> {
  items: T[];
  term: string;
  totalCount: number;
}

export type SongSearchResult = PartialFindResult<Song>;

// ─── 検索パラメータ ───
export type SongSortRule = 'None' | 'Name' | 'AdditionDate' | 'PublishDate' | 'FavoritedTimes' | 'RatingScore' | 'TagUsageCount' | 'SongType';
export type NameMatchMode = 'Auto' | 'Partial' | 'Exact' | 'StartsWith' | 'Words';
export type ContentLanguagePreference = 'Default' | 'Japanese' | 'Romaji' | 'English';
export type VocalistMatchMode = 'Any' | 'All' | 'Exact';

export interface SongSearchParams {
  query?: string;
  artistId?: number;
  artistIds?: number[];
  artistParticipationStatus?: 'Everything' | 'OnlyMainAlbums' | 'OnlyCollaborations';
  tagName?: string[];
  tagId?: number[];
  sort?: SongSortRule;
  songTypes?: SongType[];
  minScore?: number;
  maxResults?: number;
  start?: number;
  getTotalCount?: boolean;
  fields?: string;
  lang?: ContentLanguagePreference;
  nameMatchMode?: NameMatchMode;
  minBpm?: number;
  maxBpm?: number;
  onlyWithPVs?: boolean;
  /** Default true. False skips our own view counts, for lists that do not show them. */
  withViews?: boolean;
}

// ─── アーティスト検索 ───
export interface Artist {
  id: number;
  name: string;
  artistType: ArtistType;
  /** Other names, separated by commas (「Kikuo, …」). Only name searches ask for them. */
  additionalNames?: string;
}

export type ArtistSearchResult = PartialFindResult<Artist>;

// ─── プレイリスト ───
export interface YouTubePlaylistSync {
  playlistId: string;
  sourceUrl: string;
  enabled: boolean;
  intervalHours: number;
  lastAttemptAt?: number;
  lastSuccessfulAt?: number;
  nextSyncAt?: number;
  lastStatus?: 'never' | 'success' | 'partial' | 'error';
  lastVideoCount?: number;
  lastMatchedCount?: number;
  lastUnmatchedCount?: number;
  lastError?: string;
}

export interface NicoPlaylistSync {
  sourceKind: 'mylist' | 'series';
  sourceId: string;
  sourceUrl: string;
  enabled: boolean;
  intervalHours: number;
  lastAttemptAt?: number;
  lastSuccessfulAt?: number;
  nextSyncAt?: number;
  lastStatus?: 'never' | 'success' | 'partial' | 'error';
  lastVideoCount?: number;
  lastMatchedCount?: number;
  lastUnmatchedCount?: number;
  lastError?: string;
}

export interface Playlist {
  id: string;
  name: string;
  description?: string;
  coverArtUrl?: string;
  folderId?: string;       // null / undefined = ルート直下
  songs: Song[];
  createdAt: number;
  /** 利用者が最後に変更した時刻（「最終更新」・ライブラリの並び）。自動の更新では進めない。 */
  updatedAt: number;
  /** スマートの再計算や同期で曲が最後に入れ替わった時刻（updatedAt は進めない）。 */
  songsRefreshedAt?: number;
  /** true = 削除・移動不可のシステムプレイリスト（後で聴く等） */
  isPinned?: boolean;
  /** 条件保存型プレイリスト。曲一覧は表示時に再計算される。 */
  smartRule?: SmartPlaylistRule;
  /** YouTube公開プレイリストとの一方向ミラー設定。 */
  youtubeSync?: YouTubePlaylistSync;
  /** ニコニコの公開マイリスト／シリーズとの一方向ミラー設定。 */
  nicoSync?: NicoPlaylistSync;
}

export interface SmartPlaylistRule {
  minYoutubeViews: number;
  minNicoViews: number;
  excludedSongTypes: SongType[];
  /** 保存する曲数。allは全件を分割取得。旧データの未設定値は200。 */
  maxSongs?: SmartPlaylistMaxSongs;
  /** 候補の並び順。旧データではFavoritedTimesとして扱う。 */
  sortBy?: SmartPlaylistSortBy;
  producerId?: number;
  producerName?: string;
  publishYearFrom?: string;
  publishYearTo?: string;
  lengthMinSeconds?: string;
  lengthMaxSeconds?: string;
  pvService?: 'any' | 'youtube' | 'niconico' | 'both';
  audioComputed?: 'any' | 'yes' | 'no';
}

export type SmartPlaylistMaxSongs = 50 | 100 | 200 | 'all';
export type SmartPlaylistSortBy = 'FavoritedTimes' | 'YoutubeViews' | 'NicoViews' | 'PublishDate';

/** プレイリストをまとめるフォルダ（ツリー構造対応） */
export interface PlaylistFolder {
  id: string;
  name: string;
  parentId?: string;       // null / undefined = ルート直下
  createdAt: number;
  updatedAt: number;
}

// ─── プレイヤー状態で使う再生可能PV情報 ───
export interface PlayablePV {
  song: Song;
  pv: PV;
}
