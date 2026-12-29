import { afterEach, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

vi.mock('../services/songCardCache', () => ({
  loadCachedSongCards: async (ids: number[]) => new Map(ids.map(id => [id, { song: { id, name: `曲${id}` }, savedAt: Date.now() }])),
  saveCachedSongCards: async () => {},
}));
vi.mock('idb-keyval', () => ({ get: vi.fn(), del: vi.fn() }));

afterEach(() => { vi.unstubAllGlobals(); });

it('lists and pages plays by time after an older backup was added', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const { HISTORY_STORES, openHistoryDb } = await import('../services/historyDatabase');
  const { importHistoryBackup } = await import('../services/historyBackup');
  const { searchHistoryEntries, useHistoryStore } = await import('./historyStore');
  await useHistoryStore.getState().initializeHistory();

  const recent = Date.UTC(2026, 8, 1);
  const older = Date.UTC(2026, 4, 1);
  // Plays 299-302 from the top share one time, so the first page ends in the middle of a tie.
  const recentTimes = Array.from({ length: 310 }, (_, index) => recent + (index >= 8 && index < 12 ? 8 : index));
  const tx = (await openHistoryDb()).transaction(HISTORY_STORES.plays, 'readwrite');
  recentTimes.forEach((t, index) => tx.objectStore(HISTORY_STORES.plays).add({ s: 1000 + index, t, f: 1 }));
  await new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });
  await importHistoryBackup({
    kind: 'diva-player-history', version: 1,
    events: Array.from({ length: 350 }, (_, index) => ({ s: 1 + index, t: older + index, f: 1 })),
  });

  await useHistoryStore.getState().reloadHistory();
  expect(useHistoryStore.getState().entries[0]).toMatchObject({ song: { id: 1309 }, playedAt: recent + 309 });
  while (useHistoryStore.getState().hasMoreEntries) await useHistoryStore.getState().loadMoreHistory();

  const ids = useHistoryStore.getState().entries.map(entry => entry.song.id);
  const expected = [
    ...Array.from({ length: 310 }, (_, index) => 1309 - index),
    ...Array.from({ length: 350 }, (_, index) => 350 - index),
  ];
  expect(ids).toEqual(expected);
  expect((await searchHistoryEntries('曲')).map(entry => entry.song.id)).toEqual(expected);
});
