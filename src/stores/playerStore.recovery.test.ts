/** 前の曲・再生できない曲・シャッフル解除・キューの「元に戻す」で、再生中の曲が正しく扱われるか。 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PVService, Song } from '../types/vocadb';

let usePlayerStore: typeof import('./playerStore').usePlayerStore;
let useProgressStore: typeof import('./progressStore').useProgressStore;
const localStorageValues = new Map<string, string>();

beforeAll(async () => {
  vi.stubGlobal('localStorage', {
    get length() { return localStorageValues.size; },
    getItem: (key: string) => localStorageValues.get(key) ?? null,
    setItem: (key: string, value: string) => { localStorageValues.set(key, value); },
    removeItem: (key: string) => { localStorageValues.delete(key); },
    key: (index: number) => [...localStorageValues.keys()][index] ?? null,
  });
  ({ usePlayerStore } = await import('./playerStore'));
  ({ useProgressStore } = await import('./progressStore'));
});

beforeEach(() => {
  vi.useFakeTimers();
  localStorageValues.clear();
  usePlayerStore.setState({ loopMode: 'none', shuffleEnabled: false, originalQueue: [], error: null });
});

afterEach(() => {
  usePlayerStore.getState().closePlayer();
  vi.useRealTimers();
});

function makeSong(id: number, services: PVService[] = ['Youtube']): Song {
  return {
    id,
    name: `Fixture ${id}`,
    lengthSeconds: 200,
    pvs: services.map((service, i) => ({
      author: '', disabled: false, id: id * 10 + i, length: 200, name: 'fixture',
      pvId: service === 'NicoNicoDouga' ? `sm${id}${i}` : `fixture-${id}-${i}`,
      service, pvType: 'Original', url: `https://soundcloud.com/fixture/${id}-${i}`,
    })),
  } as unknown as Song;
}

const player = () => usePlayerStore.getState();
const queueIds = () => player().queue.map(song => song.id);

describe('前の曲', () => {
  it.each<PVService>(['Youtube', 'NicoNicoDouga', 'SoundCloud'])('%s: 3秒を過ぎたら曲頭へ、すぐもう一度で前の曲へ', service => {
    player().setQueue([makeSong(1, [service]), makeSong(2, [service])], 1);
    const { playbackSequence } = player();
    useProgressStore.getState().setProgress(60);

    player().previous();
    expect(player().currentSong?.id).toBe(2);
    expect(player().playbackSequence).toBe(playbackSequence);
    expect(player().seekTarget).toBe(0);
    expect(useProgressStore.getState().progress).toBe(0);

    // The embed seeks, and still reports the position from before it once more.
    player().clearSeekTarget();
    useProgressStore.getState().setProgress(60.5);
    vi.advanceTimersByTime(500);
    player().previous();
    expect(player().currentSong?.id).toBe(1);
  });

  it('曲頭へ戻してしばらく聴いたら、また曲頭へ戻る', () => {
    player().setQueue([makeSong(1), makeSong(2)], 1);
    useProgressStore.getState().setProgress(60);
    player().previous();
    player().clearSeekTarget();

    vi.advanceTimersByTime(10_000);
    useProgressStore.getState().setProgress(10);
    player().previous();
    expect(player().currentSong?.id).toBe(2);
    expect(player().seekTarget).toBe(0);
  });
});

describe('どの動画も再生できない曲', () => {
  /** Every video fails until playback stops or `limit` failures; returns the songs tried in order. */
  const failAll = (limit = 30): number[] => {
    const tried: number[] = [];
    while (player().isPlaying && tried.length < limit) {
      tried.push(player().currentSong!.id);
      player().tryNextPV();
    }
    return tried;
  };

  it('各動画を1回ずつ試して次の曲へ進む', () => {
    player().setQueue([makeSong(1, ['Youtube', 'NicoNicoDouga']), makeSong(2)], 0);
    player().tryNextPV();
    expect(player().currentPV?.service).toBe('NicoNicoDouga');
    player().tryNextPV();
    expect(player().currentSong?.id).toBe(2);
    expect(player().isPlaying).toBe(true);
  });

  it('1曲ループでは停止し、再生を押すとやり直す', () => {
    player().setQueue([makeSong(1), makeSong(2)], 0);
    usePlayerStore.setState({ loopMode: 'one' });
    const { playbackSequence } = player();
    expect(failAll()).toEqual([1]);
    expect(player().playbackSequence).toBe(playbackSequence);

    // A new playback, so the embed loads the video again.
    player().resume();
    expect(player().isPlaying).toBe(true);
    expect(player().playbackSequence).toBe(playbackSequence + 1);
  });

  it('全体ループでは一巡したら停止する', () => {
    player().setQueue([makeSong(1), makeSong(2, ['Youtube', 'NicoNicoDouga']), makeSong(3)], 1);
    usePlayerStore.setState({ loopMode: 'all' });
    expect(failAll()).toEqual([2, 2, 3, 1]);
  });

  it('全体ループの途中に再生できる曲があれば続ける', () => {
    player().setQueue([makeSong(1), makeSong(2), makeSong(3)], 0);
    usePlayerStore.setState({ loopMode: 'all' });
    for (let round = 0; round < 3; round += 1) {
      player().tryNextPV();
      expect(player().currentSong?.id).toBe(2);
      player().next(); // 2 plays to its end
      player().tryNextPV();
      expect(player()).toMatchObject({ isPlaying: true, currentSong: { id: 1 } });
    }
  });

  it('全体ループでは、後ろに自動再生の曲が残っていても自分の曲を一巡したら停止する', () => {
    player().setQueue([makeSong(1), makeSong(2), makeSong(3)], 1);
    usePlayerStore.setState({
      loopMode: 'all',
      queue: [...player().queue, makeSong(4), makeSong(5)],
      queueSources: ['manual', 'manual', 'manual', 'auto', 'auto'],
    });
    expect(failAll()).toEqual([2, 3, 1]);
  });

  it('全体ループで最後の曲に動画が無いとき、最初の曲に戻る', () => {
    player().setQueue([makeSong(1), makeSong(2, [])], 0);
    usePlayerStore.setState({ loopMode: 'all' });
    player().next();
    vi.advanceTimersByTime(500);
    expect(player()).toMatchObject({ currentSong: { id: 1 }, queueIndex: 0, isPlaying: true });
  });

  it('動画の無い曲を1曲ループで選び直し続けない', () => {
    player().setQueue([makeSong(1), makeSong(2, []), makeSong(3)], 0);
    usePlayerStore.setState({ loopMode: 'one' });
    player().jumpToIndex(1);
    vi.advanceTimersByTime(500);
    expect(player().isPlaying).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('動画の無い曲を飛ばすまでの間', () => {
    const chooseSongWithoutVideo = () => {
      player().setQueue([makeSong(1), makeSong(2, []), makeSong(3), makeSong(4)], 0);
      player().jumpToIndex(1);
      vi.advanceTimersByTime(200);
    };

    it('何もしなければ次の曲へ進む', () => {
      chooseSongWithoutVideo();
      vi.advanceTimersByTime(300);
      expect(player()).toMatchObject({ currentSong: { id: 3 }, isPlaying: true });
    });

    it.each(['none', 'one'] as const)('別の曲を選んだら、その曲を飛ばしも止めもしない（ループ: %s）', loopMode => {
      usePlayerStore.setState({ loopMode });
      chooseSongWithoutVideo();
      player().jumpToIndex(2);
      const { playbackSequence } = player();
      vi.advanceTimersByTime(1_000);
      expect(player()).toMatchObject({ currentSong: { id: 3 }, isPlaying: true, playbackSequence });
    });

    it('一時停止したら、次の曲を始めない', () => {
      chooseSongWithoutVideo();
      player().pause();
      vi.advanceTimersByTime(1_000);
      expect(player()).toMatchObject({ currentSong: { id: 1 }, isPlaying: false });
    });
  });

  it('停止中の失敗では曲を進めず、再生を押すとやり直す', () => {
    player().setQueue([makeSong(1), makeSong(2)], 0, false);
    const { playbackSequence } = player();
    player().tryNextPV();
    expect(player()).toMatchObject({ currentSong: { id: 1 }, isPlaying: false, playbackSequence });

    player().resume();
    expect(player()).toMatchObject({ currentSong: { id: 1 }, isPlaying: true, playbackSequence: playbackSequence + 1 });
  });
});

