export type RequestPriority = 'foreground' | 'normal' | 'background';

interface QueuedRequest<T> {
  priority: RequestPriority;
  sequence: number;
  signal?: AbortSignal;
  task: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
  abortHandler?: () => void;
}

/** Keeps background prefetches from occupying every API connection. */
export class RequestScheduler {
  private readonly queue: QueuedRequest<unknown>[] = [];
  private active = 0;
  private activeBackground = 0;
  private sequence = 0;
  private readonly maxConcurrent: number;
  private readonly maxBackground: number;

  constructor(maxConcurrent = 2, maxBackground = 1) {
    this.maxConcurrent = maxConcurrent;
    this.maxBackground = maxBackground;
  }

  run<T>(
    task: () => Promise<T>,
    priority: RequestPriority = 'normal',
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(new DOMException('Request was aborted', 'AbortError'));

    return new Promise<T>((resolve, reject) => {
      const request: QueuedRequest<T> = {
        priority,
        sequence: this.sequence++,
        signal,
        task,
        resolve,
        reject,
      };
      if (signal) {
        request.abortHandler = () => {
          const index = this.queue.indexOf(request as QueuedRequest<unknown>);
          if (index < 0) return;
          this.queue.splice(index, 1);
          reject(new DOMException('Request was aborted', 'AbortError'));
          this.pump();
        };
        signal.addEventListener('abort', request.abortHandler, { once: true });
      }
      this.queue.push(request as QueuedRequest<unknown>);
      this.pump();
    });
  }

  private pump(): void {
    while (this.active < this.maxConcurrent) {
      this.queue.sort((left, right) => this.rank(left.priority) - this.rank(right.priority)
        || left.sequence - right.sequence);
      const index = this.queue.findIndex(request => (
        !request.signal?.aborted
        && (request.priority !== 'background' || this.activeBackground < this.maxBackground)
      ));
      if (index < 0) return;

      const request = this.queue.splice(index, 1)[0];
      if (request.abortHandler) request.signal?.removeEventListener('abort', request.abortHandler);
      this.active++;
      if (request.priority === 'background') this.activeBackground++;
      void Promise.resolve().then(request.task).then(request.resolve, request.reject).finally(() => {
        this.active--;
        if (request.priority === 'background') this.activeBackground--;
        this.pump();
      });
    }
  }

  private rank(priority: RequestPriority): number {
    return priority === 'foreground' ? 0 : priority === 'normal' ? 1 : 2;
  }
}

// The SBC runs six requests per API slot; four leaves room for the other open tabs.
export const apiRequestScheduler = new RequestScheduler(4, 1);
/** VocaDB is another server: its requests must not hold a slot the SBC's requests wait for. */
export const vocadbRequestScheduler = new RequestScheduler(4, 1);

declare global {
  interface Window {
    /** The requests startup.js sent before React loaded, by URL. */
    __DIVA_STARTUP_RESPONSES__?: Record<string, { response: Promise<Response>; startedAt: number }>;
  }
}

/** Sent when the SBC's API could not answer, so the connection band checks the server right away. */
export const API_FAILURE_EVENT = 'diva:api-failure';

async function fetchAndReport(input: RequestInfo | URL, init: RequestInit | undefined, scheduler: RequestScheduler): Promise<Response> {
  const report = () => {
    if (scheduler === apiRequestScheduler && typeof window !== 'undefined') window.dispatchEvent(new Event(API_FAILURE_EVENT));
  };
  try {
    const response = await fetch(input, init);
    // A dead tunnel answers 530, which the Pages proxy passes on.
    if (response.status >= 502) report();
    return response;
  } catch (error) {
    if (!init?.signal?.aborted) report();
    throw error;
  }
}

/** The longest wait for a full quota: after it the caller shows its own retry. */
const MAX_QUOTA_WAIT_MS = 5_000;

/**
 * Our API answered 429 also after the wait. The server is up and VocaDB is not asked instead, so
 * this error goes past the fallbacks to the caller.
 */
export class ApiQuotaError extends Error {
  constructor() {
    super('API request quota is used up');
    this.name = 'ApiQuotaError';
  }
}

export function throwIfOverQuota(response: Response): void {
  if (response.status === 429) throw new ApiQuotaError();
}

/** As long as the search cache: an unused answer must not appear much later in the session. */
const STARTUP_RESPONSE_TTL_MS = 60_000;

export function hasStartupResponse(url: string): boolean {
  const entry = typeof window === 'undefined' ? undefined : window.__DIVA_STARTUP_RESPONSES__?.[url];
  return entry !== undefined && Date.now() - entry.startedAt < STARTUP_RESPONSE_TTL_MS;
}

/** The answer startup.js already asked for, once; null when no answer came or none was asked for. */
async function takeStartupResponse(url: string): Promise<Response | null> {
  const entry = hasStartupResponse(url) ? window.__DIVA_STARTUP_RESPONSES__?.[url] : undefined;
  delete window.__DIVA_STARTUP_RESPONSES__?.[url];
  return await entry?.response.catch(() => null) ?? null;
}

/** The wait a quota answer asks for, or null when it gives none that is worth waiting for. */
function quotaWaitMs(response: Response): number | null {
  const rawDelay = response.headers.get('Retry-After');
  const seconds = rawDelay?.trim() ? Number(rawDelay) : NaN;
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(rawDelay ?? '') - Date.now();
  return Number.isFinite(delay) && delay >= 0 && delay <= 60_000 ? Math.min(delay, MAX_QUOTA_WAIT_MS) : null;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException('Request was aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function scheduleFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  priority: RequestPriority = 'normal',
  scheduler: RequestScheduler = apiRequestScheduler,
): Promise<Response> {
  const signal = init?.signal ?? undefined;
  const response = await scheduler.run(async () => {
    // startup.js sends plain GETs only, and they cannot follow a caller's AbortSignal.
    const started = typeof window !== 'undefined' && typeof input === 'string' && !init
      ? await takeStartupResponse(input)
      : null;
    // An error answer counts as the first attempt too, so a slow or busy server is not asked twice.
    return started ?? fetchAndReport(input, init, scheduler);
  }, priority, signal);
  // A full quota is asked once more after a short wait, which holds no request slot.
  const wait = response.status === 429 ? quotaWaitMs(response) : null;
  if (wait === null) return response;
  await abortableDelay(wait, signal);
  return scheduler.run(() => fetchAndReport(input, init, scheduler), priority, signal);
}
