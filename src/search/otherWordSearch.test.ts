import { describe, expect, it, vi } from 'vitest';
import type { Song } from '../types/vocadb';
import { searchOtherWords, splitTitleAndNames, type OtherWordSources } from './otherWordSearch';

function song(id: number, name: string, artistString: string, artists: string[] = []): Song {
  return { id, name, defaultName: name, artistString, artists: artists.map(artist => ({ name: artist })) } as unknown as Song;
}

const ryo = song(1, 'メルト', 'ryo feat. 初音ミク');
const cover = song(2, 'メルト', 'halyosy feat. KAITO V3');
const rolling = song(3, 'ローリンガール', 'wowaka feat. 初音ミク');

function sources(titles: Record<string, Song[]>, overrides: Partial<OtherWordSources> = {}) {
  return {
    searchTitle: vi.fn(async (title: string) => titles[title] ?? []),
    searchTitleByArtist: vi.fn(async () => [] as Song[]),
    findArtist: vi.fn(async () => null),
    ...overrides,
  };
}
const ids = (result: { items: Song[] } | null) => result?.items.map(item => item.id);

describe('searching again when a text finds no title', () => {
  it('finds a title next to a name, in either order', async () => {
    const titles = { 'メルト': [ryo, cover], 'ローリンガール': [rolling] };
    expect(await searchOtherWords('メルト kaito', sources(titles))).toEqual({ items: [cover], words: ['メルト', 'kaito'] });
    expect(await searchOtherWords('wowaka ローリンガール', sources(titles))).toEqual({ items: [rolling], words: ['ローリンガール', 'wowaka'] });
  });

  it('finds songs whose artist goes by another name, before covers that only mention it', async () => {
    const mention = song(4, 'メルト (supercell cover)', 'someone');
    const result = await searchOtherWords('メルト supercell', sources({ 'メルト': [mention, ryo] }, {
      findArtist: async name => (name === 'supercell' ? { id: 77, name } : null),
      searchTitleByArtist: async (title, artistId) => (title === 'メルト' && artistId === 77 ? [ryo] : []),
    }));
    expect(ids(result)).toEqual([1, 4]);
  });

  it('reads other kana, half-width letters and words such as 歌詞', async () => {
    const titles = { 'メルト': [ryo], 'ローリンガール': [rolling] };
    expect(ids(await searchOtherWords('ろーりんがーる', sources(titles)))).toEqual([3]);
    expect(ids(await searchOtherWords('ﾒﾙﾄ', sources(titles)))).toEqual([1]);
    expect(ids(await searchOtherWords('メルト　歌詞', sources(titles)))).toEqual([1]);
  });

  it('gives up without extra requests when one word finds nothing', async () => {
    const all = sources({});
    expect(await searchOtherWords('wowakaa', all)).toBeNull();
    expect(all.searchTitle).not.toHaveBeenCalled();
    expect(all.findArtist).not.toHaveBeenCalled();
  });

  it('does not split long sentences', async () => {
    const all = sources({});
    expect(await searchOtherWords('a b c d e', all)).toBeNull();
    expect(all.findArtist).not.toHaveBeenCalled();
  });

  it('tries every title length for up to four words', () => {
    expect(splitTitleAndNames(['a', 'b', 'c'])).toEqual([
      { title: 'a b', names: ['c'] },
      { title: 'b c', names: ['a'] },
      { title: 'a', names: ['b', 'c'] },
      { title: 'c', names: ['a', 'b'] },
    ]);
  });
});
