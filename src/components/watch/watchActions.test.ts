import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Playlist, Song } from '../../types/vocadb';
import { usePlaylistStore, WATCH_LATER_ID } from '../../stores/playlistStore';
import { useToastStore } from '../../stores/toastStore';
import { toggleWatchLater } from './watchActions';

const song = { id: 1, name: 'メルト' } as Song;
const t = (text: string) => text;
const initial = usePlaylistStore.getState();

function watchLater(songs: Song[]): Playlist[] {
  return [{ id: WATCH_LATER_ID, name: '後で聴く', songs } as Playlist];
}

describe('toggleWatchLater', () => {
  afterEach(() => {
    usePlaylistStore.setState(initial, true);
    useToastStore.setState({ toasts: [] });
  });

  it('resolves true with a toast when the song was saved', async () => {
    usePlaylistStore.setState({ playlists: watchLater([]), toggleSongInPlaylist: vi.fn().mockResolvedValue(true) });
    expect(await toggleWatchLater(song, t)).toBe(true);
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });

  it('resolves true with a toast when the song was removed', async () => {
    const removeSongs = vi.fn().mockResolvedValue({});
    usePlaylistStore.setState({ playlists: watchLater([song]), removeSongs });
    expect(await toggleWatchLater(song, t)).toBe(true);
    expect(removeSongs).toHaveBeenCalledWith(WATCH_LATER_ID, [0]);
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });

  it('resolves false without a toast when nothing changed or saving failed', async () => {
    usePlaylistStore.setState({ playlists: watchLater([]), toggleSongInPlaylist: vi.fn().mockResolvedValue(false) });
    expect(await toggleWatchLater(song, t)).toBe(false);
    usePlaylistStore.setState({ toggleSongInPlaylist: vi.fn().mockRejectedValue(new Error('quota')) });
    expect(await toggleWatchLater(song, t)).toBe(false);
    usePlaylistStore.setState({ playlists: watchLater([song]), removeSongs: vi.fn().mockResolvedValue(null) });
    expect(await toggleWatchLater(song, t)).toBe(false);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});
