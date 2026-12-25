/**
 * Playlist Store - プレイリストの永続管理
 *
 * IndexedDB と同期し、プレイリスト／フォルダのCRUD操作を提供。
 */

import { create } from 'zustand';
import type { NicoPlaylistSync, Playlist, PlaylistFolder, Song, SmartPlaylistRule, YouTubePlaylistSync } from '../types/vocadb';
import { storage } from '../utils/storage';
import { createStableId } from '../utils/id';
import { normalizeSmartPlaylistRule } from '../utils/smartPlaylistRule';
import { withDefaultSongName } from '../utils/entryNames';
import { translate, translateSourceText } from '../i18n';
import { useLanguageStore } from './languageStore';
import { showToast } from './toastStore';
import { useUiStore } from './uiStore';

const PLAYLISTS_KEY = 'playlists';
const FOLDERS_KEY   = 'playlistFolders';

function isLinked(playlist: Playlist): boolean {
  return playlist.youtubeSync?.enabled === true || playlist.nicoSync?.enabled === true;
}

/** 後で聴くプレイリストの固定 ID */
export const WATCH_LATER_ID = 'watch-later';
/** Legacy generated-playlist ID, retained only to remove old ephemeral data. */
export const LEGACY_DIG_PLAYLIST_ID = 'dig-playlist';

/** 「後で聴く」と、以前の復元で増えたその写し。 */
export const isWatchLater = (p: Playlist) => p.id === WATCH_LATER_ID || (p.isPinned === true && p.name === '後で聴く');

/** 以前の復元で増えた「後で聴く」（ID が違い、削除できない）を、曲を落とさず本来のリストへまとめる。 */
export function foldWatchLater(playlists: Playlist[]): Playlist[] {
  const lists = playlists.filter(isWatchLater);
  const main = lists.find(p => p.id === WATCH_LATER_ID);
  if (!main || lists.length < 2) return playlists;
  const seen = new Set(main.songs.map(song => song.id));
  const added = lists.flatMap(p => p === main ? [] : p.songs).filter(song => !seen.has(song.id) && seen.add(song.id));
  const merged = added.length === 0 ? main : {
    ...main,
    songs: [...main.songs, ...added],
    coverArtUrl: main.coverArtUrl ?? added[0].thumbUrl,
    updatedAt: Date.now(),
  };
  return playlists.flatMap(p => p === main ? [merged] : lists.includes(p) ? [] : [p]);
}

// ─── 追加結果 ───────────────────────────────────────────────────────────────
export interface AddSongResult {
  success: boolean;
  isDuplicate: boolean;
}

export interface AddSongsResult {
  success: boolean;
  added: number;
  duplicates: number;
}

export class PlaylistPersistenceError extends Error {
  readonly recoveryComplete: boolean;

  constructor(recoveryComplete: boolean) {
    super(recoveryComplete
      ? 'プレイリストを保存できませんでした。変更は反映されていません。'
      : 'プレイリストの保存に失敗し、保存状態の復旧も確認できませんでした。再読み込み前にデータを確認してください。');
    this.name = 'PlaylistPersistenceError';
    this.recoveryComplete = recoveryComplete;
  }
}

export interface RemovedSong {
  song: Song;
  index: number;
}

export interface RemovedSongsSnapshot {
  playlistId: string;
  removed: RemovedSong[];
  /**
   * Copies of each removed song id left in the playlist right after the removal. Undo brings
   * back as many copies as there were before (a removed duplicate comes back), but no more
   * (a song added again in the meantime is not doubled).
   */
  remainingCounts?: Record<number, number>;
  previousCoverArtUrl?: string;
  kind: 'remove' | 'duplicates';
}

export interface DeletedPlaylistSnapshot {
  playlist: Playlist;
  index: number;
}

/**
 * `songsRefreshedAt`: when a smart refresh or a sync last replaced the songs. Those automatic
 * updates leave `updatedAt` (the user's last change, shown as 「最終更新」 and used for the
 * library order) untouched. Stored data from before this field, or a hand-edited file, may
 * hold anything there, so read it through this guard.
 */
