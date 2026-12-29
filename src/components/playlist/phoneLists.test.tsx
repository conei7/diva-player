/**
 * Playlist library and playlist rows: the empty message waits for the saved playlists, and phone
 * rows keep whole view-count badges. Rendered to static HTML, no DOM needed.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { usePlaylistStore } from '../../stores/playlistStore';
import type { ExternalViewCounts } from '../../api/vocadb';
import type { Song } from '../../types/vocadb';
import PlaylistLibrary from './PlaylistLibrary';
import PlaylistSongRow from './PlaylistSongRow';

const noop = () => {};

function render(element: ReactElement): string {
  return renderToStaticMarkup(<MemoryRouter>{element}</MemoryRouter>);
}

afterEach(() => {
  Object.assign(usePlaylistStore.getInitialState(), { hasHydrated: false });
});

describe('PlaylistLibrary without playlists', () => {
  const library = () => render(
    <PlaylistLibrary
      playlists={[]}
      folders={[]}
      filter="all"
      onFilterChange={noop}
      query=""
      onQueryChange={noop}
      actions={{} as never}
      onOpenPlaylist={noop}
      onNewPlaylist={noop}
      onNewSmartPlaylist={noop}
      onImportFromUrl={noop}
      onImportFromFile={noop}
      onCreateFolder={noop}
      onRenameFolder={noop}
      onDeleteFolder={noop}
      onExportAll={noop}
    />,
  );

  it('says so only after the saved playlists have been read', () => {
    expect(library()).not.toContain('まだプレイリストはありません');
    // Server rendering reads zustand's initial state.
    Object.assign(usePlaylistStore.getInitialState(), { hasHydrated: true });
    expect(library()).toContain('まだプレイリストはありません');
  });
});

describe('PlaylistSongRow view counts', () => {
  const song = {
    id: 4242,
    name: 'Fixture song',
    artistString: 'Fixture P feat. 初音ミク',
    artists: [],
    youtubeViews: 98_000_000,
    nicoViews: 10_800_000,
    pvs: [],
  } as unknown as Song;

  const metaLines = (compact: boolean, views?: ExternalViewCounts) => {
    const html = render(
      <PlaylistSongRow
        song={song}
        views={views}
        index={0}
        position={0}
        lastIndex={0}
        playlistName="Fixture"
        editable
        reorderable
        watchLater={false}
        compact={compact}
        active={false}
        selectionMode={false}
        selected={false}
        actions={{ play: noop, toggleSelect: noop, remove: noop, moveToTop: noop, moveToBottom: noop, setThumbnail: noop }}
      />,
    );
    return html.split('<div class="truncate">').slice(1);
  };

  it('puts the badges on their own wrapping line on phones', () => {
    const [text, badges, ...rest] = metaLines(true);
    expect(rest).toEqual([]);
    expect(text).toContain('Fixture P');
    expect(text).not.toContain('<svg');
    expect(badges).toMatch(/^<span class="[^"]*max-w-full flex-wrap">/);
    expect(badges).toContain('1080万');
  });

  it('keeps one line on wider screens', () => {
    const lines = metaLines(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Fixture P');
    expect(lines[0]).toContain('1080万');
  });

  it('shows the current counts instead of the saved ones', () => {
    for (const compact of [true, false]) {
      const text = metaLines(compact, { youtubeViews: 99_000_000, nicoViews: 11_200_000 }).join('');
      expect(text).toContain('9900万');
      expect(text).toContain('1120万');
      expect(text).not.toContain('9800万');
      expect(text).not.toContain('1080万');
    }
  });

  it('keeps a saved count when the current one is unknown', () => {
    const [text] = metaLines(false, { youtubeViews: 0, nicoViews: 11_200_000 });
    expect(text).toContain('9800万');
    expect(text).toContain('1120万');
  });
});
