import { useEffect, useState } from 'react';

/**
 * Rows drawn at first and added each time the end of the list comes near. Not under 300: that many
 * songs can come from the loaded history at once, and going back to a list drawn at once returns to
 * where it was.
 */
export const LIST_ROW_STEP = 300;

/**
 * How many rows of a long list to draw: drawing thousands of song rows at once freezes the page.
 * Put an element with `sentinelRef` after the last drawn row while `hasMore`. Another `resetKey`
 * (search text, order…) starts again with the first rows. Only drawing is limited: counts, playing
 * and selecting keep using the whole list.
 */
export function useGrowingList(total: number, resetKey: string) {
  const [grown, setGrown] = useState({ resetKey, limit: LIST_ROW_STEP });
  const [sentinel, sentinelRef] = useState<HTMLElement | null>(null);
  const limit = grown.resetKey === resetKey ? grown.limit : LIST_ROW_STEP;
  const hasMore = limit < total;

  // Observed again after each step, so a sentinel that is still near loads the next one.
  useEffect(() => {
    if (!sentinel) return;
    const observer = new IntersectionObserver(items => {
      if (items.some(item => item.isIntersecting)) setGrown({ resetKey, limit: limit + LIST_ROW_STEP });
    }, { rootMargin: '800px 0px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [limit, resetKey, sentinel]);

  return { limit, hasMore, sentinelRef };
}
