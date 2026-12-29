/**
 * PlayerEmbed when YouTube's iframe_api or its player page cannot be loaded: it waits while paused, tries again when a
 * YouTube video is wanted, and never runs through the queue.
 *
 * No DOM here, so the component runs in a minimal one-component hook runner (as in
 * App.playerTracker.test.ts): hooks by call order, effects with their cleanups after each render.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PVService, Song } from '../../types/vocadb';

const runner = vi.hoisted(() => {
  type EffectSlot = { deps?: unknown[]; cleanup?: void | (() => void) };
  let slots: unknown[] = [];
  let index = 0;
  let effects: Array<() => void> = [];
  const same = (a?: unknown[], b?: unknown[]) => !!a && !!b && a.every((dep, k) => Object.is(dep, b[k]));
  const useEffect = (effect: () => void | (() => void), deps?: unknown[]) => {
    const i = index++;
    const slot = (slots[i] ??= {}) as EffectSlot;
    if (same(slot.deps, deps)) return;
    slot.deps = deps;
    effects.push(() => { slot.cleanup?.(); slot.cleanup = effect(); });
  };
  return {
    useEffect,
    useRef: <T,>(initial: T) => (slots[index++] ??= { current: initial }) as { current: T },
    useCallback: <T,>(callback: T, deps: unknown[]) => {
      const i = index++;
      const slot = slots[i] as { callback: T; deps: unknown[] } | undefined;
      if (slot && same(slot.deps, deps)) return slot.callback;
      slots[i] = { callback, deps };
      return callback;
    },
    render: <T,>(component: () => T, commit: (output: T) => void) => {
      index = 0;
      effects = [];
      commit(component());
      effects.forEach(effect => effect());
    },
    unmount: () => {
      slots.forEach(slot => (slot as EffectSlot).cleanup?.());
      slots = [];
    },
    /** A zustand hook usable outside React: same store, selector over the current state. */
    readingHook: <H extends { getState: () => unknown }>(hook: H): H => Object.assign(
      (selector?: (state: unknown) => unknown) => selector ? selector(hook.getState()) : hook.getState(),
      hook,
    ) as H,
  };
});

const api = vi.hoisted(() => ({ load: vi.fn<() => Promise<void>>() }));

vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useRef: runner.useRef,
  useCallback: runner.useCallback,
  useEffect: runner.useEffect,
  useLayoutEffect: runner.useEffect,
  useInsertionEffect: runner.useEffect,
}));
vi.mock('../../stores/playerStore', async importOriginal => {
  const actual = await importOriginal<typeof import('../../stores/playerStore')>();
  return { ...actual, usePlayerStore: runner.readingHook(actual.usePlayerStore) };
});
vi.mock('../../stores/progressStore', async importOriginal => {
  const actual = await importOriginal<typeof import('../../stores/progressStore')>();
  return { ...actual, useProgressStore: runner.readingHook(actual.useProgressStore) };
});
vi.mock('../../services/youtubeIframeApi', () => ({ loadYouTubeAPI: api.load }));
const translate = vi.hoisted(() => (source: string) => source);
vi.mock('../../i18n', () => ({ useTranslateSourceText: () => translate }));
vi.mock('../../services/playbackOwnership', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/playbackOwnership')>(),
  getPlaybackOwnership: () => ({
    onRemoteClaim: () => () => undefined, claim: () => undefined, release: () => undefined, getState: () => 'local',
  }),
}));

class FakePlayer {
  static created: FakePlayer[] = [];
  loaded: string[] = [];
  cued: string[] = [];
  seeks: number[] = [];
  destroyed = false;
  iframe = new EventTarget();
  private options: YT.PlayerOptions;
  constructor(_id: string, options: YT.PlayerOptions) {
    this.options = options;
    FakePlayer.created.push(this);
  }
  get target() { return this as unknown as YT.Player; }
  ready() { this.options.events!.onReady!({ target: this.target }); }
  playing() { this.options.events!.onStateChange!({ target: this.target, data: 1 }); }
  loadVideoById(id: string) { this.loaded.push(id); }
  cueVideoById(id: string) { this.cued.push(id); }
  seekTo(seconds: number) { this.seeks.push(seconds); }
  getVideoData() { return { video_id: this.loaded.at(-1) ?? this.cued.at(-1) ?? '' }; }
  getPlayerState() { return 1; }
  getCurrentTime() { return 0; }
  getDuration() { return 200; }
  volume = 50;
  /** What getVolume still answers for a moment after setVolume. */
  staleVolume: number | null = null;
  volumesFromApp: number[] = [];
  getVolume() { return this.staleVolume ?? this.volume; }
  setVolume(volume: number) { this.volumesFromApp.push(volume); this.volume = volume; }
  playVideo() {}
  pauseVideo() {}
  stopVideo() {}
  getIframe() { return this.iframe; }
  destroy() { this.destroyed = true; }
}

const localStorageValues = new Map<string, string>();
let usePlayerStore: typeof import('../../stores/playerStore').usePlayerStore;
let useProgressStore: typeof import('../../stores/progressStore').useProgressStore;
let PlayerEmbed: () => { props: { children: Array<{ props: { ref: { current: unknown } } }> } };

