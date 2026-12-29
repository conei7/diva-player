import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_FAILURE_EVENT, RequestScheduler, hasStartupResponse, scheduleFetch, vocadbRequestScheduler } from './requestScheduler';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('API failure notice', () => {
  it('reports an unreachable API, but not an ordinary error, another server or a cancelled request', async () => {
    const dispatchEvent = vi.fn();
    const abort = new AbortController();
    const answers: Record<string, () => Promise<Response>> = {
      '/down': async () => new Response('', { status: 503 }),
      '/no-tunnel': async () => new Response('', { status: 530 }),
      '/gone': async () => { throw new TypeError('Failed to fetch'); },
      '/missing': async () => new Response('', { status: 404 }),
      '/cancelled': async () => { abort.abort(); throw new DOMException('Aborted', 'AbortError'); },
    };
    vi.stubGlobal('window', { dispatchEvent });
    vi.stubGlobal('fetch', vi.fn((input: string) => answers[input]()));
    try {
      expect((await scheduleFetch('/down')).status).toBe(503);
      expect((await scheduleFetch('/no-tunnel')).status).toBe(530);
      await expect(scheduleFetch('/gone')).rejects.toThrow('Failed to fetch');
      expect(dispatchEvent.mock.calls.map(([event]) => (event as Event).type)).toEqual(Array(3).fill(API_FAILURE_EVENT));
      await scheduleFetch('/missing');
      await expect(scheduleFetch('/cancelled', { signal: abort.signal })).rejects.toThrow('Aborted');
      await scheduleFetch('/down', undefined, 'normal', vocadbRequestScheduler);
      expect(dispatchEvent).toHaveBeenCalledTimes(3);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('responses startup.js asked for', () => {
  const url = '/backend-api/api/songs/details?ids=1';
  const later = { method: 'later' };
  const start = (response: Promise<Response>, startedAt = Date.now()) => {
    const fetchMock = vi.fn(async () => Response.json(later));
    vi.stubGlobal('window', { __DIVA_STARTUP_RESPONSES__: { [url]: { response, startedAt } } });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  afterEach(() => vi.unstubAllGlobals());

  it('hands the answer to one request only', async () => {
    const fetchMock = start(Promise.resolve(Response.json({ method: 'startup' })));
    const [first, second] = await Promise.all([scheduleFetch(url), scheduleFetch(url)]);
    expect(await first.json()).toEqual({ method: 'startup' });
    expect(await second.json()).toEqual(later);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(hasStartupResponse(url)).toBe(false);
  });

  it.each([
    ['failed', () => Promise.reject(new TypeError('Failed to fetch')), 0],
    ['a minute old', () => Promise.resolve(Response.json({ method: 'startup' })), 60_000],
  ])('sends the request when the answer is %s', async (_, response, age) => {
    const fetchMock = start(response(), Date.now() - age);
    expect(await (await scheduleFetch(url)).json()).toEqual(later);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(window.__DIVA_STARTUP_RESPONSES__).toEqual({});
  });

  it('returns an error answer without asking the server again', async () => {
    const fetchMock = start(Promise.resolve(new Response('{}', { status: 502 })));
    expect((await scheduleFetch(url)).status).toBe(502);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('waits as long as a quota answer says before asking again', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = start(Promise.resolve(new Response('{}', { status: 429, headers: { 'Retry-After': '5' } })));
      const request = scheduleFetch(url);
      await vi.advanceTimersByTimeAsync(4999);
      expect(fetchMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await (await request).json()).toEqual(later);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('keeps the answer from other addresses and from requests with their own options', async () => {
    const fetchMock = start(Promise.resolve(Response.json({ method: 'startup' })));
    await scheduleFetch(`${url},2`);
    await scheduleFetch(url, { method: 'POST' });
    await scheduleFetch(url, { signal: new AbortController().signal });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(hasStartupResponse(url)).toBe(true);
  });
});

describe('RequestScheduler', () => {
  it.each([null, '', 'invalid', '61'])('does not retry an absent or unsupported quota delay: %s', async delay => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', {
      status: 429, headers: delay === null ? {} : { 'Retry-After': delay },
    }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      expect((await scheduleFetch('/backend-api/api/recommend')).status).toBe(429);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });
  it('waits for a quota response and retries only once', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 429, headers: { 'Retry-After': '2' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const request = scheduleFetch('/backend-api/api/recommend');
      await vi.advanceTimersByTimeAsync(1999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect((await request).status).toBe(429);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });

  it('lets other requests through while it waits, and gives up after a few seconds', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (input: string) => (input === '/open'
      ? new Response('{}')
      : new Response('{}', { status: 429, headers: { 'Retry-After': '60' } })));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const statuses: number[] = [];
      // As many as there are request slots.
      const overQuota = Array.from({ length: 4 }, (_, index) => scheduleFetch(`/full/${index}`)
        .then(response => statuses.push(response.status)));
      await vi.advanceTimersByTimeAsync(0);
      expect((await scheduleFetch('/open')).status).toBe(200);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(statuses).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all(overQuota);
      expect(statuses).toEqual([429, 429, 429, 429]);
      expect(fetchMock).toHaveBeenCalledTimes(9);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });

  it('cancels quota waiting without sending a retry', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 429, headers: { 'Retry-After': '60' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const controller = new AbortController();
      const request = scheduleFetch('/backend-api/api/recommend', { signal: controller.signal });
      const assertion = expect(request).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await assertion;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
  it('limits active work and starts foreground work before queued background work', async () => {
    const scheduler = new RequestScheduler(2, 1);
    const first = deferred<string>();
    const started: string[] = [];
    const run = (name: string, priority: 'foreground' | 'background', result = name) =>
      scheduler.run(() => { started.push(name); return name === 'first' ? first.promise : Promise.resolve(result); }, priority);

    const firstRequest = run('first', 'background');
    const queuedBackground = run('background', 'background');
    const foreground = run('foreground', 'foreground');
    await Promise.resolve();

    expect(started).toEqual(['first', 'foreground']);
    first.resolve('first');
    await Promise.all([firstRequest, queuedBackground, foreground]);
    expect(started).toEqual(['first', 'foreground', 'background']);
  });

  it('does not let one server\'s full queue hold back another', async () => {
    const pending = deferred<Response>();
    const fetchMock = vi.fn((input: string) => (input.startsWith('https:') ? pending.promise : Promise.resolve(new Response('{}'))));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const external = Array.from({ length: 5 }, (_, index) =>
        scheduleFetch(`https://vocadb.net/api/${index}`, undefined, 'foreground', vocadbRequestScheduler));
      expect((await scheduleFetch('/backend-api/api/songs/search')).ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(5);
      pending.resolve(new Response('{}'));
      await Promise.all(external);
    } finally { vi.unstubAllGlobals(); }
  });

  it('cancels queued requests without running them', async () => {
    const scheduler = new RequestScheduler(1, 1);
    const blocker = deferred<string>();
    const controller = new AbortController();
    const task = vi.fn(async () => 'late');
    const first = scheduler.run(() => blocker.promise, 'normal');
    const cancelled = scheduler.run(task, 'normal', controller.signal);
    controller.abort();

    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    blocker.resolve('done');
    await first;
    expect(task).not.toHaveBeenCalled();
  });
});
