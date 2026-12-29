import { describe, expect, it } from 'vitest';
import { isCurrentWatchSongRequest, watchLoadAction, watchUrlPlaybackTarget } from './watchNavigation';

describe('watch navigation race guards', () => {
  it('rejects a late response from the previously selected song', () => {
    expect(isCurrentWatchSongRequest(1, 2, 100, 200)).toBe(false);
    expect(isCurrentWatchSongRequest(2, 2, 200, 200)).toBe(true);
  });

  it('does not redirect to the previous song while the selected URL is loading', () => {
    expect(watchUrlPlaybackTarget({
      requestedSongId: 200,
      displayedSongId: null,
      playingSongId: 100,
      loadingFromUrl: true,
    })).toBeNull();
  });

  it('syncs the URL after the committed song advances naturally', () => {
    expect(watchUrlPlaybackTarget({
      requestedSongId: 200,
      displayedSongId: 200,
      playingSongId: 300,
      loadingFromUrl: false,
    })).toBe(300);
  });

  it('keeps the error of a failed song page until another song plays', () => {
    const failed = { requestedSongId: 200, displayedSongId: null, loadingFromUrl: false };
    // The queue moved on to the song that failed.
    const failure = { playingSongId: 200 };
    expect(watchUrlPlaybackTarget({ ...failed, playingSongId: 200, failure })).toBeNull();
    expect(watchUrlPlaybackTarget({ ...failed, playingSongId: 300, failure })).toBe(300);
    // A link that failed while another song was loaded.
    expect(watchUrlPlaybackTarget({ ...failed, playingSongId: 100, failure: { playingSongId: 100 } })).toBeNull();
    expect(watchUrlPlaybackTarget({ ...failed, playingSongId: null, failure: { playingSongId: null } })).toBeNull();
    // 再試行 loads the details again.
    expect(watchUrlPlaybackTarget({ ...failed, playingSongId: 300, loadingFromUrl: true, failure })).toBeNull();
  });
});

describe('what a loaded song page does to playback', () => {
  const state = {
    songId: 2, playingSongId: 4, fromPlayback: false, fromHistory: false, queueSongIds: [1, 2, 3, 4, 5], queueIndex: 3,
  };

  it('leaves playback alone when the URL only followed the player, however late the details are', () => {
    expect(watchLoadAction({ ...state, fromPlayback: true })).toEqual({ kind: 'show' });
    expect(watchLoadAction({ ...state, fromPlayback: true, playingSongId: 2 })).toEqual({ kind: 'show' });
  });

  it('plays Back and Forward inside the current queue', () => {
    expect(watchLoadAction({ ...state, fromHistory: true })).toEqual({ kind: 'jump', index: 1 });
    expect(watchLoadAction({ ...state, fromHistory: true, songId: 5 })).toEqual({ kind: 'jump', index: 4 });
    // Of a song queued several times: the last one already played, else the next one.
    const repeated = { ...state, fromHistory: true, queueSongIds: [2, 1, 2, 4, 2] };
    expect(watchLoadAction(repeated)).toEqual({ kind: 'jump', index: 2 });
    expect(watchLoadAction({ ...repeated, queueIndex: 1, queueSongIds: [1, 4, 2, 2] })).toEqual({ kind: 'jump', index: 2 });
  });

  it('starts a new queue for a song the listener opened, or one that left the queue', () => {
    expect(watchLoadAction(state)).toEqual({ kind: 'replace' });
    expect(watchLoadAction({ ...state, fromHistory: true, songId: 9 })).toEqual({ kind: 'replace' });
    expect(watchLoadAction({ ...state, playingSongId: 2 })).toEqual({ kind: 'resume' });
  });
});
