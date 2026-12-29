import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, forceCloseDatabase } from 'fake-indexeddb';
import type { Playlist, Song } from '../types/vocadb';

const song = (id: number) => ({ id, name: `song-${id}` } as Song);
let opened: IDBDatabase[];

beforeEach(() => {
  vi.resetModules();
  opened = [];
  const factory = new IDBFactory();
  const open = factory.open.bind(factory);
  vi.spyOn(factory, 'open').mockImplementation((name, version) => {
    const request = open(name, version);
    request.addEventListener('success', () => opened.push(request.result));
    return request;
  });
  vi.stubGlobal('indexedDB', factory);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** Closes the connection as the browser does it, which sends the close event. */
async function dropConnection(): Promise<void> {
  const database = opened.at(-1)!;
  const closed = new Promise(resolve => database.addEventListener('close', resolve));
  forceCloseDatabase(database as never);
  await closed;
}

describe('saving after the browser dropped a database connection', () => {
  async function addPlay(songId: number): Promise<void> {
    const { HISTORY_STORES, openHistoryDb } = await import('./historyDatabase');
    const tx = (await openHistoryDb()).transaction(HISTORY_STORES.plays, 'readwrite');
    tx.objectStore(HISTORY_STORES.plays).add({ s: songId, t: songId });
    await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); });
  }

  it('stores the next play in the history', async () => {
    const { getPlayedSongIds } = await import('./historyDatabase');
    await addPlay(1);
    await dropConnection();
    await addPlay(2);
    expect([...await getPlayedSongIds()]).toEqual([1, 2]);
    expect(opened).toHaveLength(2);
  });

  it('opens the history again after a failed attempt', async () => {
    vi.mocked(indexedDB.open).mockImplementationOnce(() => { throw new Error('unavailable'); });
    await expect(addPlay(1)).rejects.toThrow('unavailable');
    await addPlay(2);
    expect(opened).toHaveLength(1);
  });

  it('stores the next playlist change', async () => {
    const { readPlaylistSnapshot, writePlaylistSnapshot } = await import('./playlistDatabase');
    const empty = { playlists: [], folders: [] };
    const saved = { playlists: [{ id: 'a', name: 'A', songs: [song(1)], createdAt: 1, updatedAt: 1 } as Playlist], folders: [] };
    const revision = await writePlaylistSnapshot(empty, empty, null);
    await dropConnection();
    await writePlaylistSnapshot(saved, empty, revision);
    expect((await readPlaylistSnapshot())?.snapshot).toEqual(saved);
    expect(opened).toHaveLength(2);
  });

  it('stores the next song cards', async () => {
    const { loadCachedSongCards, saveCachedSongCards } = await import('./songCardCache');
    await saveCachedSongCards([song(1)]);
    await dropConnection();
    await saveCachedSongCards([song(2)]);
    expect([...(await loadCachedSongCards([1, 2])).keys()]).toEqual([1, 2]);
    expect(opened).toHaveLength(2);
  });
});
