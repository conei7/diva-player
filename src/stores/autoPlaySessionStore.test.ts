import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_REJECTED_SONGS, useAutoPlaySessionStore } from './autoPlaySessionStore';

const session = () => useAutoPlaySessionStore.getState().session;

describe('autoPlaySessionStore rejected songs', () => {
  beforeEach(() => {
    useAutoPlaySessionStore.getState().clearSession();
  });

  it('remembers skipped songs for the mix and forgets them when a new mix starts', () => {
    const store = useAutoPlaySessionStore.getState();
    store.recordSongRejected(1, [10]);
    expect(session()).toBeNull();

    store.startSession(100);
    store.recordSongRejected(1, [10, 10]);
    store.recordSongRejected(2, [20]);
    store.recordSongRejected(1, [10]);
    expect(session()?.rejectedSongs).toEqual([
      { songId: 2, producerIds: [20] },
      { songId: 1, producerIds: [10] },
    ]);

    store.startSession(200);
    expect(session()?.rejectedSongs).toBeUndefined();
  });

  it('keeps only the latest skips', () => {
    const store = useAutoPlaySessionStore.getState();
    store.startSession(100);
    for (let id = 1; id <= MAX_REJECTED_SONGS + 5; id++) store.recordSongRejected(id, []);
    const rejected = session()?.rejectedSongs ?? [];
    expect(rejected).toHaveLength(MAX_REJECTED_SONGS);
    expect(rejected[0].songId).toBe(6);
    expect(rejected.at(-1)?.songId).toBe(MAX_REJECTED_SONGS + 5);
  });
});
