import { useEffect } from 'react';
import { selectCanGoNext } from '../../hooks/useCanGoNext';
import { usePlayerStore } from '../../stores/playerStore';
import { useProgressStore } from '../../stores/progressStore';
import { normalizeHttpUrl } from '../../utils/playablePV';

export default function MediaSession() {
  const currentSong = usePlayerStore(s => s.currentSong);
  const isPlaying = usePlayerStore(s => s.isPlaying);
  const pause = usePlayerStore(s => s.pause);
  const resume = usePlayerStore(s => s.resume);
  const next = usePlayerStore(s => s.next);
  const previous = usePlayerStore(s => s.previous);
  const seekTo = usePlayerStore(s => s.seekTo);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;

    if (!currentSong) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
      return;
    }

    navigator.mediaSession.metadata = new MediaMetadata({
      title: currentSong.name,
      artist: currentSong.artistString || undefined,
      artwork: currentSong.thumbUrl
        ? [
            {
              src: normalizeHttpUrl(currentSong.thumbUrl),
              sizes: '512x512',
              type: 'image/jpeg',
            },
          ]
        : undefined,
    });
  }, [currentSong]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;

    navigator.mediaSession.playbackState = currentSong
      ? isPlaying ? 'playing' : 'paused'
      : 'none';
  }, [currentSong, isPlaying]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;

    navigator.mediaSession.setActionHandler('play', resume);
    navigator.mediaSession.setActionHandler('pause', pause);
    navigator.mediaSession.setActionHandler('previoustrack', previous);
    // At the end of the queue next() would stop playback: ignored there, like the disabled 次の曲.
    navigator.mediaSession.setActionHandler('nexttrack', () => {
      if (selectCanGoNext(usePlayerStore.getState())) next();
    });
    // The position is read when pressed: subscribing to it would set all six handlers again twice a second.
    navigator.mediaSession.setActionHandler('seekbackward', () => {
      const { progress } = useProgressStore.getState();
      seekTo(Math.max(0, progress - 10));
    });
    navigator.mediaSession.setActionHandler('seekforward', () => {
      const { progress, duration } = useProgressStore.getState();
      seekTo(Math.min(duration, progress + 10));
    });

    return () => {
      navigator.mediaSession.setActionHandler('play', null);
      navigator.mediaSession.setActionHandler('pause', null);
      navigator.mediaSession.setActionHandler('previoustrack', null);
      navigator.mediaSession.setActionHandler('nexttrack', null);
      navigator.mediaSession.setActionHandler('seekbackward', null);
      navigator.mediaSession.setActionHandler('seekforward', null);
    };
  }, [next, pause, previous, resume, seekTo]);

  return null;
}
