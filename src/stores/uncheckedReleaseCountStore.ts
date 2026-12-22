import { create } from 'zustand';

export interface UncheckedReleaseCount {
  count: number;
  /** Every release on the first page is unchecked: show 「40+」. */
  more: boolean;
}

/**
 * The number of unchecked followed releases shown beside フォロー中. The counter that fills it
 * (services/followedReleaseCount) reads the search client and the filters, so it is loaded after
 * startup instead of joining the initial JS the nav is part of.
 */
export const useUncheckedReleaseCountStore = create<UncheckedReleaseCount>(() => ({ count: 0, more: false }));

const START_DELAY_MS = 1500;
let started = false;

export function startUncheckedReleaseCount(delayMs: number = START_DELAY_MS): void {
  if (started) return;
  started = true;
  setTimeout(() => {
    import('../services/followedReleaseCount')
      .then(module => { module.startFollowedReleaseCount(); })
      .catch(() => { started = false; });
  }, delayMs);
}

/** 「12」 or 「40+」. */
export function formatUncheckedReleaseCount({ count, more }: UncheckedReleaseCount): string {
  return more ? `${count}+` : String(count);
}
