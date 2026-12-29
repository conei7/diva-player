/**
 * Lets the frame (logo, guide and bottom-nav Home) reset the search, and a change of the filters run
 * it again, without importing searchStore, which is loaded with the pages that search instead of with
 * the initial JavaScript (DESIGN_SPEC §1-12).
 * searchStore registers both when it is created; a store that was never loaded has nothing to reset.
 */
let resetSearch: (() => void) | null = null;
let refreshSearch: (() => void) | null = null;

export function registerSearchReset(reset: () => void, refresh: () => void): void {
  resetSearch = reset;
  refreshSearch = refresh;
}

export function resetSearchIfLoaded(): void {
  resetSearch?.();
}

/** Searches again when results are shown: the filters they were found with have changed. */
export function refreshSearchIfShown(): void {
  refreshSearch?.();
}