export function getSongsRefreshedAt(playlist: Playlist): number | undefined {
  const value: unknown = playlist.songsRefreshedAt;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

// ─── 並べ替えキー ────────────────────────────────────────────────────────────
export type SortKey = 'name' | 'artist' | 'publishDate' | 'addedOrder';

interface PlaylistState {
  hasHydrated: boolean;
  playlists: Playlist[];
  folders: PlaylistFolder[];

  replaceLibrary: (playlists: Playlist[], folders: PlaylistFolder[], expectedRevision?: string) => string;

  // ロード
  loadPlaylists: () => void;

  // プレイリスト CRUD
  createPlaylist: (name: string, folderId?: string) => Playlist;
  createPlaylistWithSongs: (
    name: string,
    songs: Song[],
    folderId?: string,
    details?: Partial<Pick<Playlist, 'description' | 'coverArtUrl' | 'smartRule'>>,
  ) => Playlist;
  deletePlaylist: (id: string) => DeletedPlaylistSnapshot | null;
  restoreDeletedPlaylist: (snapshot: DeletedPlaylistSnapshot) => boolean;
  updatePlaylist: (id: string, patch: Partial<Pick<Playlist, 'name' | 'description' | 'coverArtUrl' | 'folderId' | 'smartRule'>>) => void;
  createSmartPlaylist: (name: string, rule: SmartPlaylistRule, folderId?: string) => Playlist;
  createYouTubeLinkedPlaylist: (name: string, songs: Song[], sync: YouTubePlaylistSync, folderId?: string) => Playlist;
  applyYouTubeSync: (playlistId: string, songs: Song[], sync: YouTubePlaylistSync) => boolean;
  unlinkYouTubeSync: (playlistId: string) => boolean;
  createNicoLinkedPlaylist: (name: string, songs: Song[], sync: NicoPlaylistSync, folderId?: string) => Playlist;
  applyNicoSync: (playlistId: string, songs: Song[], sync: NicoPlaylistSync) => boolean;
  unlinkNicoSync: (playlistId: string) => boolean;
  replacePlaylistSongs: (playlistId: string, songs: Song[]) => void;

  // フォルダ CRUD
  createFolder: (name: string, parentId?: string) => PlaylistFolder;
  deleteFolder: (id: string) => void;
  renameFolder: (id: string, name: string) => void;

  // 曲操作
  /** 追加。戸り値で重複を通知。 */
  addSong: (playlistId: string, song: Song) => AddSongResult;
  /** 複数曲を一括追加。 */
  addSongs: (playlistId: string, songs: Song[]) => AddSongsResult;
  removeSong: (playlistId: string, songIndex: number) => RemovedSongsSnapshot | null;
  removeSongs: (playlistId: string, songIndexes: number[]) => RemovedSongsSnapshot | null;
  restoreRemovedSongs: (snapshot: RemovedSongsSnapshot, options?: { allowDuplicateIds?: boolean }) => number;
  removeSongById: (playlistId: string, songId: number) => void;
  reorderSongs: (playlistId: string, fromIndex: number, toIndex: number) => void;
  sortSongs: (playlistId: string, by: SortKey) => void;
  removeDuplicateSongs: (playlistId: string) => number;
  removeDuplicateSongsWithUndo: (playlistId: string) => RemovedSongsSnapshot | null;

  /** ソングが存在しなければ追加、存在すれば削除。true = 追加, false = 削除 */
  toggleSongInPlaylist: (playlistId: string, song: Song) => boolean;
  /** ソングがプレイリストに存在するかチェック */
  isSongInPlaylist: (playlistId: string, songId: number) => boolean;

  /** 「後で聴く」プレイリストを取得（なければ作成） */
  getOrCreateWatchLater: () => Playlist;
}

// ─── 保存用スリム化 ─────────────────────────────────────────────────────────
// artists 配列は詳細表示用で再取得可能。localStorageの容量節約のため保存時に除去。
// pvs は再生に必須なので保持するが、description・author 等の重いフィールドを削除。
function slimSongForStorage(song: Song): Song {
  return {
    ...song,
    artists: undefined,
    pvs: song.pvs?.map(pv => ({
      id: pv.id,
      pvId: pv.pvId,
      service: pv.service,
      pvType: pv.pvType,
      url: pv.url,
      disabled: pv.disabled,
      length: pv.length,
      name: pv.name,
    } as typeof pv)),
  };
}

// ─── 永続化ヘルパー ─────────────────────────────────────────────────────────
let publishedStorageSnapshot: [string | null, string | null] | undefined;

export const getPlaylistStorageSnapshot = () => publishedStorageSnapshot;
let playlistDatabaseRevision: string | undefined;
export const getPlaylistDatabaseRevision = () => playlistDatabaseRevision;

function rememberPublishedStorage() {
  try {
    publishedStorageSnapshot = [localStorage.getItem('diva_playlists'), localStorage.getItem('diva_playlistFolders')];
  } catch { publishedStorageSnapshot = undefined; }
}

function save(playlists: Playlist[], folders: PlaylistFolder[]): { success: boolean; rollbackSucceeded: boolean } {
  const slimmedPlaylists = playlists.map(pl => ({
    ...pl,
    songs: pl.songs.map(slimSongForStorage),
  }));
  return storage.setMany([
    { key: PLAYLISTS_KEY, value: slimmedPlaylists },
    { key: FOLDERS_KEY, value: folders },
  ]);
}

// ─── ソート実装 ─────────────────────────────────────────────────────────────
function sortSongsBy(songs: Song[], by: SortKey): Song[] {
  const copy = [...songs];
  switch (by) {
    case 'name':
      return copy.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    case 'artist':
      return copy.sort((a, b) => (a.artistString ?? '').localeCompare(b.artistString ?? '', 'ja'));
    case 'publishDate':
      return copy.sort((a, b) => (a.publishDate ?? '').localeCompare(b.publishDate ?? ''));
    case 'addedOrder':
    default:
      return copy; // 追加順はそのまま
  }
}

type AsyncPlaylistState = {
  [K in keyof PlaylistState]: PlaylistState[K] extends (...args: infer A) => infer R
    ? K extends 'isSongInPlaylist' ? PlaylistState[K] : (...args: A) => Promise<R>
    : PlaylistState[K]
};

export const usePlaylistStore = create<AsyncPlaylistState>((set, readState) => {
  let pending: { playlists: Playlist[]; folders: PlaylistFolder[] } | undefined;

  let hydrated = false;
  let tail: Promise<unknown> = Promise.resolve();
  const takePending = () => pending;
  const get = (): PlaylistState => ({ ...actions, playlists: readState().playlists, folders: readState().folders });
  const reportFailure = (recoveryComplete = true) => {
    const error = new PlaylistPersistenceError(recoveryComplete);
    const language = useLanguageStore.getState().language;
    showToast(translateSourceText(language, 'プレイリストを保存できませんでした'), recoveryComplete ? undefined : { action: { label: translate(language, 'settingsSaveBackup'), onAction: () => useUiStore.getState().openSettings('data') } });
    return error;
  };

  const commit = (playlists: Playlist[], folders: PlaylistFolder[]) => { pending = { playlists, folders }; };
  const actions: PlaylistState = {
  hasHydrated: false,
  playlists: [],
  folders:   [],
  replaceLibrary: (playlists, folders, expectedRevision) => {
    if (expectedRevision !== undefined && expectedRevision !== playlistDatabaseRevision) throw new Error('Saved library changed during backup restore');
    commit(playlists, folders);
    return ''; // The async wrapper returns the committed database revision.
  },

  // ─── ロード ────────────────────────────────────────────────────────────────
  loadPlaylists: () => {
    const rawStored = typeof indexedDB !== 'undefined' ? get().playlists : storage.get<Playlist[]>(PLAYLISTS_KEY) ?? [];
    const hadLegacyDigPlaylist = rawStored.some(playlist => playlist.id === LEGACY_DIG_PLAYLIST_ID);
    const stored = rawStored.filter(playlist => playlist.id !== LEGACY_DIG_PLAYLIST_ID).map(playlist => {
      const normalized = playlist.smartRule
        ? { ...playlist, smartRule: normalizeSmartPlaylistRule(playlist.smartRule) }
        : playlist;
      return { ...normalized, songs: normalized.songs.map(withDefaultSongName) };
    });
    const folders = typeof indexedDB !== 'undefined' ? get().folders : storage.get<PlaylistFolder[]>(FOLDERS_KEY) ?? [];
    // 「後で聴く」がなければ作成
    const hasWL = stored.some(p => p.id === WATCH_LATER_ID);
    const playlists = foldWatchLater(hasWL ? stored : [
      { id: WATCH_LATER_ID, name: '後で聴く', songs: [], isPinned: true, createdAt: Date.now(), updatedAt: Date.now() },
      ...stored,
    ]);
    if (!hasWL || hadLegacyDigPlaylist || playlists.length !== stored.length) commit(playlists, folders);
    else {
      rememberPublishedStorage();
      set({ playlists, folders });
    }
  },

  // ─── プレイリスト CRUD ──────────────────────────────────────────────────────
  createPlaylist: (name, folderId) => {
    const p: Playlist = {
      id: createStableId('playlist'),
      name,
      songs: [],
      folderId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const updated = [...get().playlists, p];
    const { folders } = get();
    commit(updated, folders);
    return p;
  },

  createPlaylistWithSongs: (name, songs, folderId, details) => {
    const songIds = new Set<number>();
    const uniqueSongs = songs.filter(song => {
      if (songIds.has(song.id)) return false;
      songIds.add(song.id);
      return true;
    });
    const playlist: Playlist = {
      id: createStableId('playlist'),
      name,
      songs: uniqueSongs,
      folderId,
      ...details,
      coverArtUrl: details?.coverArtUrl ?? uniqueSongs[0]?.thumbUrl,
      ...(details?.smartRule ? { smartRule: normalizeSmartPlaylistRule(details.smartRule) } : {}),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    commit([...get().playlists, playlist], get().folders);
    return playlist;
  },

  deletePlaylist: (id) => {
    // isPinned のプレイリストは削除不可
    const current = get().playlists;
    const index = current.findIndex(p => p.id === id);
    const target = index >= 0 ? current[index] : undefined;
    if (!target || target.isPinned) return null;
    const updated = current.filter(p => p.id !== id);
    commit(updated, get().folders);
    return { playlist: target, index };
  },

  restoreDeletedPlaylist: (snapshot) => {
    const current = get().playlists;
    if (current.some(p => p.id === snapshot.playlist.id)) return false;
    const index = Math.max(0, Math.min(snapshot.index, current.length));
    const updated = [...current];
    updated.splice(index, 0, snapshot.playlist);
    commit(updated, get().folders);
    return true;
  },

  updatePlaylist: (id, patch) => {
    const normalizedPatch = patch.smartRule
      ? { ...patch, smartRule: normalizeSmartPlaylistRule(patch.smartRule) }
      : patch;
    const updated = get().playlists.map(p =>
      p.id === id ? { ...p, ...normalizedPatch, updatedAt: Date.now() } : p
    );
    commit(updated, get().folders);
  },

  // ─── フォルダ CRUD ───────────────────────────────────────────────────────────
  createFolder: (name, parentId) => {
    const f: PlaylistFolder = {
      id: createStableId('folder'),
      name,
      parentId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const updated = [...get().folders, f];
    commit(get().playlists, updated);
    return f;
  },

  deleteFolder: (id) => {
    // フォルダ削除 → 所属プレイリストをルートへ移動、子フォルダも削除
    const allFolders = get().folders;

    // 削除対象フォルダと子孫を収集
    const toDelete = new Set<string>([id]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const f of allFolders) {
        if (f.parentId && toDelete.has(f.parentId) && !toDelete.has(f.id)) {
          toDelete.add(f.id);
          changed = true;
        }
      }
    }

    const updatedFolders = allFolders.filter(f => !toDelete.has(f.id));
    const updatedPlaylists = get().playlists.map(p =>
      p.folderId && toDelete.has(p.folderId) ? { ...p, folderId: undefined } : p
    );
    commit(updatedPlaylists, updatedFolders);
  },

  renameFolder: (id, name) => {
    const updated = get().folders.map(f =>
      f.id === id ? { ...f, name, updatedAt: Date.now() } : f
    );
    commit(get().playlists, updated);
  },

  // ─── 曲操作 ─────────────────────────────────────────────────────────────────
  addSong: (playlistId, song) => {
    let isDuplicate = false;
    let isReadOnly = false;
    let targetExists = false;
    const updated = get().playlists.map(p => {
      if (p.id !== playlistId) return p;
      targetExists = true;
      if (isLinked(p)) {
        isReadOnly = true;
        return p;
      }
      if (p.songs.some(s => s.id === song.id)) {
        isDuplicate = true;
        return p;
      }
      // カバーアート自動設定（未設定かつ初曲のとき）
      const newCover = (!p.coverArtUrl && p.songs.length === 0) ? song.thumbUrl : p.coverArtUrl;
      return { ...p, songs: [...p.songs, song], coverArtUrl: newCover, updatedAt: Date.now() };
    });
    if (!targetExists || isReadOnly) return { success: false, isDuplicate: false };
    if (!isDuplicate) {
      commit(updated, get().folders);
    }
    return { success: !isDuplicate, isDuplicate };
  },

  addSongs: (playlistId, songs) => {
    let added = 0;
    let duplicates = 0;
    let targetExists = false;
    let isReadOnly = false;
    const updated = get().playlists.map(p => {
      if (p.id !== playlistId) return p;
      targetExists = true;
      if (isLinked(p)) { isReadOnly = true; return p; }
      const existingIds = new Set(p.songs.map(s => s.id));
      const newSongs = songs.filter(s => {
        if (existingIds.has(s.id)) { duplicates++; return false; }
        existingIds.add(s.id);
        added++;
        return true;
      });
      return { ...p, songs: [...p.songs, ...newSongs], updatedAt: Date.now() };
    });
    if (!targetExists || isReadOnly) return { success: false, added: 0, duplicates: 0 };
    if (added > 0) commit(updated, get().folders);
    return { success: true, added, duplicates };
  },

  removeSong: (playlistId, songIndex) => get().removeSongs(playlistId, [songIndex]),
  removeSongs: (playlistId, songIndexes) => {
    const current = get().playlists;
    const target = current.find(p => p.id === playlistId);
    if (!target) return null;
    if (isLinked(target)) return null;
    const indexes = [...new Set(songIndexes)]
      .filter(index => Number.isInteger(index) && index >= 0 && index < target.songs.length)
      .sort((a, b) => a - b);
    if (indexes.length === 0) return null;

    const indexSet = new Set(indexes);
    const songs = target.songs.filter((_, index) => !indexSet.has(index));
    const removed = indexes.map(index => ({ song: target.songs[index], index }));
    const removedIds = new Set(removed.map(item => item.song.id));
    const remainingCounts: Record<number, number> = {};
    removedIds.forEach(id => { remainingCounts[id] = 0; });
    songs.forEach(song => {
      if (removedIds.has(song.id)) remainingCounts[song.id] += 1;
    });
    const snapshot: RemovedSongsSnapshot = {
      playlistId,
      removed,
      remainingCounts,
      previousCoverArtUrl: target.coverArtUrl,
      kind: 'remove',
    };
    const removedCover = snapshot.removed.some(item => item.song.thumbUrl === target.coverArtUrl);
    const updated = current.map(p => p.id !== playlistId ? p : {
      ...p,
      songs,
      coverArtUrl: removedCover ? songs[0]?.thumbUrl : p.coverArtUrl,
      updatedAt: Date.now(),
    });
    commit(updated, get().folders);
    return snapshot;
  },

  restoreRemovedSongs: (snapshot, options) => {
    const current = get().playlists;
    const target = current.find(p => p.id === snapshot.playlistId);
    if (!target) return 0;
    if (isLinked(target)) return 0;

    const allowDuplicateIds = options?.allowDuplicateIds ?? false;
    // How many copies of each id may come back: as many as the playlist had before the removal.
    const restorable = new Map<number, number>();
    if (!allowDuplicateIds) {
      const currentCounts = new Map<number, number>();
      target.songs.forEach(song => currentCounts.set(song.id, (currentCounts.get(song.id) ?? 0) + 1));
      const removedCounts = new Map<number, number>();
      snapshot.removed.forEach(item => removedCounts.set(item.song.id, (removedCounts.get(item.song.id) ?? 0) + 1));
      removedCounts.forEach((removedCount, id) => {
        const current = currentCounts.get(id) ?? 0;
        const remaining = snapshot.remainingCounts?.[id];
        // Without the counts: one copy, and only when the song is not in the playlist again.
        restorable.set(id, remaining === undefined ? (current > 0 ? 0 : 1) : Math.max(0, remaining + removedCount - current));
      });
    }
    const restored = [...target.songs];
    let count = 0;
    for (const removed of [...snapshot.removed].sort((a, b) => a.index - b.index)) {
      if (!allowDuplicateIds) {
        const left = restorable.get(removed.song.id) ?? 0;
        if (left <= 0) continue;
        restorable.set(removed.song.id, left - 1);
      }
      const index = Math.max(0, Math.min(removed.index, restored.length));
      restored.splice(index, 0, removed.song);
      count++;
    }
    if (count === 0) return 0;

    const currentFirstThumb = target.songs[0]?.thumbUrl;
    const coverWasAutoUpdated = target.coverArtUrl === currentFirstThumb || target.coverArtUrl === undefined;
    const updated = current.map(p => p.id !== snapshot.playlistId ? p : {
      ...p,
      songs: restored,
      coverArtUrl: coverWasAutoUpdated ? snapshot.previousCoverArtUrl : p.coverArtUrl,
      updatedAt: Date.now(),
    });
    commit(updated, get().folders);
    return count;
  },

  removeSongById: (playlistId, songId) => {
    const updated = get().playlists.map(p => {
      if (p.id !== playlistId) return p;
      if (isLinked(p)) return p;
      return { ...p, songs: p.songs.filter(s => s.id !== songId), updatedAt: Date.now() };
    });
    commit(updated, get().folders);
  },

  reorderSongs: (playlistId, fromIndex, toIndex) => {
    const updated = get().playlists.map(p => {
      if (p.id !== playlistId) return p;
      if (isLinked(p)) return p;
      const songs = [...p.songs];
      const [moved] = songs.splice(fromIndex, 1);
      songs.splice(toIndex, 0, moved);
      return { ...p, songs, updatedAt: Date.now() };
    });
    commit(updated, get().folders);
  },

  sortSongs: (playlistId, by) => {
    const updated = get().playlists.map(p => {
      if (p.id !== playlistId) return p;
      if (isLinked(p)) return p;
      return { ...p, songs: sortSongsBy(p.songs, by), updatedAt: Date.now() };
    });
    commit(updated, get().folders);
  },

  createSmartPlaylist: (name, smartRule, folderId) => {
    const normalizedRule = normalizeSmartPlaylistRule(smartRule);
    const playlist: Playlist = {
      id: createStableId('playlist'),
      name,
      songs: [],
      folderId,
      smartRule: normalizedRule,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const updated = [...get().playlists, playlist];
    commit(updated, get().folders);
    return playlist;
  },

  createYouTubeLinkedPlaylist: (name, songs, sync, folderId) => {
    const now = Date.now();
    const playlist: Playlist = {
      id: createStableId('playlist'),
      name,
      songs,
      folderId,
      coverArtUrl: songs[0]?.thumbUrl,
      youtubeSync: sync,
      createdAt: now,
      updatedAt: now,
    };
    const updated = [...get().playlists, playlist];
    commit(updated, get().folders);
    return playlist;
  },

  applyYouTubeSync: (playlistId, songs, sync) => {
    const target = get().playlists.find(playlist => playlist.id === playlistId);
    if (!target?.youtubeSync?.enabled || target.youtubeSync.playlistId !== sync.playlistId) return false;
    const updated = get().playlists.map(playlist => playlist.id === playlistId
      ? {
          ...playlist,
          songs,
          youtubeSync: sync,
          coverArtUrl: playlist.coverArtUrl ?? songs[0]?.thumbUrl,
          songsRefreshedAt: Date.now(),
        }
      : playlist);
    commit(updated, get().folders);
    return true;
  },

  unlinkYouTubeSync: (playlistId) => {
    const target = get().playlists.find(playlist => playlist.id === playlistId);
    if (!target?.youtubeSync) return false;
    const updated = get().playlists.map(playlist => playlist.id === playlistId
      ? { ...playlist, youtubeSync: undefined, updatedAt: Date.now() }
      : playlist);
    commit(updated, get().folders);
    return true;
  },

  createNicoLinkedPlaylist: (name, songs, sync, folderId) => {
    const now = Date.now();
    const playlist: Playlist = {
      id: createStableId('playlist'),
      name,
      songs,
      folderId,
      coverArtUrl: songs[0]?.thumbUrl,
      nicoSync: sync,
      createdAt: now,
      updatedAt: now,
    };
    const updated = [...get().playlists, playlist];
    commit(updated, get().folders);
    return playlist;
  },

  applyNicoSync: (playlistId, songs, sync) => {
    const target = get().playlists.find(playlist => playlist.id === playlistId);
    if (!target?.nicoSync?.enabled
      || target.nicoSync.sourceKind !== sync.sourceKind
      || target.nicoSync.sourceId !== sync.sourceId) return false;
    const updated = get().playlists.map(playlist => playlist.id === playlistId
      ? {
          ...playlist,
          songs,
          nicoSync: sync,
          coverArtUrl: playlist.coverArtUrl ?? songs[0]?.thumbUrl,
          songsRefreshedAt: Date.now(),
        }
      : playlist);
    commit(updated, get().folders);
    return true;
  },

  unlinkNicoSync: (playlistId) => {
    const target = get().playlists.find(playlist => playlist.id === playlistId);
    if (!target?.nicoSync) return false;
    const updated = get().playlists.map(playlist => playlist.id === playlistId
      ? { ...playlist, nicoSync: undefined, updatedAt: Date.now() }
      : playlist);
    commit(updated, get().folders);
    return true;
  },

  replacePlaylistSongs: (playlistId, songs) => {
    const updated = get().playlists.map(playlist => playlist.id === playlistId && !isLinked(playlist)
      ? { ...playlist, songs, songsRefreshedAt: Date.now() }
      : playlist);
    commit(updated, get().folders);
  },

  removeDuplicateSongs: (playlistId) => get().removeDuplicateSongsWithUndo(playlistId)?.removed.length ?? 0,

  removeDuplicateSongsWithUndo: (playlistId) => {
    const target = get().playlists.find(p => p.id === playlistId);
    if (!target) return null;
    const seen = new Set<number>();
    const indexes = target.songs.flatMap((song, index) => {
      if (seen.has(song.id)) return [index];
      seen.add(song.id);
      return [];
    });
    const snapshot = get().removeSongs(playlistId, indexes);
    return snapshot ? { ...snapshot, kind: 'duplicates' } : null;
  },

  toggleSongInPlaylist: (playlistId, song) => {
    const p = get().playlists.find(pl => pl.id === playlistId);
    if (!p) return false;
    const exists = p.songs.some(s => s.id === song.id);
    if (exists) {
      get().removeSongById(playlistId, song.id);
      return false;
    } else {
      return get().addSong(playlistId, song).success;
    }
  },

  isSongInPlaylist: (playlistId, songId) => {
    const p = get().playlists.find(pl => pl.id === playlistId);
    return p?.songs.some(s => s.id === songId) ?? false;
  },

  getOrCreateWatchLater: () => {
    const existing = get().playlists.find(p => p.id === WATCH_LATER_ID);
    if (existing) return existing;
    const wl: Playlist = {
      id: WATCH_LATER_ID,
      name: '後で聴く',
      songs: [],
      isPinned: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const updated = [wl, ...get().playlists];
    commit(updated, get().folders);
    return wl;
  },
  };
  const wrapped = { hasHydrated: false, playlists: [], folders: [], isSongInPlaylist: actions.isSongInPlaylist } as unknown as AsyncPlaylistState;
  for (const name of Object.keys(actions) as Array<keyof PlaylistState>) {
    if (typeof actions[name] !== 'function' || name === 'isSongInPlaylist') continue;
    const action = actions[name] as (...args: unknown[]) => unknown;
    const run = (...args: unknown[]) => {
      const execute = async () => {
        try {
          if (typeof indexedDB !== 'undefined') {
            const db = await import('../services/playlistDatabase');
            return await db.withPlaylistLock(async () => {
              let saved = await db.readPlaylistSnapshot(playlistDatabaseRevision);
              if (!saved) {
                // Keep the exact old bytes in IDB before releasing localStorage quota.
                const legacy = { playlists: localStorage.getItem('diva_playlists'), folders: localStorage.getItem('diva_playlistFolders') };
                const playlists: Playlist[] = legacy.playlists ? JSON.parse(legacy.playlists) : [];
                const folders: PlaylistFolder[] = legacy.folders ? JSON.parse(legacy.folders) : [];
                if (!Array.isArray(playlists) || !Array.isArray(folders)
                  || playlists.some(item => !item || typeof item.id !== 'string' || !Array.isArray(item.songs))
                  || folders.some(item => !item || typeof item.id !== 'string')) throw new Error('Invalid legacy playlists');
                await db.writePlaylistSnapshot({ playlists, folders }, { playlists: [], folders: [] }, null, legacy);
                saved = await db.readPlaylistSnapshot();
                if (!saved?.snapshot) throw new Error('Playlist migration could not be verified');
                if (JSON.stringify(saved.snapshot) !== JSON.stringify({ playlists, folders })) throw new Error('Playlist migration mismatch');
                // Remove only the exact values we copied, never a newer write from an old tab.
                try {
                  if (localStorage.getItem('diva_playlists') === legacy.playlists) localStorage.removeItem('diva_playlists');
                  if (localStorage.getItem('diva_playlistFolders') === legacy.folders) localStorage.removeItem('diva_playlistFolders');
                } catch { /* Durable IDB copy and exact legacy archive are already verified. */ }
              }
              if (saved.snapshot && hydrated && ['removeSong', 'removeSongs', 'reorderSongs'].includes(name)) {
                set(saved.snapshot);
                playlistDatabaseRevision = saved.revision;
                throw new Error('Playlist positions changed in another tab; retry from the current list');
              }
              if (!saved.snapshot && hydrated && name === 'loadPlaylists') return;
              if (saved.snapshot) set(saved.snapshot);
              playlistDatabaseRevision = saved.revision;
              pending = undefined;
              const result = action(...args);
              hydrated = true;
              const next = takePending();
              if (next) {
                const before = { playlists: readState().playlists, folders: readState().folders };
                playlistDatabaseRevision = await db.writePlaylistSnapshot(next, before, playlistDatabaseRevision);
                set(next);
                db.notifyPlaylistWrite(playlistDatabaseRevision);
              }
              return name === 'replaceLibrary' ? playlistDatabaseRevision : result;
            });
          }
          if (typeof localStorage !== 'undefined' && localStorage.getItem('diva_playlistRevision')) throw new Error('IndexedDB is required for the migrated library');
          pending = undefined;
          const result = action(...args);
          const next = takePending();
          if (next) {
            const saved = save(next.playlists, next.folders);
            if (!saved.success) throw new PlaylistPersistenceError(saved.rollbackSucceeded);
            rememberPublishedStorage();
            set(next);
          }
          return result;
        } catch (error) {
          throw reportFailure(error instanceof PlaylistPersistenceError ? error.recoveryComplete : true);
        } finally { pending = undefined; if (!readState().hasHydrated) set({ hasHydrated: true }); }
      };
      const result = tail.catch(() => undefined).then(execute);
      // Callers can await the rejection; event handlers which discard it still get the error toast.
      tail = result.catch(() => undefined);
      return result;
    };
    Object.assign(wrapped, { [name]: run });
  }
  return wrapped;
});
