interface IdBatcherOptions<T> {
  delayMs: number;
  batchSize: number;
  /** One request. IDs missing from the answer resolve to undefined. */
  load: (ids: number[]) => Promise<Map<number, T>>;
  /** IDs that get a request of their own, sent before the shared ones. */
  isAlone?: (id: number) => boolean;
  /** Each request settles its own IDs. Otherwise all wait for every request, and one failure rejects all. */
  settleEachRequest?: boolean;
}

interface Waiter<T> {
  resolve: (value: T | undefined) => void;
  reject: (reason?: unknown) => void;
}

/** Collects the IDs asked for within `delayMs` into requests of up to `batchSize` IDs, in ascending order. */
export function createIdBatcher<T>({
  delayMs,
  batchSize,
  load,
  isAlone,
  settleEachRequest = false,
}: IdBatcherOptions<T>): (id: number) => Promise<T | undefined> {
  let pending = new Map<number, Waiter<T>[]>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const settle = async (requests: ReadonlyMap<number, Waiter<T>[]>, chunks: number[][]): Promise<void> => {
    const waiters = chunks.flat().flatMap(id => (requests.get(id) ?? []).map(waiter => ({ id, waiter })));
    try {
      const answers = await Promise.all(chunks.map(chunk => load(chunk)));
      const values = new Map(answers.flatMap(answer => [...answer]));
      waiters.forEach(({ id, waiter }) => waiter.resolve(values.get(id)));
    } catch (error) {
      waiters.forEach(({ waiter }) => waiter.reject(error));
    }
  };

  const flush = (): void => {
    const requests = pending;
    pending = new Map();
    timer = null;
    const chunks: number[][] = [];
    const shared: number[] = [];
    for (const id of [...requests.keys()].sort((a, b) => a - b)) {
      if (isAlone?.(id)) chunks.push([id]);
      else shared.push(id);
    }
    for (let index = 0; index < shared.length; index += batchSize) {
      chunks.push(shared.slice(index, index + batchSize));
    }
    if (settleEachRequest) chunks.forEach(chunk => void settle(requests, [chunk]));
    else void settle(requests, chunks);
  };

  return id => new Promise((resolve, reject) => {
    const waiters = pending.get(id) ?? [];
    waiters.push({ resolve, reject });
    pending.set(id, waiters);
    timer ??= setTimeout(flush, delayMs);
  });
}
