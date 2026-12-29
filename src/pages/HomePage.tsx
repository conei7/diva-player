import { lazy, Suspense, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useLocation, useNavigationType, useSearchParams } from 'react-router';
import { exhibitionMode } from '../components/exhibition/exhibitionMode';
import SearchResults, { type UrlArtist } from '../components/search/SearchResults';
import MusicHome from '../components/music/home/MusicHome';
import { useIsMusicLayout } from '../hooks/useMusicLayout';
import { artistSearchKey, textSearchKey, useSearchStore } from '../stores/searchStore';
import { useUiStore } from '../stores/uiStore';
import { isSearchType, type SearchType } from '../utils/routes';
import { useTranslateSourceText } from '../i18n';
import HomeFeed, { type HomeCategoryId, type HomeFeedHandle } from '../components/home/HomeFeed';

// The advanced search dialog is only needed after the user opens it.
const SearchFilters = lazy(() => import('../components/search/SearchFilters'));
const ExhibitionPanel = lazy(() => import('../components/exhibition/ExhibitionPanel'));

/** history.state marker of the entry an advanced-only search (no `q`) was applied in. */
const ADVANCED_SEARCH_ENTRY_STATE = 'divaAdvancedSearch';

function isAdvancedSearchEntry(state: unknown): boolean {
  return Boolean(state && typeof state === 'object' && (state as Record<string, unknown>)[ADVANCED_SEARCH_ENTRY_STATE]);
}

function parseUrlArtist(idParam: string | null, nameParam: string | null, roleParam: string | null): UrlArtist | null {
  if (!idParam || !/^\d+$/.test(idParam)) return null;
  const id = Number(idParam);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return { id, name: nameParam ?? '', role: roleParam || undefined };
}

/**
 * `/` is the home feed, `/?q=…&type=…` the search results and `/?artistId=…` an artist's songs.
 * The URL is the source of truth: this page keeps the search store in sync with it, so Back,
 * reload and shared links always show the same screen.
 */
export default function HomePage() {
  const t = useTranslateSourceText();
  const location = useLocation();
  const navigationType = useNavigationType();
  const [searchParams] = useSearchParams();
  const urlQuery = (searchParams.get('q') ?? '').trim();
  const typeParam = searchParams.get('type');
  const urlType: SearchType = isSearchType(typeParam) ? typeParam : 'all';
  const artistIdParam = searchParams.get('artistId');
  const artistNameParam = searchParams.get('artistName');
  const artistRoleParam = searchParams.get('artistRole');
  const urlArtist = useMemo(
    () => (urlQuery ? null : parseUrlArtist(artistIdParam, artistNameParam, artistRoleParam)),
    [artistIdParam, artistNameParam, artistRoleParam, urlQuery],
  );
  const urlKey = urlQuery
    ? textSearchKey(urlQuery, urlType)
    : urlArtist ? artistSearchKey(urlArtist.id, urlArtist.role) : null;
  const { hasSearched, searchOrigin, storeUrlKey } = useSearchStore(useShallow(state => ({
    hasSearched: state.hasSearched,
    searchOrigin: state.searchOrigin,
    storeUrlKey: state.urlSearchKey,
  })));
  const advancedSearchOpen = useUiStore(state => state.advancedSearchOpen);
  // The music layout shows Home as shelves of square cards above the same feed.
  const musicLayout = useIsMusicLayout();
  const advancedEntry = isAdvancedSearchEntry(location.state);
  // A shelf's 「すべて表示」 hands its chip to the feed below; the chip stays the feed's own state, so
  // Back restores it from the feed snapshot like any chip the user picked.
  const feedRef = useRef<HomeFeedHandle>(null);
  const showFeedCategory = useCallback((category: HomeCategoryId) => feedRef.current?.showCategory(category), []);

  const runUrlSearch = useCallback(() => {
    const store = useSearchStore.getState();
    if (urlQuery) void store.searchWithMode(urlQuery, urlType, location.key);
    else if (urlArtist) void store.searchArtistFromUrl(urlArtist.id, urlArtist.name, urlArtist.role, location.key);
    else void store.search();
  }, [location.key, urlArtist, urlQuery, urlType]);

  useEffect(() => {
    const store = useSearchStore.getState();
    if (urlKey) {
      // A new submit of the same URL (a new history entry) searches again; Back to it does not.
      const resubmitted = navigationType === 'PUSH' && store.urlSearchLocationKey !== location.key;
      if (store.urlSearchKey !== urlKey || !store.hasSearched || resubmitted) runUrlSearch();
      return;
    }
    if (!store.hasSearched) return;
    // Leaving a URL search (Back, the logo, the guide's ホーム) always returns to the feed.
    if (store.searchOrigin === 'url' || (store.searchOrigin === 'advanced' && !advancedEntry)) store.reset();
  }, [advancedEntry, location.key, navigationType, runUrlSearch, urlKey]);

  // Every new entry of this page opens at the top: a search, a type chip, an artist link, the logo
  // or ホーム (a replace with a new key when already here). The page stays mounted across them, so
  // nothing else resets the scroll. Back / forward and the first load (POP) keep their place, so
  // the feed's own restore and the browser's still apply.
  useLayoutEffect(() => {
    if (navigationType !== 'POP') window.scrollTo(0, 0);
  }, [location.key, navigationType]);

  // The dialog belongs to the home page: close it when another page is opened (not on StrictMode's re-mount).
  useEffect(() => () => {
    const base = (import.meta.env.BASE_URL ?? '/').replace(/\/+$/, '');
    if (window.location.pathname.replace(/\/+$/, '') !== base) useUiStore.getState().setAdvancedSearchOpen(false);
  }, []);

  const showResults = Boolean(urlKey)
    || (hasSearched && (searchOrigin === 'direct' || (searchOrigin === 'advanced' && advancedEntry)));
  const exhibition = !showResults && exhibitionMode(location.pathname, location.search) === 'home' && (
    <Suspense fallback={null}><ExhibitionPanel mode="home" /></Suspense>
  );

  return (
    <>
      {showResults ? (
        <SearchResults
          urlQuery={urlQuery}
          urlType={urlType}
          urlArtist={urlArtist}
          pending={Boolean(urlKey) && storeUrlKey !== urlKey}
          onRetry={runUrlSearch}
        />
      ) : (
        <>
          {/*
            Shelves above the same feed; the feed keeps its place, so switching layouts never reloads it.
            The page heading is for assistive tech only (MusicHome renders its own).
          */}
          {musicLayout ? (
            <>{exhibition}<MusicHome onShowFeedCategory={showFeedCategory} /></>
          ) : <h1 className="sr-only">{t('ホーム')}</h1>}
          <HomeFeed ref={feedRef} belowShelves={musicLayout} intro={musicLayout ? null : exhibition} />
        </>
      )}
      {advancedSearchOpen && (
        <Suspense fallback={null}>
          <SearchFilters advancedEntryState={ADVANCED_SEARCH_ENTRY_STATE} />
        </Suspense>
      )}
    </>
  );
}