describe('シャッフルの解除', () => {
  const shuffled = () => {
    player().setQueue([1, 2, 3, 4].map(id => makeSong(id)), 0);
    player().toggleShuffle();
  };

  it('シャッフル中に追加した曲を残し、外した曲は戻さない', () => {
    shuffled();
    player().addToQueue(makeSong(50));
    player().removeFromQueue(queueIds().indexOf(3));
    player().toggleShuffle();
    expect(queueIds()).toEqual([1, 2, 4, 50]);
    expect(player().queueIndex).toBe(0);
  });

  it('自動で追加された曲の再生中に解除しても、その曲の位置と出どころを保つ', () => {
    shuffled();
    const { playbackSequence } = player();
    player().addManyToQueue([makeSong(91), makeSong(92)], 'auto', { currentSongId: 1, playbackSequence });
    for (let i = 0; i < 4; i += 1) player().next();
    expect(player().currentSong?.id).toBe(91);

    player().toggleShuffle();
    expect(queueIds()).toEqual([1, 2, 3, 4, 91, 92]);
    expect(player().queueIndex).toBe(4);
    expect(player().queueSources).toEqual(['manual', 'manual', 'manual', 'manual', 'auto', 'auto']);
    player().next();
    expect(player().currentSong?.id).toBe(92);
  });

  /** 1 was chosen, 2-6 came from autoplay; the shuffled order is set by hand. */
  const shuffledWithRecommendations = (order: number[], queueIndex = 0) => {
    const songs = [1, 2, 3, 4, 5, 6].map(id => makeSong(id));
    player().setQueue(songs, 0);
    const queue = order.map(id => songs[id - 1]);
    usePlayerStore.setState({
      shuffleEnabled: true, originalQueue: songs, queue, queueIndex, currentSong: queue[queueIndex],
      queueSources: order.map(id => id === 1 ? 'manual' : 'auto'),
    });
  };

  it('追加した曲は、解除してもおすすめより先に再生する', () => {
    shuffledWithRecommendations([1, 4, 5, 3, 2, 6]);
    player().addToQueue(makeSong(50));
    player().addToQueue(makeSong(51));
    const { playbackSequence } = player();
    player().addManyToQueue([makeSong(91)], 'auto', { currentSongId: 1, playbackSequence });
    player().toggleShuffle();
    expect(queueIds()).toEqual([1, 50, 51, 2, 3, 4, 5, 6, 91]);
    expect(player().queueSources).toEqual(['manual', 'manual', 'manual', 'auto', 'auto', 'auto', 'auto', 'auto', 'auto']);
    expect(player().queueIndex).toBe(0);
  });

  it('追加した曲の再生中に解除しても、まだ再生していない曲が後ろに残る', () => {
    shuffledWithRecommendations([1, 4, 5, 3, 2, 6]);
    player().addToQueue(makeSong(50));
    player().addToQueue(makeSong(51));
    player().next();
    expect(player().currentSong?.id).toBe(50);
    player().toggleShuffle();
    expect(queueIds()).toEqual([1, 50, 51, 2, 3, 4, 5, 6]);
    expect(player().queueIndex).toBe(1);
    player().next();
    expect(player()).toMatchObject({ currentSong: { id: 51 }, isPlaying: true });
  });

  it('再生し終えた追加曲は、もう一度再生しない', () => {
    shuffledWithRecommendations([1, 4, 5, 3, 2, 6]);
    player().addToQueue(makeSong(50));
    player().next();
    player().next();
    expect(player().currentSong?.id).toBe(4);
    player().toggleShuffle();
    expect(queueIds()).toEqual([1, 2, 3, 50, 4, 5, 6]);
    expect(player().queueIndex).toBe(4);
  });

  it('おすすめにある曲を追加しても、おすすめより先に再生する', () => {
    shuffledWithRecommendations([1, 4, 5, 3, 2, 6]);
    player().addToQueue(makeSong(5));
    player().toggleShuffle();
    expect(queueIds()).toEqual([1, 5, 2, 3, 4, 5, 6]);
    expect(player().queueSources[1]).toBe('manual');
  });

  it('同じ曲が2回入っていても数を変えない', () => {
    player().setQueue([1, 2, 1, 3].map(id => makeSong(id)), 0);
    player().toggleShuffle();
    player().toggleShuffle();
    expect(queueIds()).toEqual([1, 2, 1, 3]);
  });
});

