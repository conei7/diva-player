import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';

const getSongsByIds = vi.hoisted(() => vi.fn());
vi.mock('../api/vocadb', () => ({ getSongsByIds }));

const DAY = Date.UTC(2026, 5, 1);

beforeEach(() => {
  vi.resetModules();
  getSongsByIds.mockReset().mockResolvedValue([]);
  vi.stubGlobal('indexedDB', new IDBFactory());
});
afterEach(() => { vi.unstubAllGlobals(); });

async function setup() {
  const { HISTORY_STORES, openHistoryDb } = await import('./historyDatabase');
  const { getHistoryOverview, getHistoryReport } = await import('./historyStats');
  const write = async (work: (store: (name: keyof typeof HISTORY_STORES) => IDBObjectStore) => void) => {
    const tx = (await openHistoryDb()).transaction(Object.values(HISTORY_STORES), 'readwrite');
    work(name => tx.objectStore(HISTORY_STORES[name]));
    await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); });
  };
  const addWaitingPlays = (count: number) => write(store => {
    for (let index = 0; index < count; index += 1) {
      const request = store('plays').add({ s: 1, t: DAY + index, o: 0, p: 60, d: 120, c: 0, f: 1 });
      request.onsuccess = () => { store('pending').put({ eventId: Number(request.result) }); };
    }
  });
  return { write, addWaitingPlays, getHistoryOverview, getHistoryReport };
}

it('counts each waiting play once when reads overlap', async () => {
  const { addWaitingPlays, getHistoryOverview, getHistoryReport } = await setup();
  await getHistoryOverview();
  for (const [round, delay] of [0, 1, 5, 15].entries()) {
    await addWaitingPlays(40);
    const first = getHistoryOverview();
    await new Promise(resolve => setTimeout(resolve, delay));
    await Promise.all([first, getHistoryOverview(), getHistoryOverview(2026)]);
    const expected = (round + 1) * 40;
    expect(await getHistoryOverview()).toMatchObject({ totalStarts: expected, totalListenedSeconds: expected * 60 });
    expect(await getHistoryOverview(2026)).toMatchObject({ totalStarts: expected });
  }
  expect(await getHistoryReport('month', '2026-06')).toMatchObject({ totalStarts: 160 });
});

it('reports the counts before the song names have arrived', async () => {
  const { addWaitingPlays, getHistoryReport } = await setup();
  await addWaitingPlays(3);
  let answer: (songs: unknown[]) => void = () => undefined;
  getSongsByIds.mockReturnValue(new Promise(resolve => { answer = resolve; }));
  const report = await new Promise<{ counts: unknown; full: Promise<unknown> }>(resolve => {
    const full: Promise<unknown> = getHistoryReport('month', '2026-06', undefined, 'ja', counts => resolve({ counts, full }));
  });
  expect(report.counts).toMatchObject({ totalStarts: 3, buckets: [{ starts: 3 }], topSongsWithMeta: [{ songId: 1, startCount: 3, songName: '' }] });
  answer([{ id: 1, name: '曲名', artistString: 'P' }]);
  expect(await report.full).toMatchObject({ totalStarts: 3, topSongsWithMeta: [{ songId: 1, songName: '曲名' }] });
});

it('rebuilds totals inflated by an earlier version once, keeping plays that were still waiting', async () => {
  const { write, addWaitingPlays, getHistoryOverview } = await setup();
  await addWaitingPlays(3);
  await getHistoryOverview();
  await write(store => {
    const request = store('songStats').get(1);
    request.onsuccess = () => { store('songStats').put({ ...request.result, startCount: 99 }); };
    store('meta').put({ key: 'state', version: 2 });
  });
  await addWaitingPlays(2);

  expect((await Promise.all([getHistoryOverview(), getHistoryOverview()])).map(item => item.totalStarts)).toEqual([5, 5]);
  expect((await getHistoryOverview()).totalStarts).toBe(5);
});
