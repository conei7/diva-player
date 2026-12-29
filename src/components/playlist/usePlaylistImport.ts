/**
 * Loading a YouTube or Niconico playlist for PlaylistImportDialog.
 *
 * - YouTube, one-time: the SBC's copy of the playlist (its cache may be used, no forced refresh).
 * - YouTube, synced: the SBC refreshes the playlist from the YouTube Data API, like the 24h sync.
 * - Niconico (both): the SBC returns the mylist / series with matched songs.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Song } from '../../types/vocadb';
import {
  extractYouTubePlaylistId,
  fetchYouTubePlaylistSongs,
  type YouTubePlaylistSongsResponse,
} from '../../api/youtubePlaylist';
import {
  extractNicoPlaylistSource,
  fetchNicoPlaylistSongs,
  type NicoPlaylistSongsResponse,
} from '../../api/nicoPlaylist';

export type PlaylistImportService = 'youtube' | 'niconico';

export interface PlaylistImportResult {
  service: PlaylistImportService;
  /**
   * Loaded for the synced mode (YouTube: refreshed through the SBC). The dialog reloads a YouTube
   * playlist when the mode changes; Niconico results can be saved either way.
   */
  loadedForSync: boolean;
  /** The source list's own title ('' when unknown). */
  title: string;
  videoCount: number;
  songs: Song[];
  unmatchedVideoIds: string[];
  stale: boolean;
  truncated: boolean;
  youtube?: YouTubePlaylistSongsResponse;
  nico?: NicoPlaylistSongsResponse;
}

export type PlaylistImportPhase =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'done'; result: PlaylistImportResult }
  | { state: 'error'; reason: 'invalid-url' | 'invalid-nico-url' | 'not-found' | 'failed' };

/** Which service a pasted URL (or ID) belongs to. */
export function detectPlaylistImportService(url: string): PlaylistImportService | null {
  if (extractNicoPlaylistSource(url)) return 'niconico';
  if (extractYouTubePlaylistId(url)) return 'youtube';
  return null;
}

function youtubeResult(response: YouTubePlaylistSongsResponse, loadedForSync: boolean): PlaylistImportResult {
  return {
    service: 'youtube',
    loadedForSync,
    title: response.title?.trim() ?? '',
    videoCount: response.videoCount,
    songs: response.songs,
    unmatchedVideoIds: response.unmatchedVideoIds,
    stale: response.stale,
    truncated: response.truncated,
    youtube: response,
  };
}

/** Loads a YouTube playlist through the server. A synced import refreshes it, a one-time one takes the server's copy. */
export async function loadYouTubePlaylist(listId: string, forSync: boolean, signal: AbortSignal): Promise<PlaylistImportResult> {
  return youtubeResult(await fetchYouTubePlaylistSongs(listId, forSync ? { refresh: true, signal } : { signal }), forSync);
}

/** The server answers 404 for a list that is private or does not exist; a retry would not help. */
export function playlistImportFailure(error: unknown): 'not-found' | 'failed' {
  return error instanceof Error && error.cause === 404 ? 'not-found' : 'failed';
}

/** Loads one playlist at a time; a new load (or reset) cancels the previous one. */
export function usePlaylistImportLoader() {
  const [phase, setPhase] = useState<PlaylistImportPhase>({ state: 'idle' });
  const controllerRef = useRef<AbortController | null>(null);
  useEffect(() => () => controllerRef.current?.abort(), []);

  const reset = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setPhase({ state: 'idle' });
  }, []);

  const load = useCallback(async (url: string, service: PlaylistImportService, forSync: boolean) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const { signal } = controller;
    const finish = (next: PlaylistImportPhase) => {
      if (!signal.aborted) setPhase(next);
    };

    if (service === 'niconico') {
      const source = extractNicoPlaylistSource(url);
      if (!source) {
        setPhase({ state: 'error', reason: 'invalid-nico-url' });
        return;
      }
      setPhase({ state: 'loading' });
      try {
        const response = await fetchNicoPlaylistSongs(source, { refresh: true, signal });
        finish({
          state: 'done',
          result: {
            service,
            loadedForSync: true,
            title: response.title?.trim() ?? '',
            videoCount: response.videoCount,
            songs: response.songs,
            unmatchedVideoIds: response.unmatchedVideoIds,
            stale: response.stale,
            truncated: response.truncated,
            nico: response,
          },
        });
      } catch (error) {
        finish({ state: 'error', reason: playlistImportFailure(error) });
      }
      return;
    }

    const listId = extractYouTubePlaylistId(url);
    if (!listId) {
      setPhase({ state: 'error', reason: 'invalid-url' });
      return;
    }
    setPhase({ state: 'loading' });
    try {
      const result = await loadYouTubePlaylist(listId, forSync, signal);
      finish({ state: 'done', result });
    } catch (error) {
      finish({ state: 'error', reason: playlistImportFailure(error) });
    }
  }, []);

  return { phase, load, reset };
}