describe('キューの整理と選んだ動画', () => {
  const chooseNico = () => {
    const playing = makeSong(1, ['Youtube', 'NicoNicoDouga']);
    player().setQueue([playing, makeSong(2), makeSong(2)], 0);
    player().selectPV(playing.pvs![1]);
  };

  it('別の曲の削除を元に戻しても、再生中の動画を変えない', () => {
    chooseNico();
    player().restoreQueueItem(player().removeFromQueue(1)!);
    expect(player().currentPV?.service).toBe('NicoNicoDouga');
  });

  it('重複した曲を消しても、再生中の動画を変えない', () => {
    chooseNico();
    expect(player().removeDuplicateQueueSongs()).toBe(1);
    expect(player().currentPV?.service).toBe('NicoNicoDouga');
  });

  it('最後の1曲の削除を元に戻すと、再生を待つキューに戻り、動画も選ばれる', () => {
    player().setQueue([makeSong(1)], 0, false);
    player().restoreQueueItem(player().removeFromQueue(0)!);
    // 再生するまでは「キュー 1曲」のボタンから開ける状態で待つ
    expect(player()).toMatchObject({ currentSong: null, queueIndex: -1, isPlaying: false });
    expect(player().queue).toHaveLength(1);
    player().jumpToIndex(0);
    expect(player().currentPV?.service).toBe('Youtube');
  });
});

