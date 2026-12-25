import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Song } from '../../types/vocadb';

vi.hoisted(() => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    key: () => null,
    length: 0,
  });
});

const { useSearchStore } = await import('../../stores/searchStore');
const { useLanguageStore } = await import('../../stores/languageStore');
const { default: SearchResults } = await import('./SearchResults');

const songs = (count: number) => Array.from({ length: count }, (_, index) => (
  { id: index + 1, name: `Song ${index + 1}`, artistString: '', pvs: [] } as unknown as Song
));

/** Server rendering reads zustand's initial state, so the fixture is written into it. */
function render(state: Partial<ReturnType<typeof useSearchStore.getState>>) {
  Object.assign(useSearchStore.getInitialState(), {
    results: songs(2), totalCount: 3, hasSearched: true, resolvedArtist: null,
    vocalistFilters: [{ id: 14, name: '歌手' }], vocalistMatchMode: 'Exact', ...state,
  });
  return renderToStaticMarkup(
    <MemoryRouter>
      <SearchResults urlQuery="" urlType="all" urlArtist={null} pending={false} onRetry={() => {}} />
    </MemoryRouter>,
  );
}

describe('song count of the search results', () => {
  beforeEach(() => { Object.assign(useLanguageStore.getInitialState(), { language: 'ja' }); });

  it.each([
    ['toolbar', null],
    ['producer header', { id: 5, name: 'wowaka' }],
  ])('is hidden in このボーカルだけ until every song is listed (%s)', (_, resolvedArtist) => {
    expect(render({ resolvedArtist })).not.toContain('>3曲<');
    expect(render({ resolvedArtist, results: songs(3) })).toContain('>3曲<');
    expect(render({ resolvedArtist, vocalistMatchMode: 'All' })).toContain('>3曲<');
    expect(render({ resolvedArtist, vocalistFilters: [] })).toContain('>3曲<');
  });
});
