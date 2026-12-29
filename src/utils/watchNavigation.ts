export interface WatchUrlSyncState {
  requestedSongId: number | null;
  displayedSongId: number | null;
  playingSongId: number | null;
  loadingFromUrl: boolean;
  /**
   * The requested song's details could not be loaded; `playingSongId` is the song that belonged to
   * the page then. The URL follows the player again once another song plays, never before: a link
   * that fails must keep its error instead of jumping to the song that was already loaded.
   */
  failure?: { playingSongId: number | null } | null;
}

/** Returns the playback song that may safely replace the current watch URL. */
export function watchUrlPlaybackTarget(state: WatchUrlSyncState): number | null {
  if (state.loadingFromUrl) return null;
  if (!state.requestedSongId) return null;
  if (state.failure ? state.playingSongId === state.failure.playingSongId : state.displayedSongId !== state.requestedSongId) return null;
  if (!state.playingSongId || state.playingSongId === state.requestedSongId) return null;
  return state.playingSongId;
}

export type WatchLoadAction =
  | { kind: 'show' | 'resume' | 'replace' }
  | { kind: 'jump'; index: number };

/**
 * What opening a song URL does to playback once the song's details arrive.
 * `show`: the URL only followed the player, which may have moved on since; playback is left alone.
 * `jump`: Back / Forward to a song of the current queue plays it there and keeps the queue.
 */
export function watchLoadAction({ songId, playingSongId, fromPlayback, fromHistory, queueSongIds, queueIndex }: {
  songId: number;
  playingSongId: number | null;
  fromPlayback: boolean;
  fromHistory: boolean;
  queueSongIds: readonly number[];
  queueIndex: number;
}): WatchLoadAction {
  if (fromPlayback) return { kind: 'show' };
  if (playingSongId === songId) return { kind: 'resume' };
  if (fromHistory) {
    const from = Math.max(0, queueIndex);
    const played = queueSongIds.lastIndexOf(songId, from);
    const index = played >= 0 ? played : queueSongIds.indexOf(songId, from);
    if (index >= 0) return { kind: 'jump', index };
  }
  return { kind: 'replace' };
}

/** Rejects a song response that completed after a newer URL request. */
export function isCurrentWatchSongRequest(
  requestGeneration: number,
  activeGeneration: number,
  requestedSongId: number,
  activeSongId: number | null,
): boolean {
  return requestGeneration === activeGeneration && requestedSongId === activeSongId;
}
