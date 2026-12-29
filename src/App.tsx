import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLatest } from './hooks/useLatest';
import { BrowserRouter, Navigate, Routes, Route, useLocation, useNavigationType } from 'react-router';
import Layout from './components/layout/Layout';
import KeyboardShortcuts from './components/player/KeyboardShortcuts';
import GlobalPlayer from './components/player/GlobalPlayer';
import { getRewoundProgress, usePlayerStore } from './stores/playerStore';
import { useHistoryStore } from './stores/historyStore';
import { useProgressStore } from './stores/progressStore';
import { useImplicitFeedbackStore } from './stores/implicitFeedbackStore';
import { useAutoPlaySessionStore } from './stores/autoPlaySessionStore';
import { getProducerIds } from './utils/recommendationScoring';
import { useAutoQueueDecisionStore } from './stores/autoQueueDecisionStore';
import { useAutoQueueBanditStore } from './stores/autoQueueBanditStore';
import AppErrorBoundary from './components/AppErrorBoundary';
import NotFoundPage from './components/layout/NotFoundPage';
import { DeferredBoundary } from './components/layout/RouteErrorBoundary';
import ToastHost from './components/ui/ToastHost';
import ConfirmHost from './components/ui/ConfirmHost';
import {
  formatDocumentTitle,
  pageDocumentTitle,
  watchLoadingDocumentTitle,
  watchUnavailableDocumentTitle,
} from './utils/documentTitle';
import { shouldRecordPlayback } from './utils/playbackHistory';
import { isWatchPath } from './utils/routes';
import { useLanguageStore } from './stores/languageStore';
import { loadRoute } from './routes/routeLoaders';
import type { WatchPageDocumentTitleState } from './pages/WatchPage';
import { useTranslateSourceText } from './i18n';
import { useNavLabels } from './components/layout/navHooks';
import type { NavId } from './components/layout/navItems';

/** Pages whose tab title is their guide label. */
const PAGE_TITLE_NAV_IDS: Readonly<Record<string, NavId>> = {
  '/history': 'history',
  '/favorites': 'ratings',
  '/favorite-producers': 'favoriteProducers',
  '/playlists': 'playlists',
  '/reports': 'reports',
  '/chorus-highlights': 'chorus',
  '/knowledge-map': 'knowledgeMap',
  '/sound-map': 'soundMap',
  '/settings/hidden-songs': 'hiddenSongs',
};

// Page chunks are shared with the guide's hover preloading (routes/routeLoaders.ts), which also
// starts the entry page's download while App is being evaluated.
const HomePage = lazy(() => loadRoute('home'));
const WatchPage = lazy(() => loadRoute('watch'));
const PlaylistPage = lazy(() => loadRoute('playlists'));
const HistoryPage = lazy(() => loadRoute('history'));
const FavoritesPage = lazy(() => loadRoute('favorites'));
const FavoriteProducersPage = lazy(() => loadRoute('favoriteProducers'));
const ReportsPage = lazy(() => loadRoute('reports'));
const HiddenSongsPage = lazy(() => loadRoute('hiddenSongs'));
const ChorusHighlightsPage = lazy(() => loadRoute('chorusHighlights'));
const KnowledgeMapPage = lazy(() => loadRoute('knowledgeMap'));
const SoundMapPage = lazy(() => loadRoute('soundMap'));
const AboutPage = lazy(() => loadRoute('about'));
// Not needed for the first paint: loaded right after it, outside the initial JavaScript (§1-12).
const AutoQueueRunner = lazy(() => import('./components/player/AutoQueueRunner'));
const MediaSession = lazy(() => import('./components/player/MediaSession'));
const FloatingPlayerHost = lazy(() => import('./components/player/FloatingPlayerHost'));

/**
 * Home's URL searches and artist song lists get their own tab title, so the browser history tells
 * them apart (the same name as the results' heading). The feed keeps the default title.
 */
function homeTitleName(search: string, t: ReturnType<typeof useTranslateSourceText>): string | undefined {
  const params = new URLSearchParams(search);
  const query = params.get('q')?.trim();
  if (query) return t('「{query}」の検索結果', { query });
  const artistName = params.get('artistName')?.trim();
  return artistName && /^\d+$/.test(params.get('artistId') ?? '') ? artistName : undefined;
}

/** The old song page URL: /playing?v=… → /watch?v=… (replace, so Back skips it). */
function LegacyPlayingRedirect() {
  const { search } = useLocation();
  return <Navigate to={{ pathname: '/watch', search }} replace />;
}

/**
 * App - ルートコンポーネント
 *
 * BrowserRouter + Layout でSPA構成を実現。
 * GlobalPlayer はルートの外に常駐させ、ページを移っても再生が途切れない。
 */

