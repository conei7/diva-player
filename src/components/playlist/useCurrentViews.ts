import { useEffect, useState } from 'react';
import { getExternalViews, type ExternalViewCounts } from '../../api/vocadb';
import type { Song } from '../../types/vocadb';

const NO_VIEWS: ReadonlyMap<number, ExternalViewCounts> = new Map();

/**
 * Current view counts of saved songs, by song id, for display only: a playlist keeps the counts of
 * the day each song was added. Empty until they arrive, and when they cannot be loaded.
 */
export function useCurrentViews(ids: readonly number[]): ReadonlyMap<number, ExternalViewCounts> {
  const [views, setViews] = useState(NO_VIEWS);
  useEffect(() => {
    if (ids.length === 0) return undefined;
    let cancelled = false;
    getExternalViews(ids).then(current => {
      if (!cancelled) setViews(previous => new Map([...previous, ...current]));
    }, () => undefined);
    return () => { cancelled = true; };
  }, [ids]);
  return views;
}

/** The song with its current counts. 0 means unknown, so it never hides a saved count. */
export function withCurrentViews(song: Song, views: ExternalViewCounts | undefined): Song {
  if (!views) return song;
  return {
    ...song,
    youtubeViews: views.youtubeViews || song.youtubeViews,
    nicoViews: views.nicoViews || song.nicoViews,
  };
}
