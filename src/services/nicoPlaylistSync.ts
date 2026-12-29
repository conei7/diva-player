import { fetchNicoPlaylistSongs } from '../api/nicoPlaylist';
import { usePlaylistStore } from '../stores/playlistStore';
import type { NicoPlaylistSync } from '../types/vocadb';
import { createPlaylistSync } from './playlistSync';

export const {
  syncPlaylist: syncNicoPlaylist,
  syncDue: syncDueNicoPlaylists,
} = createPlaylistSync<NicoPlaylistSync>({
  lock: { name: 'diva-nico-playlist-sync', fallbackKey: 'diva-nico-playlist-sync-lock' },
  linkOf: playlist => playlist.nicoSync,
  fetchSongs: (link, options) => fetchNicoPlaylistSongs({ kind: link.sourceKind, id: link.sourceId }, options),
  apply: (playlistId, songs, link) => usePlaylistStore.getState().applyNicoSync(playlistId, songs, link),
});
