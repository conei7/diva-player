import { afterEach, describe, expect, it, vi } from 'vitest';
import startup from '../../public/startup.js?raw';
import { buildSearchQuery, searchSongsBackend } from './searchBackendClient';

const baseParams = {
  sort: 'FavoritedTimes' as const,
  sortOrder: 'desc' as const,
  start: 12,
  maxResults: 28,
};

describe('backend search card responses', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('displays the default title in results from older backend data', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        items: [{ id: 443372, name: 'ゲドウ', defaultName: 'GEDO' }],
        totalCount: 1,
      }),
    }));

    const result = await searchSongsBackend({ ...baseParams, query: 'canonical-title' });

    expect(result.items[0].name).toBe('GEDO');
    expect(result.totalCount).toBe(1);
  });

  it('opts into compact cards without changing default search requests', () => {
    const regular = buildSearchQuery(baseParams);
    const compact = buildSearchQuery({ ...baseParams, compactCards: true });

    expect(regular.has('compact')).toBe(false);
    expect(compact.get('compact')).toBe('true');
    expect(compact.get('start')).toBe('12');
    expect(compact.get('maxResults')).toBe('28');
  });

  it('asks for items only when the caller does not read the total', async () => {
    expect(buildSearchQuery(baseParams).has('includeTotal')).toBe(false);
    expect(buildSearchQuery({ ...baseParams, includeTotal: true }).has('includeTotal')).toBe(false);
    expect(buildSearchQuery({ ...baseParams, includeTotal: false }).get('includeTotal')).toBe('false');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }], totalCount: null }),
    }));
    const result = await searchSongsBackend({ ...baseParams, query: 'items-only', includeTotal: false });
    expect(result.items).toHaveLength(2);
    expect(result.totalCount).toBe(14);
  });

  it('builds the same first Home popular page as startup.js prefetches', () => {
    const homePopular = buildSearchQuery({
      sort: 'FavoritedTimes',
      sortOrder: 'desc',
      start: 0,
      maxResults: 24,
      discoveryOnly: true,
      compactCards: true,
      includeTotal: false,
    }).toString();
    const startupQuery = 'sort=FavoritedTimes&order=desc&start=0&maxResults=24'
      + startup.match(/'(&onlyWithPVs=[^']*)'/)?.[1];
    expect(startupQuery).toBe(homePopular);
  });
});
