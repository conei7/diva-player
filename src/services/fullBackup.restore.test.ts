import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import type { Playlist, Song } from '../types/vocadb';

// The real stores and IndexedDB: save a file, read it back and restore it.
let values: Map<string, string>;
beforeEach(() => {
  vi.resetModules();
  values = new Map();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() { return values.size; },
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const song = (id: number) => ({ id, name: `曲${id}`, thumbUrl: `${id}.jpg` }) as Song;
const list = (id: string, name: string, songIds: number[], extra: Partial<Playlist> = {}): Playlist =>
  ({ id, name, songs: songIds.map(song), createdAt: 1, updatedAt: 1, ...extra });
const watchLater = (songIds: number[], id = 'watch-later') => list(id, '後で聴く', songIds, { isPinned: true });
const rule = { minYoutubeViews: 0, minNicoViews: 0, excludedSongTypes: [], publishYearFrom: '2020' };

async function setup() {
  const backup = await import('./fullBackup');
  const { usePlaylistStore } = await import('../stores/playlistStore');
  const { useRatingStore } = await import('../stores/ratingStore');
  await usePlaylistStore.getState().loadPlaylists();
  const saveFile = async (): Promise<unknown> => JSON.parse(JSON.stringify(await backup.createFullBackup()));
  const setLists = (playlists: Playlist[]) => usePlaylistStore.getState().replaceLibrary(playlists, []);
  const restore = async (file: unknown, mode: 'merge' | 'replace' = 'merge', ratingPriority: 'backup' | 'current' = 'backup') =>
    backup.executeFullBackupImport(backup.parseFullBackup(file)!, { mode, ratingPriority });
  const lists = () => usePlaylistStore.getState().playlists.map(item => [item.name, item.songs.map(entry => entry.id)]);
  return { ...backup, usePlaylistStore, useRatingStore, saveFile, setLists, restore, lists };
}

describe('cleared ratings in a full backup', () => {
  it('saves a restorable file after a rating was cleared', async () => {
    const { useRatingStore, saveFile, parseFullBackup } = await setup();
    useRatingStore.getState().setRating(10, 5);
    useRatingStore.getState().setRating(11, 3);
    useRatingStore.getState().setRating(11, 3);
    expect(useRatingStore.getState().ratings).toEqual({ 10: 5 });
    // A browser that cleared a rating with an earlier version still holds the 0.
    useRatingStore.setState({ ratings: { 10: 5, 11: 0 } });

    const file = await saveFile();
    expect(file).toMatchObject({ manifest: { ratingCount: 1 }, sections: { ratings: { 10: 5 } } });
    expect(parseFullBackup(file)).toMatchObject({ canRestore: true, validationIssues: [] });
  });

  it('restores a file already saved with cleared ratings, but still rejects a wrong count', async () => {
    const { useRatingStore, saveFile, parseFullBackup, restore } = await setup();
    const saved = await saveFile() as { manifest: object; sections: object };
    const file = (ratingCount: number) => ({
      ...saved,
      manifest: { ...saved.manifest, ratingCount },
      sections: { ...saved.sections, ratings: { 10: 5, 11: 0, 12: 0 } },
    });

    expect(parseFullBackup(file(3))).toMatchObject({ canRestore: true, ratingCount: 1, invalidItems: 0 });
    expect(parseFullBackup(file(4))).toMatchObject({ canRestore: false, validationIssues: [{ kind: 'manifest-mismatch' }] });
    useRatingStore.setState({ ratings: { 10: 0, 20: 4 } });
    const result = await restore(file(3), 'merge', 'current');
    expect(useRatingStore.getState().ratings).toEqual({ 10: 5, 20: 4 });
    expect(result).toMatchObject({ before: { ratingCount: 1 }, after: { ratingCount: 2 } });
  });
});

describe('adding a full backup to the current playlists', () => {
  it('adds nothing when the same backup is restored again', async () => {
    const { setLists, saveFile, restore, lists } = await setup();
    await setLists([watchLater([1, 2]), list('a', '作業用', [3, 4]), list('s', 'スマート', [5], { smartRule: rule })]);
    const file = await saveFile();
    const before = lists();

    await restore(file);
    await restore(file);
    expect(lists()).toEqual(before);
  });

  it('puts the saved 後で聴く songs into the existing list', async () => {
    const { setLists, saveFile, restore, usePlaylistStore, lists } = await setup();
    await setLists([watchLater([1, 2, 3])]);
    const file = await saveFile();
    await setLists([watchLater([3, 9])]);

    await restore(file);
    expect(lists()).toEqual([['後で聴く', [3, 9, 1, 2]]]);
    expect(usePlaylistStore.getState().playlists[0].id).toBe('watch-later');
  });

  it('keeps both versions of a playlist when the saved one has songs the current one lacks', async () => {
    const { setLists, saveFile, restore, usePlaylistStore, lists } = await setup();
    await setLists([watchLater([]), list('a', '作業用', [1, 2]), list('b', '朝', [5]), list('s', 'スマート', [7], { smartRule: rule })]);
    const file = await saveFile();
    await setLists([
      watchLater([]), list('a', '作業用', [2, 3]), list('b', '朝', [6, 5]),
      list('s', 'スマート', [8], { smartRule: { ...rule, publishYearFrom: '2024' } }),
    ]);

    await restore(file);
    const expected = [['後で聴く', []], ['作業用', [2, 3]], ['朝', [6, 5]], ['スマート', [8]], ['作業用', [1, 2]], ['スマート', [7]]];
    expect(lists()).toEqual(expected);
    expect(new Set(usePlaylistStore.getState().playlists.map(item => item.id)).size).toBe(expected.length);
    await restore(file);
    expect(lists()).toEqual(expected);
  });

  it.each([
    ['YouTube', { youtubeSync: { playlistId: 'PL12345678', sourceUrl: '', enabled: true, intervalHours: 24 } }],
    ['ニコニコ', { nicoSync: { sourceKind: 'mylist', sourceId: '1', sourceUrl: '', enabled: true, intervalHours: 24 } }],
  ] as [string, Partial<Playlist>][])('does not add a %s list again after a sync changed its songs', async (_, link) => {
    const { setLists, saveFile, restore, usePlaylistStore, lists } = await setup();
    await setLists([watchLater([]), list('a', 'リンク', [1, 2, 3], link)]);
    const file = await saveFile();
    const sync = async () => {
      for (const { id, youtubeSync, nicoSync } of usePlaylistStore.getState().playlists) {
        if (youtubeSync) await usePlaylistStore.getState().applyYouTubeSync(id, [song(2), song(3)], youtubeSync);
        if (nicoSync) await usePlaylistStore.getState().applyNicoSync(id, [song(2), song(3)], nicoSync);
      }
    };

    await sync();
    await restore(file);
    expect(lists()).toEqual([['後で聴く', []], ['リンク', [2, 3]]]);

    // Unlinked since the backup: the linked list comes back once, also after its next sync.
    await setLists([watchLater([]), list('a', 'リンク', [9])]);
    await restore(file);
    await sync();
    await restore(file);
    expect(lists()).toEqual([['後で聴く', []], ['リンク', [9]], ['リンク', [2, 3]]]);
  });

  it('brings the saved song order back as one copy', async () => {
    const { setLists, saveFile, restore, lists } = await setup();
    await setLists([watchLater([]), list('a', '作業用', [5, 6, 7]), list('b', '朝', [1, 2])]);
    const file = await saveFile();
    await setLists([watchLater([]), list('a', '作業用', [6, 7, 5]), list('b', '朝', [3, 1, 4, 2])]);

    await restore(file);
    await restore(file);
    expect(lists()).toEqual([['後で聴く', []], ['作業用', [6, 7, 5]], ['朝', [3, 1, 4, 2]], ['作業用', [5, 6, 7]]]);
  });

  it('keeps every playlist of the backup, even two alike', async () => {
    const { setLists, saveFile, restore, lists } = await setup();
    await setLists([watchLater([]), list('a', '同じ', [1]), list('b', '同じ', [1])]);
    const file = await saveFile();
    await setLists([watchLater([]), list('c', '今の', [2])]);

    await restore(file);
    expect(lists()).toEqual([['後で聴く', []], ['今の', [2]], ['同じ', [1]], ['同じ', [1]]]);
  });

  it.each(['merge', 'replace'] as const)('folds an extra 後で聴く saved in the file (%s)', async mode => {
    const { setLists, saveFile, restore, lists } = await setup();
    await setLists([watchLater([1]), watchLater([1, 2], 'copy'), list('a', '作業用', [3])]);
    const file = await saveFile();
    await setLists([watchLater([])]);

    await restore(file, mode);
    expect(lists()).toEqual([['後で聴く', [1, 2]], ['作業用', [3]]]);
  });
});