beforeAll(async () => {
  vi.stubGlobal('localStorage', {
    get length() { return localStorageValues.size; },
    getItem: (key: string) => localStorageValues.get(key) ?? null,
    setItem: (key: string, value: string) => { localStorageValues.set(key, value); },
    removeItem: (key: string) => { localStorageValues.delete(key); },
    key: (index: number) => [...localStorageValues.keys()][index] ?? null,
  });
  ({ usePlayerStore } = await import('../../stores/playerStore'));
  ({ useProgressStore } = await import('../../stores/progressStore'));
  PlayerEmbed = (await import('./PlayerEmbed')).default as unknown as typeof PlayerEmbed;
});

const YT_API = { Player: FakePlayer, PlayerState: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 } };

beforeEach(() => {
  vi.useFakeTimers();
  localStorageValues.clear();
  FakePlayer.created = [];
  api.load.mockReset().mockRejectedValue(new Error('offline'));
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    location: { origin: 'http://localhost' }, setInterval, clearInterval, setTimeout, clearTimeout,
  }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    visibilityState: 'visible', createElement: () => ({}),
  }));
  usePlayerStore.setState({ loopMode: 'none', error: null });
});

afterEach(() => {
  runner.unmount();
  usePlayerStore.getState().closePlayer();
  vi.useRealTimers();
});

const container = { innerHTML: '', appendChild: () => undefined };
/** Renders with the current store state, then lets the API request settle. */
async function render() {
  runner.render(PlayerEmbed, output => { output.props.children[0].props.ref.current = container; });
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}
function apiIsBack() {
  api.load.mockImplementation(async () => { (window as { YT?: unknown }).YT = YT_API; });
}

function makeSong(id: number, services: PVService[] = ['Youtube']): Song {
  return {
    id,
    name: `Fixture ${id}`,
    lengthSeconds: 200,
    pvs: services.map((service, i) => ({
      author: '', disabled: false, id: id * 10 + i, length: 200, name: 'fixture',
      pvId: `${service}-${id}`, service, pvType: 'Original', url: '',
    })),
  } as unknown as Song;
}

const player = () => usePlayerStore.getState();

describe('PlayerEmbed when the YouTube API cannot be loaded', () => {
  it('leaves a paused queue alone, and 再生 loads the player again', async () => {
    player().setQueue([makeSong(1), makeSong(2)], 0, false);
    await render();
    expect(api.load).toHaveBeenCalledTimes(1);
    expect(player()).toMatchObject({ currentSong: { id: 1 }, isPlaying: false, error: null });

    apiIsBack();
    player().resume();
    await render();
    expect(FakePlayer.created).toHaveLength(1);
    FakePlayer.created[0].ready();
    expect(FakePlayer.created[0].loaded).toEqual(['Youtube-1']);
    expect(player()).toMatchObject({ currentSong: { id: 1 }, isPlaying: true });
  });

  it('loads the player when the network returns, without starting playback', async () => {
    player().setQueue([makeSong(1)], 0, false);
    await render();
    apiIsBack();
    window.dispatchEvent(new Event('online'));
    await render();
    FakePlayer.created[0].ready();
    expect(FakePlayer.created[0].cued).toEqual(['Youtube-1']);
    expect(player().isPlaying).toBe(false);
  });

  it('clears the stub of a half-loaded API, which would stop the next request', async () => {
    api.load.mockImplementation(async () => {
      (window as { YT?: unknown }).YT = { loading: 1 };
      throw new Error('timeout');
    });
    await render();
    expect(window.YT).toBeUndefined();
  });

  it('plays the Niconico video of the song instead', async () => {
    player().setQueue([makeSong(1, ['Youtube', 'NicoNicoDouga']), makeSong(2)], 0);
    await render();
    expect(player()).toMatchObject({ currentSong: { id: 1 }, currentPV: { service: 'NicoNicoDouga' }, isPlaying: true });
  });

  it('stops with an error at a YouTube-only song instead of skipping through the queue', async () => {
    player().setQueue([makeSong(1), makeSong(2), makeSong(3)], 0);
    const { playbackSequence } = player();
    await render();
    await render();
    expect(player()).toMatchObject({ currentSong: { id: 1 }, isPlaying: false, playbackSequence });
    expect(player().error).not.toBeNull();

    // 曲を選び直すと読み込み直す。
    apiIsBack();
    player().jumpToIndex(1);
    await render();
    FakePlayer.created[0].ready();
    expect(FakePlayer.created[0].loaded).toEqual(['Youtube-2']);
  });
});