/** Listening history and implicit feedback of each playback (exported for its tests). */
export function PlayerTracker() {
  const currentSong = usePlayerStore(s => s.currentSong);
  const currentPlaybackSource = usePlayerStore(s => s.currentPlaybackSource);
  const currentPlaybackSequence = usePlayerStore(s => s.playbackSequence);
  const undoableCloseSequence = usePlayerStore(s => s.undoableCloseSequence);
  const progress = useProgressStore(s => s.progress);
  const duration = useProgressStore(s => s.duration);

  const addToHistory = useHistoryStore(s => s.addToHistory);
  const finalizeHistoryEntry = useHistoryStore(s => s.finalizeHistoryEntry);
  const historyHydrated = useHistoryStore(s => s.hasHydrated);

  // 再生完了率トラッキング
  const prevSongRef = useRef<{
    id: number;
    producerIds: number[];
    progress: number;
    duration: number;
    source: 'manual' | 'auto' | 'discovery';
    playbackSequence: number;
  } | null>(null);
  const finalizedPlaybackSequenceRef = useRef<number | null>(null);
  const progressRef = useLatest(progress);
  const durationRef = useLatest(duration);

  const finalizePreviousPlayback = (previous: NonNullable<typeof prevSongRef.current>) => {
    if (finalizedPlaybackSequenceRef.current === previous.playbackSequence) return;
    finalizedPlaybackSequenceRef.current = previous.playbackSequence;
    // 前の曲 restarts the song within the same playback: what was heard before it still counts.
    const heard = Math.max(previous.progress, getRewoundProgress(previous.playbackSequence));
    finalizeHistoryEntry(previous.id, heard, previous.duration, previous.playbackSequence);
    useImplicitFeedbackStore.getState().recordPlayback(
      previous.id,
      heard,
      previous.duration,
      previous.source,
    );
    if (previous.source === 'auto' && previous.duration > 0 && heard >= 8) {
      const completionRate = Math.max(0, Math.min(1, heard / previous.duration));
      const outcome = heard < 30 || completionRate < 0.2
        ? 'skip'
        : completionRate >= 0.7 ? 'complete' : 'neutral';
      // The close of a play still waiting for its 元に戻す ended that play's session: a session
      // started since (another song played meanwhile) is not its.
      if (previous.playbackSequence !== usePlayerStore.getState().undoableCloseSequence) {
        useAutoPlaySessionStore.getState().recordAutoPlaybackOutcome(outcome);
        if (outcome === 'skip') {
          useAutoPlaySessionStore.getState().recordSongRejected(previous.id, previous.producerIds);
        }
      }
      const decision = useAutoQueueDecisionStore.getState().getLatestDecisionForSong(previous.id);
      if (decision) useAutoQueueBanditStore.getState().recordOutcome(decision.strategyArm, outcome);
    }
  };

  // 視聴履歴 + 暗黙的フィードバック
  useEffect(() => {
    if (!currentSong) {
      // An undoable close waits for its 元に戻す to go (below): undone, the same play goes on.
      if (prevSongRef.current && prevSongRef.current.playbackSequence !== undoableCloseSequence) {
        finalizePreviousPlayback(prevSongRef.current);
      }
      useProgressStore.getState().resetProgress();
      return;
    }

    if (!historyHydrated) return;

    // The persisted player queue is restored with sequence 0. It represents
    // the previous session, so do not append the same song again on app boot.
    // Waiting for hydration also prevents a race where the history snapshot
    // is still empty and the duplicate check cannot see the previous event.
    const recordPlayback = shouldRecordPlayback(
      historyHydrated,
      true,
      currentPlaybackSequence,
    );

    // 前の曲の再生完了率を送信
    if (
      prevSongRef.current
      && (
        prevSongRef.current.id !== currentSong.id
        || prevSongRef.current.playbackSequence !== currentPlaybackSequence
      )
    ) {
      finalizePreviousPlayback(prevSongRef.current);
    }

    prevSongRef.current = {
      id: currentSong.id,
      producerIds: getProducerIds(currentSong),
      progress: progressRef.current,
      duration: durationRef.current,
      source: currentPlaybackSource,
      playbackSequence: currentPlaybackSequence,
    };

    if (recordPlayback) {
      addToHistory(currentSong, currentPlaybackSource, currentPlaybackSequence);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSong?.id, currentPlaybackSequence, historyHydrated]);

  // The undo window of a close ended without 元に戻す: the closed play counts now. (Another song
  // started meanwhile has already finalized it above; pagehide finalizes it too.)
  useEffect(() => {
    if (undoableCloseSequence === null && !usePlayerStore.getState().currentSong && prevSongRef.current) {
      finalizePreviousPlayback(prevSongRef.current);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [undoableCloseSequence]);

  // progress/duration を prevSongRef に反映
  useEffect(() => {
    if (prevSongRef.current && currentSong && prevSongRef.current.id === currentSong.id) {
      const { isPlaying, seekTarget } = usePlayerStore.getState();
      prevSongRef.current = {
        id: currentSong.id,
        producerIds: prevSongRef.current.producerIds,
        // A paused 元に戻す only cues the video: until 再生 applies its seek, the play is at the
        // seek target, not at the 0 the embed shows meanwhile.
        progress: !isPlaying && seekTarget !== null ? seekTarget : progress,
        duration,
        source: currentPlaybackSource,
        playbackSequence: prevSongRef.current.playbackSequence,
      };
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress, duration]);

  useEffect(() => {
    const finalizeOnPageHide = () => {
      const previous = prevSongRef.current;
      if (!previous) return;
      finalizePreviousPlayback(previous);
      // A close waiting for its 元に戻す is counted now, so an undo after a bfcache return
      // starts a new play instead of going on with this finalized one.
      const player = usePlayerStore.getState();
      if (!player.currentSong && player.undoableCloseSequence === previous.playbackSequence) {
        usePlayerStore.setState({ undoableCloseSequence: null });
      }
    };
    window.addEventListener('pagehide', finalizeOnPageHide);
    return () => window.removeEventListener('pagehide', finalizeOnPageHide);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return null;
}

function AppContent() {
  const t = useTranslateSourceText();
  const navLabels = useNavLabels().full;
  const currentSong = usePlayerStore(s => s.currentSong);
  const language = useLanguageStore(s => s.language);
  const location = useLocation();
  const navigationType = useNavigationType();
  const isWatchRoute = isWatchPath(location.pathname);
  const parsedRequestedSongId = isWatchRoute
    ? Number(new URLSearchParams(location.search).get('v'))
    : Number.NaN;
  const requestedSongId = Number.isSafeInteger(parsedRequestedSongId) && parsedRequestedSongId > 0
    ? parsedRequestedSongId
    : null;
  const [watchTitleState, setWatchTitleState] = useState<WatchPageDocumentTitleState | null>(null);
  const reportWatchTitleState = useCallback((state: WatchPageDocumentTitleState) => {
    setWatchTitleState(state);
  }, []);

  // Another page opens at the top. Back / forward and the first load (POP) belong to the browser, and
  // address changes within a page (filters, tabs, the sound map) keep their place.
  useLayoutEffect(() => {
    if (navigationType !== 'POP') window.scrollTo(0, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname]);

  useEffect(() => {
    if (isWatchRoute && requestedSongId) {
      const state = watchTitleState?.songId === requestedSongId ? watchTitleState : null;
      if (state?.status === 'error') {
        document.title = watchUnavailableDocumentTitle(language);
      } else {
        // Use the same song's cached title while WatchPage refreshes its metadata.
        const song = state?.status === 'loaded' ? state.song
          : currentSong?.id === requestedSongId ? currentSong : null;
        document.title = song ? formatDocumentTitle(song, language) : watchLoadingDocumentTitle(language);
      }
      return;
    }

    const path = location.pathname.replace(/\/+$/, '') || '/';
    const navId = PAGE_TITLE_NAV_IDS[path];
    const name = navId ? navLabels[navId]
      : path === '/about' ? t('このサイトについて')
        : path === '/' ? homeTitleName(location.search, t) : undefined;
    document.title = pageDocumentTitle(name, language);
  }, [currentSong, isWatchRoute, language, location.pathname, location.search, navLabels, requestedSongId, t, watchTitleState]);

  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  return (
    <>
      <PlayerTracker />
      <DeferredBoundary>
        <Suspense fallback={null}>
          <AutoQueueRunner />
          <MediaSession />
          <FloatingPlayerHost />
        </Suspense>
      </DeferredBoundary>
      <KeyboardShortcuts />
      {/* Keep the playback iframe outside route rendering and lazy-page suspension. */}
      <GlobalPlayer />
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<HomePage />} />
          <Route path="/watch" element={<WatchPage onDocumentTitleStateChange={reportWatchTitleState} />} />
          <Route path="/history" element={<HistoryPage />} />
          <Route path="/favorites" element={<FavoritesPage />} />
          <Route path="/favorite-producers" element={<FavoriteProducersPage />} />
          <Route path="/playlists" element={<PlaylistPage />} />
          <Route path="/reports" element={<ReportsPage />} />
          <Route path="/chorus-highlights" element={<ChorusHighlightsPage />} />
          <Route path="/knowledge-map" element={<KnowledgeMapPage />} />
          <Route path="/sound-map" element={<SoundMapPage />} />
          <Route path="/settings/hidden-songs" element={<HiddenSongsPage />} />
          <Route path="/about" element={<AboutPage />} />
          {/* 旧ルートの互換性 */}
          <Route path="/playing" element={<LegacyPlayingRedirect />} />
          {/* Old links and typos: keep the frame and say so instead of an empty screen. */}
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
      {/* After <Routes> so the toast live region comes after <main> in the DOM. */}
      <ToastHost />
      <ConfirmHost />
    </>
  );
}

export default function App() {
  return (
    <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, '')}>
      <AppErrorBoundary>
        <AppContent />
      </AppErrorBoundary>
    </BrowserRouter>
  );
}