describe('ループ: すべて', () => {
  const playToTheEnd = (count: number) => Array.from({ length: count }, () => {
    player().next();
    return player().currentSong?.id;
  });
  const refill = (songs: Song[]) => player().addManyToQueue(songs, 'auto', {
    currentSongId: player().currentSong!.id, playbackSequence: player().playbackSequence,
  });

  it('自分の曲だけを繰り返す', () => {
    player().setQueue([makeSong(1), makeSong(2), makeSong(3)], 0);
    usePlayerStore.setState({ loopMode: 'all' });
    expect(playToTheEnd(4)).toEqual([2, 3, 1, 2]);
  });

  it('自動再生の曲が追加された後にオンにしても、自分の曲の先頭に戻る', () => {
    player().setQueue([makeSong(1), makeSong(2), makeSong(3)], 0);
    refill([makeSong(4), makeSong(5)]);
    usePlayerStore.setState({ loopMode: 'all' });
    expect(playToTheEnd(4)).toEqual([2, 3, 1, 2]);
    expect(queueIds()).toEqual([1, 2, 3, 4, 5]);
  });

  it('自動再生の曲を再生中にオンにしたら、残りを再生してから先頭に戻る', () => {
    player().setQueue([makeSong(1), makeSong(2)], 1);
    refill([makeSong(3), makeSong(4)]);
    player().next();
    usePlayerStore.setState({ loopMode: 'all' });
    expect(playToTheEnd(3)).toEqual([4, 1, 2]);
  });

  it('1曲から始めたミックスは繰り返さず、自動再生を続ける', () => {
    player().setQueue([makeSong(1)], 0);
    usePlayerStore.setState({ loopMode: 'all' });
    refill([makeSong(2), makeSong(3)]);
    expect(playToTheEnd(2)).toEqual([2, 3]);
  });
});