describe('PlayerEmbed when the YouTube player never becomes ready', () => {
  /** The iframe finished loading; offline that is the browser's error page. */
  const pageLoaded = (youtube: FakePlayer) => youtube.iframe.dispatchEvent(new Event('load'));

  it('destroys the player, stops with an error, and 再生 makes a new one', async () => {
    apiIsBack();
    player().setQueue([makeSong(1), makeSong(2)], 0);
    await render();
    const [dead] = FakePlayer.created;
    pageLoaded(dead);
    vi.advanceTimersByTime(20_000);
    await render();
    expect(dead.destroyed).toBe(true);
    expect(player()).toMatchObject({ currentSong: { id: 1 }, isPlaying: false });
    expect(player().error).not.toBeNull();
    expect(FakePlayer.created).toHaveLength(1);

    player().resume();
    await render();
    expect(FakePlayer.created).toHaveLength(2);
    dead.ready(); // too late: ignored
    expect(dead.loaded).toEqual([]);
    FakePlayer.created[1].ready();
    expect(FakePlayer.created[1].loaded).toEqual(['Youtube-1']);
  });

  it('plays the Niconico video of the song instead', async () => {
    apiIsBack();
    player().setQueue([makeSong(1, ['Youtube', 'NicoNicoDouga'])], 0);
    await render();
    pageLoaded(FakePlayer.created[0]);
    vi.advanceTimersByTime(20_000);
    expect(player()).toMatchObject({ currentPV: { service: 'NicoNicoDouga' }, isPlaying: true });
  });

  it('gives up on a page that never finishes loading', async () => {
    apiIsBack();
    player().setQueue([makeSong(1)], 0);
    await render();
    vi.advanceTimersByTime(90_000);
    expect(FakePlayer.created[0].destroyed).toBe(true);
    expect(player().isPlaying).toBe(false);
  });

  it('waits for a slow connection, and stops waiting once the player is ready', async () => {
    apiIsBack();
    player().setQueue([makeSong(1)], 0);
    await render();
    const [slow] = FakePlayer.created;
    vi.advanceTimersByTime(80_000);
    pageLoaded(slow);
    vi.advanceTimersByTime(15_000);
    expect(player()).toMatchObject({ isPlaying: true, error: null });
    slow.ready();
    slow.playing();
    vi.advanceTimersByTime(200_000);
    expect(slow.destroyed).toBe(false);
    expect(slow.loaded).toEqual(['Youtube-1']);
    expect(player()).toMatchObject({ isPlaying: true, error: null });
  });

  it('replaces the dead player of a paused queue quietly on 再生', async () => {
    apiIsBack();
    player().setQueue([makeSong(1), makeSong(2)], 0, false);
    await render();
    pageLoaded(FakePlayer.created[0]);
    vi.advanceTimersByTime(20_000);
    await render();
    expect(FakePlayer.created[0].destroyed).toBe(true);
    expect(player()).toMatchObject({ currentSong: { id: 1 }, isPlaying: false, error: null });

    player().resume();
    await render();
    FakePlayer.created[1].ready();
    expect(FakePlayer.created[1].loaded).toEqual(['Youtube-1']);
  });
});

describe('PlayerEmbed and 前の曲', () => {
  it('seeks the playing YouTube video back to its start', async () => {
    apiIsBack();
    player().setQueue([makeSong(1), makeSong(2)], 1);
    await render();
    const [youtube] = FakePlayer.created;
    youtube.ready();
    youtube.playing();
    await render();
    useProgressStore.getState().setProgress(60);
    player().previous();
    await render();
    expect(youtube.seeks).toEqual([0]);
    expect(player()).toMatchObject({ currentSong: { id: 2 }, seekTarget: null });
  });
});

describe('PlayerEmbed and the volume', () => {
  afterEach(() => player().setVolume(50));

  /** One reading of the YouTube player's volume. */
  const poll = async () => {
    vi.advanceTimersByTime(250);
    await render();
  };

  it('keeps a volume set during a Niconico song when the YouTube player still answers the old one', async () => {
    apiIsBack();
    player().setQueue([makeSong(1), makeSong(2, ['NicoNicoDouga']), makeSong(3)], 0);
    await render();
    const [youtube] = FakePlayer.created;
    youtube.ready();
    youtube.playing();
    player().next();
    await render();
    vi.advanceTimersByTime(60_000);
    player().setVolume(35);
    await render();

    player().next();
    await render();
    youtube.staleVolume = 50;
    await poll();
    expect(player().volume).toBe(35);
    youtube.staleVolume = null;
    await poll();
    expect(player().volume).toBe(35);
    expect(youtube.volume).toBe(35);
    expect(localStorageValues.get('diva_volume')).toBe('35');
  });

  it("follows YouTube's own volume slider while it is dragged", async () => {
    apiIsBack();
    player().setQueue([makeSong(1)], 0);
    await render();
    const [youtube] = FakePlayer.created;
    youtube.ready();
    youtube.playing();
    vi.advanceTimersByTime(1_500);
    await render();
    youtube.volumesFromApp = [];
    for (const volume of [40, 30, 20]) {
      youtube.volume = volume;
      await poll();
      expect(player().volume).toBe(volume);
    }
    // Sending these back would hold off the next readings.
    expect(youtube.volumesFromApp).toEqual([]);

    player().setVolume(60);
    await render();
    expect(youtube.volume).toBe(60);
  });
});
