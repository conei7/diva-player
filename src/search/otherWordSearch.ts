import type { Song } from '../types/vocadb';

/** Words people add to a title that are not part of any title or name. */
const EXTRA_WORDS = new Set([
  '歌詞', 'lyrics', 'pv', 'mv', 'ボカロ', 'ボーカロイド', 'vocaloid', '公式', 'official', 'フル', 'full', '曲', '動画', 'feat', 'feat.', 'ft.', 'by',
]);
/** Songs read for each title. The compact cards the search asks for come 100 at a time. */
export const OTHER_WORD_POOL = 100;
const MAX_WORDS = 4;

export interface OtherWordResult {
  items: Song[];
  /** The words that found the songs, for the line above the results. */
  words: string[];
}

export interface OtherWordSources {
  searchTitle: (title: string) => Promise<Song[]>;
  searchTitleByArtist: (title: string, artistId: number) => Promise<Song[]>;
  findArtist: (name: string) => Promise<{ id: number; name: string } | null | undefined>;
  /** The title, the name, or the title and the name a misspelled text is closest to. */
  findCloseSpelling: (text: string) => Promise<string[]>;
}

function shiftKana(value: string, from: RegExp, offset: number): string {
  return value.replace(from, character => String.fromCharCode(character.charCodeAt(0) + offset));
}
const toKatakana = (value: string) => shiftKana(value, /[ぁ-ゖ]/g, 0x60);
const toHiragana = (value: string) => shiftKana(value, /[ァ-ヶ]/g, -0x60);
const fold = (value: string) => toHiragana(value.normalize('NFKC').toLowerCase()).replace(/\s+/g, '');

/** Whether every word is in the song's title or among the names of the people who made it. */
function matchesWords(song: Song, words: string[]): boolean {
  const names = [
    song.name,
    song.defaultName,
    song.artistString,
    ...(song.artists ?? []).flatMap(artist => [artist.name, artist.artist?.name, artist.artist?.additionalNames]),
  ].map(value => fold(value ?? ''));
  return words.every(word => names.some(name => name.includes(fold(word))));
}

/** The ways to read the words as one title and other names: 「メルト supercell」 and 「supercell メルト」. */
export function splitTitleAndNames(words: string[]): Array<{ title: string; names: string[] }> {
  return words.slice(1).flatMap((_, index) => {
    const size = words.length - 1 - index;
    return [
      { title: words.slice(0, size).join(' '), names: words.slice(size) },
      { title: words.slice(-size).join(' '), names: words.slice(0, -size) },
    ];
  });
}

/**
 * A search looks for the whole text in the title, so 「メルト supercell」 finds nothing. When that
 * happens this reads the text again: another kana, without words such as 歌詞, and as a title next to
 * the name of a producer or singer. Only when all of that finds nothing does it use the closest
 * spelling in the catalogue: 「ローリンガル」 → ローリンガール.
 */
export async function searchOtherWords(query: string, sources: OtherWordSources): Promise<OtherWordResult | null> {
  const original = query.trim();
  const normalized = original.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const allWords = normalized.split(' ');
  const kept = allWords.filter(word => !EXTRA_WORDS.has(word.toLowerCase()));
  const words = kept.length > 0 ? kept : allWords;
  const plain = words.join(' ');

  // Asked at the start: from the public site every request waits about half a second for its answer.
  const closeSpelling = searchCloseSpelling(plain, sources);
  // A failed lookup must not count as unhandled when the words themselves find songs.
  closeSpelling.catch(() => undefined);

  const spellings = [...new Set([plain, toKatakana(plain), toHiragana(plain)])].filter(text => text && text !== original);
  const spelled = await Promise.all(spellings.map(sources.searchTitle));
  const spelledIndex = spelled.findIndex(items => items.length > 0);
  if (spelledIndex >= 0) return { items: spelled[spelledIndex], words: [spellings[spelledIndex]] };
  return await searchTitleAndNames(words, sources) ?? closeSpelling;
}

async function searchTitleAndNames(words: string[], sources: OtherWordSources): Promise<OtherWordResult | null> {
  if (words.length < 2 || words.length > MAX_WORDS) return null;

  const splits = splitTitleAndNames(words);
  return mergeReadings(await Promise.all(splits.map(({ title, names }) => readTitleAndNames(title, names, sources))));
}

async function readTitleAndNames(title: string, names: string[], sources: OtherWordSources) {
  const [titled, artist] = await Promise.all([sources.searchTitle(title), sources.findArtist(names.join(' '))]);
  // The artist also finds songs that show another name: メルト by supercell is listed under ryo.
  const byArtist = artist && titled.length > 0 ? await sources.searchTitleByArtist(title, artist.id) : [];
  return { title, names, byArtist, byName: titled.filter(song => matchesWords(song, names)) };
}

function mergeReadings(readings: Awaited<ReturnType<typeof readTitleAndNames>>[]): OtherWordResult | null {
  const items = new Map<number, Song>();
  for (const song of [...readings.flatMap(reading => reading.byArtist), ...readings.flatMap(reading => reading.byName)]) {
    if (!items.has(song.id)) items.set(song.id, song);
  }
  if (items.size === 0) return null;
  const best = readings.find(reading => reading.byArtist.length > 0) ?? readings.find(reading => reading.byName.length > 0)!;
  return { items: [...items.values()], words: [best.title, ...best.names] };
}

async function searchCloseSpelling(text: string, sources: OtherWordSources): Promise<OtherWordResult | null> {
  const [title, name] = await sources.findCloseSpelling(text);
  if (!title) return null;
  if (name) return mergeReadings([await readTitleAndNames(title, [name], sources)]);
  const items = await sources.searchTitle(title);
  return items.length > 0 ? { items, words: [title] } : null;
}
