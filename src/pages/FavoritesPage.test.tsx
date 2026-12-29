/** A long list of rated songs is drawn a part at a time. Rendered to static HTML, no DOM needed. */
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { LIST_ROW_STEP } from '../hooks/useGrowingList';
import { useHistoryStore, type HistoryEntry } from '../stores/historyStore';
import { useRatingStore } from '../stores/ratingStore';
import type { Song } from '../types/vocadb';
import FavoritesPage from './FavoritesPage';

function render(count: number): string {
  const songs = Array.from({ length: count }, (_, index) => ({
    id: index + 1, name: `Fixture song ${index + 1}`, artistString: 'P', artists: [], pvs: [], lengthSeconds: 60,
  }) as unknown as Song);
  // Server rendering reads zustand's initial state.
  Object.assign(useRatingStore.getInitialState(), { ratings: Object.fromEntries(songs.map(song => [song.id, 5])) });
  Object.assign(useHistoryStore.getInitialState(), {
    entries: songs.map((song, index) => ({ song, playedAt: count - index }) as HistoryEntry),
  });
  return renderToStaticMarkup(<MemoryRouter><FavoritesPage /></MemoryRouter>);
}

const rowCount = (html: string) => html.split('<h3 ').length - 1;

describe('FavoritesPage', () => {
  it('draws the first rows of a long list but counts every song', () => {
    const html = render(LIST_ROW_STEP + 50);
    expect(rowCount(html)).toBe(LIST_ROW_STEP);
    expect(html).toContain(`${LIST_ROW_STEP + 50}曲`);
    expect(html).toContain('class="h-px"');
  });

  it('draws a short list whole', () => {
    const html = render(LIST_ROW_STEP);
    expect(rowCount(html)).toBe(LIST_ROW_STEP);
    expect(html).not.toContain('class="h-px"');
  });
});
