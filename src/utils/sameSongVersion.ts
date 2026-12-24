interface NamedSong {
  name: string;
  artistString: string;
}

const normalizeName = (name: string) => name.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '') || name.trim();

const producers = (artistString: string) => artistString.split(/\s+feat\.\s+/i)[0]
  .split(',').map(name => name.trim().toLowerCase()).filter(Boolean);

/** The same song uploaded or sung again (another singer, an album version): same title, and a producer in common. */
export function isSameSongVersion(left: NamedSong, right: NamedSong): boolean {
  if (normalizeName(left.name) !== normalizeName(right.name)) return false;
  const known = new Set(producers(left.artistString));
  return producers(right.artistString).some(name => known.has(name));
}
