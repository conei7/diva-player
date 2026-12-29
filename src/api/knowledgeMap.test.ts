import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const answer = (platform: string, songs: unknown = [1501, 10]) => new Response(JSON.stringify({ platform, generatedAt: '', songs }));

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup(respond: (platform: string) => Response) {
  const request = vi.fn(async (url: string) => respond(new URL(url, 'http://localhost').searchParams.get('platform')!));
  vi.stubGlobal('fetch', request);
  return { request, ...await import('./knowledgeMap') };
}

it('keeps the full list of each service for 15 minutes', async () => {
  const { fetchKnowledgeMapAtlas, getCachedKnowledgeMapAtlas } = await setup(platform => answer(platform));
  expect(getCachedKnowledgeMapAtlas('youtube')).toBeNull();
  const youtube = await fetchKnowledgeMapAtlas('youtube');
  await fetchKnowledgeMapAtlas('nico');
  expect(getCachedKnowledgeMapAtlas('youtube')).toBe(youtube);
  expect(getCachedKnowledgeMapAtlas('nico')?.platform).toBe('nico');
  vi.advanceTimersByTime(15 * 60_000);
  expect(getCachedKnowledgeMapAtlas('youtube')).toBeNull();
});

it.each([
  ['a missing list', () => new Response('{}', { status: 404 })],
  ['an error', () => new Response('{}', { status: 503 })],
  ['an answer for the other service', () => answer('nico')],
])('does not keep %s', async (_name, respond) => {
  const { fetchKnowledgeMapAtlas, getCachedKnowledgeMapAtlas } = await setup(respond);
  await fetchKnowledgeMapAtlas('youtube').catch(() => null);
  expect(getCachedKnowledgeMapAtlas('youtube')).toBeNull();
});
