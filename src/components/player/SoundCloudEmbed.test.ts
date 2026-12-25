/**
 * SoundCloudEmbed when SoundCloud's api.js cannot be loaded: the next attempt really loads it again.
 *
 * No DOM here, so the component runs in the same hook runner as PlayerEmbed.test.ts.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Song } from '../../types/vocadb';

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
    useState: <T,>(initial: T) => (slots[index++] ??= [initial, () => undefined]) as [T, () => void],
    useMemo: <T,>(create: () => T) => ((slots[index++] ??= { value: create() }) as { value: T }).value,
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

vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useRef: runner.useRef,
  useState: runner.useState,
  useMemo: runner.useMemo,
  useCallback: runner.useCallback,
  useEffect: runner.useEffect,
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
const translate = vi.hoisted(() => (source: string) => source);
vi.mock('../../i18n', () => ({ useTranslateSourceText: () => translate }));
vi.mock('../../hooks/usePlaybackWakeRecovery', () => ({ usePlaybackWakeRecovery: () => undefined }));

const song = {
  id: 1, name: 'Fixture 1', lengthSeconds: 200,
  pvs: [{
    author: '', disabled: false, id: 10, length: 200, name: 'fixture', pvId: '1 fixture/one',
    service: 'SoundCloud', pvType: 'Original', url: 'https://soundcloud.com/fixture/one',
  }],
} as unknown as Song;

class FakeScript extends EventTarget {
  onload?: () => void;
  onerror?: () => void;
  dataset = {};
  fire(type: 'load' | 'error') {
    this.dispatchEvent(new Event(type));
    this[`on${type}`]?.();
  }
  remove() { scripts.splice(scripts.indexOf(this), 1); }
}
/** The script tags in the page. */
let scripts: FakeScript[] = [];

const localStorageValues = new Map<string, string>();
let usePlayerStore: typeof import('../../stores/playerStore').usePlayerStore;
let SoundCloudEmbed: (props: object) => { props: { ref: { current: unknown } } };
const player = () => usePlayerStore.getState();

beforeAll(async () => {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => localStorageValues.get(key) ?? null,
    setItem: (key: string, value: string) => { localStorageValues.set(key, value); },
    removeItem: (key: string) => { localStorageValues.delete(key); },
  });
});

beforeEach(async () => {
  vi.useFakeTimers();
  localStorageValues.clear();
  scripts = [];
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout, localStorage }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    createElement: () => new FakeScript(),
    querySelector: () => scripts[0] ?? null,
    head: { appendChild: (script: FakeScript) => { scripts.push(script); } },
  }));
  // The module keeps a loaded API, so each test starts with a new one.
  vi.resetModules();
  ({ usePlayerStore } = await import('../../stores/playerStore'));
  SoundCloudEmbed = (await import('./SoundCloudEmbed')).default as unknown as typeof SoundCloudEmbed;
});

afterEach(() => {
  runner.unmount();
  player().closePlayer();
  vi.useRealTimers();
});

/** PlayerEmbed keys the embed by playbackSequence, so each playback mounts it anew. */
async function mount() {
  runner.unmount();
  const { currentPV, isPlaying } = player();
  runner.render(
    () => SoundCloudEmbed({ pv: currentPV, isPlaying }),
    output => { output.props.ref.current = { isConnected: true }; },
  );
  await settle();
}
async function settle() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

describe('SoundCloudEmbed when api.js cannot be loaded', () => {
  const failures: Array<[string, () => void]> = [
    ['reports an error', () => scripts[0].fire('error')],
    ['loads without its API', () => scripts[0].fire('load')],
    ['never answers', () => vi.advanceTimersByTime(15_000)],
  ];

  it.each(failures)('loads it again on 再生 after a request that %s', async (_, failRequest) => {
    player().setQueue([song], 0, false);
    await mount();
    expect(scripts).toHaveLength(1);
    const [dead] = scripts;
    failRequest();
    await settle();
    expect(scripts).toEqual([]);
    expect(player()).toMatchObject({ currentSong: { id: 1 }, isPlaying: false });
    expect(player().error).not.toBeNull();

    player().resume();
    await mount();
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).not.toBe(dead);

    const listeners = new Map<string, () => void>();
    const widget = {
      bind: (event: string, listener: () => void) => listeners.set(event, listener), unbind: () => undefined,
      isPaused: (callback: (paused: boolean) => void) => callback(true),
      getDuration: () => undefined, setVolume: () => undefined, pause: () => undefined, play: vi.fn(),
    };
    const Widget = Object.assign(() => widget, { Events: { READY: 'ready', PLAY: 'play' } });
    Object.assign(window, { SC: { Widget } });
    scripts[0].fire('load');
    await settle();
    listeners.get('ready')!();
    vi.advanceTimersByTime(20_000);
    expect(widget.play).toHaveBeenCalled();
    expect(scripts).toHaveLength(1);
    expect(player().isPlaying).toBe(true);
  });
});
