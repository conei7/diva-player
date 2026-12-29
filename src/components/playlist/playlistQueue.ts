import type { Song } from '../../types/vocadb';
import { usePlayerStore } from '../../stores/playerStore';

/**
 * 「キューに追加」 for one song, a playlist or the selected songs. With nothing playing and no songs
 * waiting (曲を選択 > キューに追加, also from before a reload), the songs start in the mini player,
 * like YouTube. Waiting songs are kept: the new ones go after them.
 */
export function addSongsToQueue(songs: Song[], queueTitle?: string): void {
  if (songs.length === 0) return;
  const player = usePlayerStore.getState();
  const waiting = player.queue.length > 0 || (player.queueRestoring && player.queueIndex < 0);
  if (player.currentSong || waiting) player.addManyToQueue(songs, 'manual');
  else player.setQueue(songs, 0, true, 'manual', queueTitle);
}
