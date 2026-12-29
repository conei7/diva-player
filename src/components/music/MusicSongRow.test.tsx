import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import type { Song } from '../../types/vocadb';

vi.hoisted(() => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    clear: () => values.clear(),
    key: () => null,
    length: 0,
  });
});

const { default: MusicSongRow } = await import('./MusicSongRow');

const song = {
  id: 7,
  name: 'Fixture song',
  artistString: 'Producer feat. 初音ミク',
  songType: 'Original',
  lengthSeconds: 196,
  publishDate: '2010-02-14',
  youtubeViews: 46_200_000,
  nicoViews: 13_900_000,
  pvs: [],
} as unknown as Song;

function render(props: Partial<Parameters<typeof MusicSongRow>[0]> = {}) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <MusicSongRow
        song={song}
        title={song.name}
        to="/watch?v=7&autoplay=0"
        onClick={() => {}}
        onAuxClick={() => {}}
        active={false}
        highlighted={false}
        selecting={false}
        selected={false}
        clickThrough=""
        {...props}
      />
    </MemoryRouter>,
  );
}

describe('MusicSongRow', () => {
  it('shows the title link, both play counts and the length', () => {
    const html = render();
    expect(html).toContain('href="/watch?v=7&amp;autoplay=0"');
    expect(html).toContain('Fixture song');
    expect(html).toContain('4620万');
    expect(html).toContain('1390万');
    expect(html).toContain('3:16');
  });

  it('puts the note in the place of the date, and of the counts in a narrow list', () => {
    const html = render({ note: '21:04' });
    expect(html.match(/21:04/g)).toHaveLength(2);
    // The counts stay in the wide column only.
    expect(html.match(/aria-hidden="true">4620万/g)).toHaveLength(1);
    expect(render().match(/aria-hidden="true">4620万/g)).toHaveLength(2);
  });

  it('marks the song that is playing and keeps badges and actions', () => {
    const html = render({ active: true, highlighted: true, badges: <span>未確認</span>, trailing: <button type="button">menu</button> });
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('data-now-playing="true"');
    expect(html).toContain('未確認');
    expect(html).toContain('menu');
  });
});
