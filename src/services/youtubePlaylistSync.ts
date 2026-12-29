import { fetchYouTubePlaylistSongs } from '../api/youtubePlaylist';
import { usePlaylistStore } from '../stores/playlistStore';
import type { YouTubePlaylistSync } from '../types/vocadb';
import { createPlaylistSync } from './playlistSync';

export const {
  syncPlaylist: syncYouTubePlaylist,
  syncDue: syncDueYouTubePlaylists,
} = createPlaylistSync<YouTubePlaylistSync>({
  lock: { name: 'diva-youtube-playlist-sync', fallbackKey: 'diva-youtube-playlist-sync-lock' },
  linkOf: playlist => playlist.youtubeSync,
  fetchSongs: (link, options) => fetchYouTubePlaylistSongs(link.playlistId, options),
  apply: (playlistId, songs, link) => usePlaylistStore.getState().applyYouTubeSync(playlistId, songs, link),
});
