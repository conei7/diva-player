import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIdBatcher } from './requestBatcher';

const answer = async (ids: number[]) => new Map(ids.map(id => [id, `song-${id}`]));
const failFor = (failing: number) => async (ids: number[]) => {
  if (ids.includes(failing)) throw new Error(`failed: ${ids.join(',')}`);
  return answer(ids);
};
const settled = async (requests: Promise<unknown>[]) => {
  const results = Promise.allSettled(requests);
  await vi.runAllTimersAsync();
  return (await results).map(result => (result.status === 'fulfilled' ? result.value : 'rejected'));
};

describe('createIdBatcher', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('splits the IDs of one window into ascending requests and asks for each ID once', async () => {
    const load = vi.fn(answer);
    const request = createIdBatcher({ delayMs: 20, batchSize: 2, load });

    expect(await settled([5, 1, 10, 1, 3].map(request))).toEqual(['song-5', 'song-1', 'song-10', 'song-1', 'song-3']);
    expect(load.mock.calls).toEqual([[[1, 3]], [[5, 10]]]);

    expect(await settled([request(1)])).toEqual(['song-1']);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('resolves an ID missing from the answer to undefined', async () => {
    const request = createIdBatcher<string>({ delayMs: 20, batchSize: 2, load: async () => new Map() });
    expect(await settled([request(1)])).toEqual([undefined]);
  });

  it('rejects every waiter when one request fails', async () => {
    const request = createIdBatcher({ delayMs: 20, batchSize: 1, load: failFor(2) });
    expect(await settled([1, 2, 3].map(request))).toEqual(['rejected', 'rejected', 'rejected']);
  });

  it('settles each request on its own when asked to', async () => {
    const request = createIdBatcher({ delayMs: 20, batchSize: 1, load: failFor(2), settleEachRequest: true });
    expect(await settled([1, 2, 3].map(request))).toEqual(['song-1', 'rejected', 'song-3']);
  });

  it('sends IDs that stay alone before the shared requests', async () => {
    const load = vi.fn(answer);
    const request = createIdBatcher({ delayMs: 20, batchSize: 5, load, isAlone: id => id === 2 });
    await settled([3, 2, 1].map(request));
    expect(load.mock.calls).toEqual([[[2]], [[1, 3]]]);
  });
});
