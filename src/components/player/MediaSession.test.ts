/**
 * The media keys of MediaSession: registered once, not on every progress tick, and seeking from the
 * position at the press. No DOM here, so effects run right after the component is called, when their
 * deps changed (as in App.playerTracker.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MediaSession from './MediaSession';
import { usePlayerStore } from '../../stores/playerStore';
import { useProgressStore } from '../../stores/progressStore';

const runner = vi.hoisted(() => {
  let slots: Array<unknown[] | undefined> = [];
  let index = 0;
  let effects: Array<() => void> = [];
  return {
    reset: () => { slots = []; },
    useEffect: (effect: () => void, deps?: unknown[]) => {
      const i = index++;
      const previous = slots[i];
      if (previous && deps?.every((dep, k) => Object.is(dep, previous[k]))) return;
      slots[i] = deps;
      effects.push(effect);
    },
    render: (component: () => unknown) => {
      index = 0;
      effects = [];
      component();
      effects.forEach(effect => effect());
    },
    readingHook: <H extends { getState: () => unknown }>(hook: H): H => Object.assign(
      (selector: (state: unknown) => unknown) => selector(hook.getState()),
      hook,
    ),
  };
});

vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useEffect: runner.useEffect,
}));
vi.mock('../../stores/playerStore', async importOriginal => {
  const actual = await importOriginal<typeof import('../../stores/playerStore')>();
  return { ...actual, usePlayerStore: runner.readingHook(actual.usePlayerStore) };
});
vi.mock('../../stores/progressStore', async importOriginal => {
  const actual = await importOriginal<typeof import('../../stores/progressStore')>();
  return { ...actual, useProgressStore: runner.readingHook(actual.useProgressStore) };
});

const handlers = new Map<string, (() => void) | null>();
const setActionHandler = vi.fn((action: string, handler: (() => void) | null) => { handlers.set(action, handler); });
const seekTo = vi.fn();
const initialPlayerState = usePlayerStore.getState();

beforeEach(() => {
  vi.stubGlobal('navigator', { mediaSession: { metadata: null, playbackState: 'none', setActionHandler } });
  usePlayerStore.setState({ seekTo });
  runner.reset();
  runner.render(MediaSession);
});

afterEach(() => {
  usePlayerStore.setState(initialPlayerState, true);
  useProgressStore.getState().setProgress(0);
  useProgressStore.getState().setDuration(0);
  handlers.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('MediaSession', () => {
  it('seeks 10 seconds from the position at the press, within the song', () => {
    useProgressStore.getState().setDuration(200);
    useProgressStore.getState().setProgress(50);
    handlers.get('seekbackward')!();
    handlers.get('seekforward')!();
    useProgressStore.getState().setProgress(4);
    handlers.get('seekbackward')!();
    useProgressStore.getState().setProgress(195);
    handlers.get('seekforward')!();
    expect(seekTo.mock.calls.map(([seconds]) => seconds)).toEqual([40, 60, 0, 200]);
  });

  it('does not register the keys again while the song plays', () => {
    expect(setActionHandler).toHaveBeenCalledTimes(6);
    useProgressStore.getState().setProgress(1);
    runner.render(MediaSession);
    expect(setActionHandler).toHaveBeenCalledTimes(6);
  });
});
