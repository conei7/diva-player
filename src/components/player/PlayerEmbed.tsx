import { loadYouTubeAPI } from '../../services/youtubeIframeApi';
/// <reference types="@types/youtube" />
import { Component, lazy, Suspense, useEffect, useRef, useCallback, useLayoutEffect, useState } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { usePlayerStore } from '../../stores/playerStore';
import { useProgressStore } from '../../stores/progressStore';
import {
  getPlaybackOwnership,
  PLAYBACK_OWNER_HEARTBEAT_MS,
  shouldAcceptPlayerPlayingEvent,
} from '../../services/playbackOwnership';
import {
  createPlaybackAttemptController,
  isEventForDesiredYouTubePV,
  type PlaybackAttemptToken,
} from '../../services/playbackAttempt';
import { usePlaybackWakeRecovery } from '../../hooks/usePlaybackWakeRecovery';
import {
  buildNicoEmbedUrl,
  createNicoMuteMessage,
  createNicoPlaybackMessage,
  createNicoProgressTracker,
  createNicoSeekMessage,
  createNicoVolumeMessage,
  createNicoVolumeReportGate,
  parseNicoPlayerMessage,
} from '../../services/nicoPlayerSync';
import { getPlaybackRecoveryCheckDelayMs, hasReachedPlaybackEnd } from '../../services/playbackEndRecovery';
import { getSafeWakePosition, PLAYBACK_WAKE_GAP_MS, shouldRecoverYouTubePause,
  type PlaybackWakeSignal } from '../../services/playbackWakeRecovery';
import { useTranslateSourceText } from '../../i18n';
import { isPlayablePV } from '../../utils/playablePV';
import { isVolumeHeldByMute } from './playerMute';

/**
 * PlayerEmbed - YouTube / ニコニコ / SoundCloud / Bilibili 埋め込みプレイヤー
 *
 * 選択されたPVのサービスに応じて適切なiframeを表示。
 * YouTube: IFrame Player API を使用して再生制御。
 * ニコニコ: connector protocolで再生状態・音量・進捗を同期。
 * SoundCloud: Widget APIで再生状態・音量・進捗を同期。
 * Bilibili: 公式iframeとネイティブ操作を使用。
 * 音量の報告（YouTube のポーリング・ニコニコのメッセージ）は、M のミュート中とその直後は反映しない（playerMute.ts）。
 */

// SoundCloud and Bilibili videos are rare: their players are downloaded only when one of them is
// chosen, outside the initial JavaScript (DESIGN_SPEC §1-12). YouTube and Niconico stay here.
const SoundCloudEmbed = lazy(() => import('./SoundCloudEmbed'));
const BilibiliEmbed = lazy(() => import('./BilibiliEmbed'));

/** The black frame shown while the SoundCloud / Bilibili player downloads, or when it could not. */
const LAZY_EMBED_FALLBACK = <div className="h-full w-full bg-black" />;

/** Recorded in playerStore.error when that player could not be downloaded. Internal text (never shown). */
const LAZY_EMBED_FAILED = '動画プレイヤーを読み込めませんでした';
let lazyEmbedFailures = 0;

/**
 * A SoundCloud / Bilibili player that could not be downloaded (offline, a new deploy) or that broke
 * counts as a failed video, so GlobalPlayer's failure toast says what happened. The first failure
 * moves on like any failed video; later ones only pause, so a queue of such songs cannot spin.
 */
class LazyEmbedBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error('DIVA Player embedded player failed', error, errorInfo);
    const player = usePlayerStore.getState();
    player.setError(LAZY_EMBED_FAILED);
    lazyEmbedFailures += 1;
    if (lazyEmbedFailures === 1) player.tryNextPV();
    else player.pause();
  }

  render() {
    return this.state.failed ? LAZY_EMBED_FALLBACK : this.props.children;
  }
}

/**
 * Recorded in playerStore.error before a failed Niconico PV hands over to tryNextPV, like the other
 * embeds do, so GlobalPlayer can tell the user what happened. Internal text (never shown).
 */
const NICO_PLAYBACK_FAILED = 'ニコニコ動画の再生を開始できませんでした';

/**
 * NicoEmbed - ニコニコ動画専用コンポーネント
 *
 * embed.nicovideo.jp の postMessage API でプログレス同期を試み、
 * 失敗した場合はタイマーベースのフォールバックで経過時間を推定する。
 */
function NicoEmbed({ pvId, playbackSequence, name, duration: songDuration, isPlaying }: { pvId: string; playbackSequence: number; name?: string; duration?: number; isPlaying: boolean }) {
  const { volume, setVolume, setIsPlaying, next, markPVHealthy, setError } = usePlayerStore();
  const tryNextPV = useCallback(() => {
    setError(NICO_PLAYBACK_FAILED);
    usePlayerStore.getState().tryNextPV();
  }, [setError]);
  const markCurrentPVHealthy = useCallback(() => {
    const pv = usePlayerStore.getState().currentPV;
    if (pv) markPVHealthy(pv);
  }, [markPVHealthy]);
  const setProgress = useProgressStore(s => s.setProgress);
  const setDuration = useProgressStore(s => s.setDuration);
  const seekTarget = usePlayerStore(s => s.seekTarget);
  const clearSeekTarget = usePlayerStore(s => s.clearSeekTarget);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const iframeReadyRef = useRef(false);
  // Fixed for the life of the embed: its URL and every message carry it.
  const [playerId] = useState(() => `diva-player-${pvId}-${Date.now().toString(36)}`);
  const requestedPlayingRef = useRef(isPlaying);
  const autoplayMutedRef = useRef(isPlaying && !navigator.userActivation?.hasBeenActive);
  const startedRef = useRef(false);
  const confirmedPlayingRef = useRef(false);
  const pauseRequestedAtRef = useRef<number | null>(null);
  const embedUrl = buildNicoEmbedUrl(pvId, playerId);
  const NICO_ORIGIN = 'https://embed.nicovideo.jp';

  const timerRef = useRef<number | null>(null);
  const volumeRetryRef = useRef<number | null>(null);
  const playTimerRef = useRef<number | null>(null);
  const attemptControllerRef = useRef(createPlaybackAttemptController());
  const attemptTokenRef = useRef<PlaybackAttemptToken | null>(null);
  const trackerRef = useRef(createNicoProgressTracker());
  const volumeReportsRef = useRef(createNicoVolumeReportGate());
  const durationRef = useRef(songDuration);
  const advancedRef = useRef(false);
  // The parent keys this component by the selected playback sequence. Use the
  // matching render snapshot here so a store update racing the initial render
  // cannot bind this iframe to a newer sequence and reject its own messages.
  const selectionSequence = useRef(playbackSequence);
  const isCurrentSelection = useCallback(() => {
    const state = usePlayerStore.getState();
    return state.currentPV?.service === 'NicoNicoDouga' && state.currentPV.pvId === pvId
      && state.playbackSequence === selectionSequence.current;
  }, [pvId]);
  const wantsPlayback = useCallback(() => isCurrentSelection()
    && usePlayerStore.getState().isPlaying
    && (document.visibilityState === 'visible' || confirmedPlayingRef.current)
    && getPlaybackOwnership().getState() !== 'remote', [isCurrentSelection]);

  const applySeek = useCallback((target: number) => {
    if (!iframeReadyRef.current || !iframeRef.current?.contentWindow) return false;
    iframeRef.current.contentWindow.postMessage(
      createNicoSeekMessage(playerId, target),
      NICO_ORIGIN,
    );
    trackerRef.current.confirm(target);
    setProgress(target);
    clearSeekTarget();
    return true;
  }, [clearSeekTarget, playerId, setProgress]);

  const sendVolume = useCallback(() => {
    volumeReportsRef.current.sent(volume);
    iframeRef.current?.contentWindow?.postMessage(
      createNicoVolumeMessage(playerId, volume),
      NICO_ORIGIN,
    );
  }, [playerId, volume]);

  // A report taken here is sent back by the volume effect below, so a stale one
  // must not get through: see createNicoVolumeReportGate.
  const applyReportedVolume = useCallback((reported: number) => {
    if (!volumeReportsRef.current.accepts(reported)) return;
    if (usePlayerStore.getState().volume !== reported && !isVolumeHeldByMute()) setVolume(reported);
  }, [setVolume]);

  const sendPlaybackState = useCallback((playing: boolean) => {
    iframeRef.current?.contentWindow?.postMessage(
      createNicoPlaybackMessage(playerId, playing),
      NICO_ORIGIN,
    );
  }, [playerId]);

  const sendMuted = useCallback((muted: boolean) => {
    iframeRef.current?.contentWindow?.postMessage(
      createNicoMuteMessage(playerId, muted),
      NICO_ORIGIN,
    );
  }, [playerId]);

  const prepareAndSendPlaybackState = useCallback((playing: boolean) => {
    if (playing && wantsPlayback()) {
      if (navigator.userActivation?.hasBeenActive) autoplayMutedRef.current = false;
      sendMuted(autoplayMutedRef.current);
      sendPlaybackState(true);
    } else {
      sendPlaybackState(false);
    }
  }, [sendMuted, sendPlaybackState, wantsPlayback]);

  const clearPlaybackRetry = useCallback(() => {
    if (playTimerRef.current === null) return;
    window.clearTimeout(playTimerRef.current);
    playTimerRef.current = null;
  }, []);

  const cancelPlaybackAttempt = useCallback(() => {
    attemptControllerRef.current.cancel();
    attemptTokenRef.current = null;
  }, []);

  const ensurePlaybackAttempt = useCallback(() => {
    if (!wantsPlayback() || startedRef.current || attemptTokenRef.current) return;
    attemptTokenRef.current = attemptControllerRef.current.start(pvId, () => {
      attemptTokenRef.current = null;
      if (wantsPlayback()) tryNextPV();
    });
  }, [pvId, tryNextPV, wantsPlayback]);

  const completePlaybackAttempt = useCallback(() => {
    startedRef.current = true;
    const attempt = attemptTokenRef.current;
    if (!attempt) return;
    attemptControllerRef.current.complete(attempt);
    attemptTokenRef.current = null;
  }, []);

  const schedulePlaybackRetry = useCallback((initialDelayMs = 750) => {
    clearPlaybackRetry();
    if (!wantsPlayback() || confirmedPlayingRef.current || !iframeReadyRef.current) return;
    const retry = () => {
      playTimerRef.current = null;
      if (!wantsPlayback() || confirmedPlayingRef.current || !iframeReadyRef.current) return;
      prepareAndSendPlaybackState(true);
      ensurePlaybackAttempt();
      playTimerRef.current = window.setTimeout(retry, 1_000);
    };
    playTimerRef.current = window.setTimeout(retry, initialDelayMs);
  }, [clearPlaybackRetry, ensurePlaybackAttempt, prepareAndSendPlaybackState, wantsPlayback]);

  const scheduleVolumeSync = useCallback(() => {
    sendVolume();
    if (volumeRetryRef.current !== null) window.clearTimeout(volumeRetryRef.current);
    volumeRetryRef.current = window.setTimeout(() => {
      volumeRetryRef.current = null;
      sendVolume();
    }, 500);
  }, [sendVolume]);

  const stopTimer = useCallback(() => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
  }, []);

  const advanceOnce = useCallback(() => {
    if (advancedRef.current || !wantsPlayback()) return;
    advancedRef.current = true;
    trackerRef.current.setPlaying(false);
    stopTimer();
    next();
  }, [next, stopTimer, wantsPlayback]);

  const startTimer = useCallback(() => {
    stopTimer();
    trackerRef.current.setPlaying(true);
    timerRef.current = window.setInterval(() => {
      if (!wantsPlayback()) {
        trackerRef.current.setPlaying(false);
        stopTimer();
        return;
      }
      const current = trackerRef.current.current();
      setProgress(current);
      if (hasReachedPlaybackEnd(current, durationRef.current ?? 0)) advanceOnce();
    }, 500);
  }, [advanceOnce, setProgress, stopTimer, wantsPlayback]);

  // マウント時に進捗と再生要求を初期化する。
  useEffect(() => {
    setProgress(0);
    advancedRef.current = false;
    durationRef.current = songDuration;
    trackerRef.current.reset();
    trackerRef.current.setDuration(songDuration);
    if (songDuration && songDuration > 0) setDuration(songDuration);
    ensurePlaybackAttempt();
    return () => {
      iframeReadyRef.current = false;
      stopTimer();
      cancelPlaybackAttempt();
      if (volumeRetryRef.current !== null) window.clearTimeout(volumeRetryRef.current);
      clearPlaybackRetry();
      volumeRetryRef.current = null;
      sendPlaybackState(false);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pvId]);

  // iframeロード後に現在のconnector protocolで再生状態を同期する。
  // loadCompleteが後から届く場合にもmessage handler側で再送する。
  const handleIframeLoad = useCallback(() => {
    iframeReadyRef.current = true;
    if (songDuration && songDuration > 0) setDuration(songDuration);
    scheduleVolumeSync();
    prepareAndSendPlaybackState(requestedPlayingRef.current);
    ensurePlaybackAttempt();
    schedulePlaybackRetry();
    const pendingSeek = usePlayerStore.getState().seekTarget;
    if (pendingSeek !== null) applySeek(pendingSeek);
  }, [applySeek, ensurePlaybackAttempt, prepareAndSendPlaybackState, schedulePlaybackRetry, scheduleVolumeSync, setDuration, songDuration]);

  useEffect(() => {
    const wasRequestedPlaying = requestedPlayingRef.current;
    requestedPlayingRef.current = isPlaying;
    prepareAndSendPlaybackState(isPlaying);
    if (isPlaying) {
      ensurePlaybackAttempt();
      schedulePlaybackRetry();
    } else {
      confirmedPlayingRef.current = false;
      if (wasRequestedPlaying) pauseRequestedAtRef.current = performance.now();
      trackerRef.current.setPlaying(false);
      stopTimer();
      clearPlaybackRetry();
      cancelPlaybackAttempt();
    }
  }, [cancelPlaybackAttempt, clearPlaybackRetry, ensurePlaybackAttempt, isPlaying, prepareAndSendPlaybackState, schedulePlaybackRetry, stopTimer]);

  // A request that has not started yet must not outlive a tab switch. Already
  // confirmed Nico playback may continue in the background, but a pending
  // iframe load/retry is canceled and remains paused when the tab returns.
  useEffect(() => {
    const cancelPendingHiddenStart = () => {
      if (document.visibilityState === 'visible' || confirmedPlayingRef.current
        || !isCurrentSelection() || !usePlayerStore.getState().isPlaying) return;
      requestedPlayingRef.current = false;
      sendPlaybackState(false);
      trackerRef.current.setPlaying(false);
      stopTimer();
      clearPlaybackRetry();
      cancelPlaybackAttempt();
      setIsPlaying(false);
    };
    document.addEventListener('visibilitychange', cancelPendingHiddenStart);
    window.addEventListener('pagehide', cancelPendingHiddenStart);
    cancelPendingHiddenStart();
    return () => {
      document.removeEventListener('visibilitychange', cancelPendingHiddenStart);
      window.removeEventListener('pagehide', cancelPendingHiddenStart);
    };
  }, [cancelPlaybackAttempt, clearPlaybackRetry, isCurrentSelection, sendPlaybackState, setIsPlaying, stopTimer]);

  useEffect(() => {
    if (seekTarget !== null) applySeek(seekTarget);
  }, [applySeek, seekTarget]);

  // ニコニコからのpostMessageを受信
  useEffect(() => {
    const handler = (e: MessageEvent) => {
      // 許可originと、このコンポーネントが作ったiframeの両方を確認する。
      if (e.origin !== NICO_ORIGIN || e.source !== iframeRef.current?.contentWindow || !isCurrentSelection()) return;
      const message = parseNicoPlayerMessage(e.data);
      if (!message) return;
      switch (message.type) {
        case 'ready': {
          if (message.duration) {
            durationRef.current = message.duration;
            trackerRef.current.setDuration(message.duration);
            setDuration(message.duration);
          }
          scheduleVolumeSync();
          prepareAndSendPlaybackState(requestedPlayingRef.current);
          ensurePlaybackAttempt();
          schedulePlaybackRetry();
          break;
        }
        case 'progress': {
          if (message.volume !== undefined) applyReportedVolume(message.volume);
          // App seeks already update the tracker in applySeek. Delayed playback
          // telemetry after a pause must not move the resume position to the end.
          if (!wantsPlayback()) break;
          const confirmsPlayback = wantsPlayback() && message.seconds > 0 && attemptTokenRef.current !== null;
          trackerRef.current.confirm(message.seconds);
          const current = trackerRef.current.current();
          setProgress(current);
          if (confirmsPlayback) {
            confirmedPlayingRef.current = true;
            clearPlaybackRetry();
            markCurrentPVHealthy();
            completePlaybackAttempt();
            if (autoplayMutedRef.current && navigator.userActivation?.hasBeenActive) {
              autoplayMutedRef.current = false;
              sendMuted(false);
              scheduleVolumeSync();
            }
            startTimer();
          }
          if (hasReachedPlaybackEnd(current, durationRef.current ?? 0)) advanceOnce();
          break;
        }
        case 'volume':
          applyReportedVolume(message.volume);
          break;
        case 'playing':
          // A late iframe event must not undo an app pause or a remote claim.
          // Native controls may start playback only in a visible, focused iframe.
          if (!wantsPlayback() && (document.hidden
            || document.activeElement !== iframeRef.current
            || navigator.userActivation?.isActive !== true
            || (pauseRequestedAtRef.current !== null && performance.now() - pauseRequestedAtRef.current < 1_000))) {
            sendPlaybackState(false);
            break;
          }
          pauseRequestedAtRef.current = null;
          confirmedPlayingRef.current = true;
          if (!usePlayerStore.getState().isPlaying) {
            getPlaybackOwnership().claim(usePlayerStore.getState().currentSong?.id ?? null);
          }
          clearPlaybackRetry();
          markCurrentPVHealthy();
          completePlaybackAttempt();
          requestedPlayingRef.current = true;
          setIsPlaying(true);
          if (autoplayMutedRef.current && navigator.userActivation?.hasBeenActive) {
            autoplayMutedRef.current = false;
            sendMuted(false);
            scheduleVolumeSync();
          }
          startTimer();
          break;
        case 'paused':
          confirmedPlayingRef.current = false;
          trackerRef.current.setPlaying(false);
          setProgress(trackerRef.current.current());
          stopTimer();
          if (wantsPlayback() && !startedRef.current) {
            schedulePlaybackRetry(500);
            break;
          }
          requestedPlayingRef.current = false;
          clearPlaybackRetry();
          cancelPlaybackAttempt();
          setIsPlaying(false);
          break;
        case 'ended':
          // Some unavailable/error pages report an end event without ever
          // starting. Treat that as a failed PV so tryNextPV can select another
          // video for this song before the queue advances.
          if (wantsPlayback() && !startedRef.current) {
            clearPlaybackRetry();
            cancelPlaybackAttempt();
            tryNextPV();
            break;
          }
          advanceOnce();
          break;
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [advanceOnce, applyReportedVolume, cancelPlaybackAttempt, clearPlaybackRetry, completePlaybackAttempt, ensurePlaybackAttempt, isCurrentSelection, markCurrentPVHealthy, prepareAndSendPlaybackState, schedulePlaybackRetry, scheduleVolumeSync, sendMuted, sendPlaybackState, setProgress, setDuration, setIsPlaying, startTimer, stopTimer, tryNextPV, wantsPlayback]);

  useEffect(() => {
    const restoreAutoplayAudio = () => {
      if (!autoplayMutedRef.current || !usePlayerStore.getState().isPlaying) return;
      autoplayMutedRef.current = false;
      sendMuted(false);
      scheduleVolumeSync();
    };
    window.addEventListener('pointerdown', restoreAutoplayAudio, { capture: true });
    window.addEventListener('keydown', restoreAutoplayAudio, { capture: true });
    return () => {
      window.removeEventListener('pointerdown', restoreAutoplayAudio, { capture: true });
      window.removeEventListener('keydown', restoreAutoplayAudio, { capture: true });
    };
  }, [scheduleVolumeSync, sendMuted]);

  // ボリューム同期。iframeロード前に送ったメッセージを補うため遅延再送する。
  useEffect(() => {
    scheduleVolumeSync();
  }, [scheduleVolumeSync]);

  return (
    <iframe
      ref={iframeRef}
      src={embedUrl}
      title={name || pvId}
      className="w-full h-full"
      allow="autoplay; fullscreen"
      allowFullScreen
      style={{ border: 'none' }}
      onLoad={handleIframeLoad}
    />
  );
}


/**
 * Seconds a new YouTube player gets to report onReady. Its page may take long on a slow connection,
 * but once the iframe has loaded (an offline error page loads too) the player answers soon or never.
 */
const YOUTUBE_PAGE_LOAD_SECONDS = 90;
const YOUTUBE_READY_SECONDS = 20;

export default function PlayerEmbed() {
  const t = useTranslateSourceText();
  const { currentSong, currentPV, playbackSequence, isPlaying, volume, seekTarget, clearSeekTarget, setIsPlaying, setError, setVolume, tryNextPV, markPVHealthy } = usePlayerStore();
  const setProgress = useProgressStore(s => s.setProgress);
  const setDuration = useProgressStore(s => s.setDuration);
  const ytPlayerRef = useRef<YT.Player | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const progressTimerRef = useRef<number | null>(null);
  const volumeSyncTimerRef = useRef<number | null>(null);
  const endRecoveryTimerRef = useRef<number | null>(null);
  const advancedPVRef = useRef<string | null>(null);
  const attemptControllerRef = useRef(createPlaybackAttemptController());
  const youtubeReadyRef = useRef(false);
  /** Creates the YouTube player when it does not exist (its API or its page could not be loaded). */
  const ensureYouTubePlayerRef = useRef<() => void>(() => undefined);
  const youtubeDesiredVideoRef = useRef<{
    pvId: string;
    songId: number | null;
    playbackSequence: number;
    attempt: PlaybackAttemptToken | null;
    loaded: boolean;
    started: boolean;
  } | null>(null);
  const volumeRef = useRef(volume);
  const youtubeAutoplayMutedRef = useRef(false);
  const youtubePauseRequestedAtRef = useRef<number | null>(null);
  const youtubeLastWakeAtRef = useRef<number | null>(null);
  const ownershipRef = useRef<ReturnType<typeof getPlaybackOwnership> | null>(null);
  const isActiveYouTubePlayer = useCallback((player: YT.Player) => {
    const state = usePlayerStore.getState();
    const desired = youtubeDesiredVideoRef.current;
    return ytPlayerRef.current === player && desired !== null
      && state.currentPV?.service === 'Youtube' && state.currentPV.pvId === desired.pvId
      && state.currentSong?.id === desired.songId && state.playbackSequence === desired.playbackSequence;
  }, []);

  // During loadVideoById the iframe API can still expose the previous video's
  // ENDED state, duration and position. Only recover the selected video's end
  // or seek position after it has actually started and its identity matches.
  const hasStartedCurrentYouTubeVideo = useCallback((player: YT.Player) => {
    const desired = youtubeDesiredVideoRef.current;
    if (!desired?.started || !isActiveYouTubePlayer(player)) return false;
    try {
      return isEventForDesiredYouTubePV(player.getVideoData?.().video_id ?? '', desired.pvId);
    } catch {
      return false;
    }
  }, [isActiveYouTubePlayer]);

  useEffect(() => {
    volumeRef.current = volume;
  }, [volume]);

  // YouTubeのネイティブ音量スライダーには音量変更イベントがないため、
  // 定期的に実際のプレイヤー値を読み取り、アプリ側の状態へ反映する。
  const stopVolumeSync = useCallback(() => {
    if (volumeSyncTimerRef.current !== null) {
      window.clearInterval(volumeSyncTimerRef.current);
      volumeSyncTimerRef.current = null;
    }
  }, []);

  const startVolumeSync = useCallback((player: YT.Player) => {
    stopVolumeSync();
    volumeSyncTimerRef.current = window.setInterval(() => {
      if (!isActiveYouTubePlayer(player)) return;
      try {
        const playerVolume = player.getVolume?.();
        if (typeof playerVolume !== 'number' || !Number.isFinite(playerVolume)) return;
        const nextVolume = Math.round(Math.max(0, Math.min(100, playerVolume)));
        // getVolume() still returns the old volume for a few milliseconds after a change.
        if (usePlayerStore.getState().volume !== nextVolume && !isVolumeHeldByMute()) {
          setVolume(nextVolume);
        }
      } catch {
        // プレイヤー破棄と同時に呼ばれた場合は無視する。
      }
    }, 250);
  }, [isActiveYouTubePlayer, setVolume, stopVolumeSync]);

  useEffect(() => {
    const ownership = getPlaybackOwnership();
    ownershipRef.current = ownership;
    const unsubscribe = ownership.onRemoteClaim(() => {
      const state = usePlayerStore.getState();
      if (state.isPlaying) state.pause();
    });
    const release = (event: PageTransitionEvent) => {
      // A bfcache transition is a temporary suspension, not ownership loss.
      if (!event.persisted) ownership.release();
    };
    const reclaim = () => {
      const state = usePlayerStore.getState();
      if (state.isPlaying && ownership.getState() !== 'remote') {
        ownership.claim(state.currentSong?.id ?? null);
      }
    };
    window.addEventListener('pagehide', release);
    window.addEventListener('pageshow', reclaim);
    return () => {
      unsubscribe();
      window.removeEventListener('pagehide', release);
      window.removeEventListener('pageshow', reclaim);
      ownership.release();
      ownershipRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!isPlaying) return;
    const ownership = ownershipRef.current;
    if (!ownership) return;
    const refreshClaim = () => {
      const state = usePlayerStore.getState();
      if (!state.isPlaying) return;
      ownership.claim(state.currentSong?.id ?? null);
    };
    refreshClaim();
    const heartbeat = window.setInterval(refreshClaim, PLAYBACK_OWNER_HEARTBEAT_MS);
    return () => window.clearInterval(heartbeat);
  }, [currentSong?.id, isPlaying]);

  // プログレス更新の定期実行
  const startProgressTimer = useCallback(() => {
    if (progressTimerRef.current) return;
    progressTimerRef.current = window.setInterval(() => {
      if (ytPlayerRef.current && isActiveYouTubePlayer(ytPlayerRef.current)) {
        const currentTime = ytPlayerRef.current.getCurrentTime?.();
        if (typeof currentTime === 'number') {
          setProgress(currentTime);
        }
      }
    }, 500);
  }, [isActiveYouTubePlayer, setProgress]);

  const stopProgressTimer = useCallback(() => {
    if (progressTimerRef.current) {
      clearInterval(progressTimerRef.current);
      progressTimerRef.current = null;
    }
  }, []);

  const clearEndRecoveryTimer = useCallback(() => {
    if (endRecoveryTimerRef.current !== null) {
      window.clearTimeout(endRecoveryTimerRef.current);
      endRecoveryTimerRef.current = null;
    }
  }, []);

  const advanceOnce = useCallback(() => {
    const activePV = usePlayerStore.getState().currentPV;
    if (!activePV) return;
    const key = `${activePV.service}:${activePV.pvId ?? activePV.id}`;
    if (advancedPVRef.current === key) return;
    advancedPVRef.current = key;
    clearEndRecoveryTimer();
    stopProgressTimer();
    usePlayerStore.getState().next();
  }, [clearEndRecoveryTimer, stopProgressTimer]);

  const scheduleEndRecovery = useCallback((player: YT.Player) => {
    clearEndRecoveryTimer();
    if (!isActiveYouTubePlayer(player) || !usePlayerStore.getState().isPlaying) return;
    const needsPlaybackRestart = (playerState: number | undefined) => playerState === window.YT.PlayerState.PAUSED
      || playerState === window.YT.PlayerState.UNSTARTED
      || playerState === window.YT.PlayerState.CUED;
    const check = () => {
      endRecoveryTimerRef.current = null;
      if (!isActiveYouTubePlayer(player)) return;
      if (!usePlayerStore.getState().isPlaying) return;
      try {
        const currentTime = player.getCurrentTime?.() ?? 0;
        const duration = player.getDuration?.() ?? 0;
        const playerState = player.getPlayerState?.();
        if (hasStartedCurrentYouTubeVideo(player)
          && (playerState === window.YT.PlayerState.ENDED || hasReachedPlaybackEnd(currentTime, duration))) {
          advanceOnce();
          return;
        }
        const playerNeedsRestart = needsPlaybackRestart(playerState);
        // Arm the next verification before calling playVideo. The mock API and
        // some browser versions may report PLAYING synchronously, whose state
        // callback replaces this timer without leaving an orphaned retry.
        endRecoveryTimerRef.current = window.setTimeout(
          check,
          getPlaybackRecoveryCheckDelayMs(playerNeedsRestart, currentTime, duration),
        );
        if (playerNeedsRestart) player.playVideo?.();
      } catch {
        // Player destruction can race with a scheduled check.
      }
    };
    let currentTime = 0;
    let duration = 0;
    let playerState: number | undefined;
    try {
      currentTime = player.getCurrentTime?.() ?? 0;
      duration = player.getDuration?.() ?? 0;
      playerState = player.getPlayerState?.();
    } catch {
      // Use the periodic fallback delay until the player is ready.
    }
    const playerNeedsRestart = needsPlaybackRestart(playerState);
    endRecoveryTimerRef.current = window.setTimeout(
      check,
      getPlaybackRecoveryCheckDelayMs(playerNeedsRestart, currentTime, duration),
    );
    if (playerNeedsRestart) player.playVideo?.();
  }, [advanceOnce, clearEndRecoveryTimer, hasStartedCurrentYouTubeVideo, isActiveYouTubePlayer]);

  const failCurrentYouTubeAttempt = useCallback((message: string) => {
    const desired = youtubeDesiredVideoRef.current;
    const attemptController = attemptControllerRef.current;
    if (!desired || (desired.attempt && !attemptController.isCurrent(desired.attempt))) return;
    attemptController.cancel();
    youtubeDesiredVideoRef.current = null;
    stopProgressTimer();
    clearEndRecoveryTimer();
    try {
      ytPlayerRef.current?.stopVideo?.();
    } catch {
      // Keep the persistent iframe alive; the next PV can still be loaded into it.
    }
    setError(message);
    tryNextPV();
  }, [clearEndRecoveryTimer, setError, stopProgressTimer, tryNextPV]);

  const armYouTubePlaybackAttempt = useCallback((player: YT.Player, desired: NonNullable<typeof youtubeDesiredVideoRef.current>) => {
    const attemptController = attemptControllerRef.current;
    // Readiness belongs to this PV selection, not each pause/resume. Native
    // PLAYING also updates the store and reruns the playback effect; playVideo
    // on an already playing iframe does not guarantee another PLAYING event.
    if (!usePlayerStore.getState().isPlaying || desired.started) {
      attemptController.cancel();
      desired.attempt = null;
      return;
    }
    if (desired.attempt && attemptController.isCurrent(desired.attempt)) return;

    const startAttempt = (): PlaybackAttemptToken => {
      const token = attemptController.start(desired.pvId, () => {
        if (!isActiveYouTubePlayer(player) || youtubeDesiredVideoRef.current !== desired || desired.attempt !== token) return;
        if (!usePlayerStore.getState().isPlaying || desired.started) {
          attemptController.cancel();
          desired.attempt = null;
          return;
        }
        if (document.visibilityState !== 'visible') {
          try {
            // Keep the selected PV alive while the browser throttles a hidden tab.
            player.mute?.();
            youtubeAutoplayMutedRef.current = true;
            player.playVideo?.();
            scheduleEndRecovery(player);
          } catch {
            // The next bounded attempt retries when the iframe is ready.
          }
          desired.attempt = startAttempt();
          return;
        }
        failCurrentYouTubeAttempt(t('YouTube動画の準備がタイムアウトしました'));
      });
      return token;
    };

    desired.attempt = startAttempt();
  }, [failCurrentYouTubeAttempt, isActiveYouTubePlayer, scheduleEndRecovery, t]);

  const loadDesiredYouTubeVideo = useCallback((player: YT.Player) => {
    const desired = youtubeDesiredVideoRef.current;
    if (!desired || !youtubeReadyRef.current || !isActiveYouTubePlayer(player)) return;
    const shouldPlay = usePlayerStore.getState().isPlaying;
    try {
      if (shouldPlay) {
        if (document.visibilityState !== 'visible' && !desired.loaded) {
          player.mute?.();
          youtubeAutoplayMutedRef.current = true;
        }
        armYouTubePlaybackAttempt(player, desired);
        if (!desired.loaded) {
          player.loadVideoById(desired.pvId, 0);
          desired.loaded = true;
        }
        player.playVideo?.();
        if (desired.started) startProgressTimer();
        scheduleEndRecovery(player);
      } else {
        attemptControllerRef.current.cancel();
        desired.attempt = null;
        if (!desired.loaded) {
          player.cueVideoById(desired.pvId, 0);
          desired.loaded = true;
        }
      }
    } catch {
      failCurrentYouTubeAttempt(t('YouTube動画の準備に失敗しました'));
    }
  }, [armYouTubePlaybackAttempt, failCurrentYouTubeAttempt, isActiveYouTubePlayer, scheduleEndRecovery, startProgressTimer, t]);

  const isYouTube = currentPV?.service === 'Youtube';
  const currentYouTubePVId = isYouTube ? currentPV.pvId : null;

  // Create one idle YouTube iframe for the lifetime of the app. GlobalPlayer is
  // mounted before a song is selected, so even the first track can reuse a
  // foreground-created iframe after the user switches to another tab/window.
  useEffect(() => {
    const attemptController = attemptControllerRef.current;
    const playerContainer = containerRef.current;
    if (!playerContainer) return;
    let disposed = false;
    let player: YT.Player | null = null;
    let initializing = false;
    let readyTimer: number | undefined;

    const failYouTubeSetup = () => {
      const { currentSong: song, isPlaying: playbackRequested, pause } = usePlayerStore.getState();
      // Without a playback request nothing happens: the next resume, song change or return online
      // tries again.
      if (disposed || !playbackRequested || !youtubeDesiredVideoRef.current) return;
      const message = t('YouTube動画の準備に失敗しました');
      // The next YouTube song would fail the same way, so a song without another service's video
      // stops here (再試行 or 再生 tries again) instead of running through the queue.
      if (song?.pvs?.some(pv => pv.service !== 'Youtube' && isPlayablePV(pv))) {
        failCurrentYouTubeAttempt(message);
      } else {
        setError(message);
        pause();
      }
    };

    const waitForReady = (unready: YT.Player) => {
      let secondsLeft = YOUTUBE_PAGE_LOAD_SECONDS;
      // Counted in ticks, so time the page spent frozen or asleep does not use up the wait.
      readyTimer = window.setInterval(() => {
        secondsLeft -= 1;
        if (secondsLeft > 0) return;
        window.clearInterval(readyTimer);
        player = null;
        ytPlayerRef.current = null;
        try {
          unready.destroy();
        } catch {
          // It never finished its setup; initPlayer clears the container.
        }
        failYouTubeSetup();
      }, 1_000);
      unready.getIframe?.()?.addEventListener('load', () => { secondsLeft = YOUTUBE_READY_SECONDS; });
    };

    const initPlayer = async () => {
      if (initializing || player) return;
      initializing = true;
      try {
        await loadYouTubeAPI();
        if (disposed || !containerRef.current) return;

        const playerDiv = document.createElement('div');
        playerDiv.id = 'yt-player-embed';
        containerRef.current.innerHTML = '';
        containerRef.current.appendChild(playerDiv);

        player = new window.YT.Player('yt-player-embed', {
          width: '100%',
          height: '100%',
          playerVars: {
            autoplay: 0,
            controls: 1,
            origin: window.location.origin,
          },
          events: {
            onReady: (event: YT.PlayerEvent) => {
              if (disposed || ytPlayerRef.current !== event.target) return;
              window.clearInterval(readyTimer);
              youtubeReadyRef.current = true;
              event.target.setVolume(volumeRef.current);
              startVolumeSync(event.target);
              loadDesiredYouTubeVideo(event.target);
            },
            onStateChange: (event: YT.OnStateChangeEvent) => {
              const desired = youtubeDesiredVideoRef.current;
              if (disposed || !desired || !isActiveYouTubePlayer(event.target)) {
                if (!disposed && event.data === window.YT.PlayerState.PLAYING) event.target.stopVideo?.();
                return;
              }
              let reportedVideoId = '';
              try {
                reportedVideoId = event.target.getVideoData?.().video_id ?? '';
              } catch {
                // Player teardown can race with a final native callback.
              }
              if (!isEventForDesiredYouTubePV(reportedVideoId, desired.pvId)) return;
              switch (event.data) {
                case window.YT.PlayerState.PLAYING: {
                  const playbackState = usePlayerStore.getState();
                  const ownership = ownershipRef.current;
                  const ownershipState = ownership?.getState() ?? 'none';
                  const pauseRequestedAt = youtubePauseRequestedAtRef.current;
                  const programmaticPausePending = pauseRequestedAt !== null
                    && performance.now() - pauseRequestedAt < 1_000;
                  let nativePlayerFocused = false;
                  try {
                    nativePlayerFocused = event.target.getIframe?.() === document.activeElement;
                  } catch {
                    // Cross-origin player teardown can make getIframe unavailable.
                  }
                  if (!shouldAcceptPlayerPlayingEvent({
                    requestedPlaying: playbackState.isPlaying,
                    ownershipState,
                    programmaticPausePending,
                    nativePlayerFocused,
                  })) {
                    attemptControllerRef.current.cancel();
                    desired.attempt = null;
                    event.target.pauseVideo?.();
                    break;
                  }
                  desired.started = true;
                  youtubePauseRequestedAtRef.current = null;
                  // A seek requested while this video was still loading (サビ発掘 jumps to the
                  // chorus right after choosing a song) would have been undone by the load.
                  const pendingSeek = usePlayerStore.getState().seekTarget;
                  if (pendingSeek !== null) {
                    event.target.seekTo?.(pendingSeek, true);
                    useProgressStore.getState().setProgress(pendingSeek);
                    usePlayerStore.getState().clearSeekTarget();
                  }
                  if (!playbackState.isPlaying) {
                    ownership?.claim(playbackState.currentSong?.id ?? null);
                  }
                  if (desired.attempt && attemptControllerRef.current.isCurrent(desired.attempt)) {
                    attemptControllerRef.current.complete(desired.attempt);
                    desired.attempt = null;
                  }
                  const activePV = usePlayerStore.getState().currentPV;
                  if (activePV?.service === 'Youtube' && activePV.pvId === desired.pvId) {
                    markPVHealthy(activePV);
                  }
                  setIsPlaying(true);
                  if (youtubeAutoplayMutedRef.current
                    && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) {
                    event.target.unMute?.();
                    event.target.setVolume?.(volumeRef.current);
                    youtubeAutoplayMutedRef.current = false;
                  }
                  const dur = event.target.getDuration();
                  if (dur > 0) setDuration(dur);
                  startProgressTimer();
                  scheduleEndRecovery(event.target);
                  break;
                }
                case window.YT.PlayerState.PAUSED: {
                  youtubePauseRequestedAtRef.current = null;
                  const startupPending = Boolean(
                    desired.attempt && attemptControllerRef.current.isCurrent(desired.attempt),
                  );
                  // Chrome may deliver its freeze-induced PAUSED after resume
                  // and visibilitychange, while getPlayerState still said PLAYING
                  // during recovery. Preserve intent across that queued event.
                  let nativePauseInteraction = false;
                  try {
                    nativePauseInteraction = event.target.getIframe?.() === document.activeElement
                      && (!navigator.userActivation || navigator.userActivation.isActive);
                  } catch { /* The iframe can be replaced during a PV switch. */ }
                  if (shouldRecoverYouTubePause({
                    requestedPlaying: usePlayerStore.getState().isPlaying,
                    startupPending,
                    hidden: document.visibilityState !== 'visible',
                    lastWakeAt: youtubeLastWakeAtRef.current,
                    now: Date.now(),
                    nativePauseInteraction,
                  })) {
                    event.target.playVideo?.();
                    scheduleEndRecovery(event.target);
                    break;
                  }
                  setIsPlaying(false);
                  stopProgressTimer();
                  clearEndRecoveryTimer();
                  break;
                }
                case window.YT.PlayerState.ENDED:
                  if (desired.started) advanceOnce();
                  break;
              }
            },
            onError: (event: YT.OnErrorEvent) => {
              const desired = youtubeDesiredVideoRef.current;
              if (disposed || !desired || !isActiveYouTubePlayer(event.target)) return;
              try {
                const reportedVideoId = event.target.getVideoData?.().video_id ?? '';
                if (!isEventForDesiredYouTubePV(reportedVideoId, desired.pvId)) return;
              } catch {
                // Generation checks still reject old timeout callbacks.
              }
              failCurrentYouTubeAttempt(t('YouTube動画の再生中にエラーが発生しました'));
            },
          },
        });
        ytPlayerRef.current = player;
        waitForReady(player);
      } catch {
        // A half-loaded API leaves a YT stub behind, and iframe_api loads nothing while it exists.
        if (!window.YT?.Player) (window as { YT?: unknown }).YT = undefined;
        failYouTubeSetup();
      } finally {
        initializing = false;
      }
    };

    ensureYouTubePlayerRef.current = () => void initPlayer();
    void initPlayer();
    return () => {
      disposed = true;
      attemptController.cancel();
      window.clearInterval(readyTimer);
      youtubeDesiredVideoRef.current = null;
      youtubeReadyRef.current = false;
      stopVolumeSync();
      stopProgressTimer();
      clearEndRecoveryTimer();
      if (ytPlayerRef.current === player && player) {
        try {
          player.stopVideo?.();
          player.destroy();
        } finally {
          ytPlayerRef.current = null;
        }
      }
      if (playerContainer) playerContainer.innerHTML = '';
    };
  }, [advanceOnce, clearEndRecoveryTimer, failCurrentYouTubeAttempt, isActiveYouTubePlayer, loadDesiredYouTubeVideo, markPVHealthy, scheduleEndRecovery, setDuration, setError, setIsPlaying, startProgressTimer, stopProgressTimer, startVolumeSync, stopVolumeSync, t]);

  // The persistent YouTube iframe remains mounted while another service is in
  // use, but its previous video must not keep playing underneath that service.
  useLayoutEffect(() => {
    if (isYouTube || !ytPlayerRef.current) return;
    clearEndRecoveryTimer();
    stopProgressTimer();
    try {
      ytPlayerRef.current.stopVideo?.();
    } catch {
      // The idle player may still be completing its initial setup.
    }
  }, [clearEndRecoveryTimer, isYouTube, stopProgressTimer]);

  // Switch videos inside the persistent player. playbackSequence is included so
  // replaying the same PV restarts it without recreating the iframe.
  useEffect(() => {
    if (!currentYouTubePVId) return;
    const attemptController = attemptControllerRef.current;
    attemptController.cancel();
    advancedPVRef.current = null;
    clearEndRecoveryTimer();
    stopProgressTimer();
    setProgress(0);
    if (currentSong?.lengthSeconds) setDuration(currentSong.lengthSeconds);

    const pvId = currentYouTubePVId;
    const songId = currentSong?.id ?? null;
    youtubeDesiredVideoRef.current = {
      pvId,
      songId,
      playbackSequence,
      attempt: null,
      loaded: false,
      started: false,
    };
    const player = ytPlayerRef.current;
    if (!player) ensureYouTubePlayerRef.current();
    else if (youtubeReadyRef.current) loadDesiredYouTubeVideo(player);

    return () => {
      const desired = youtubeDesiredVideoRef.current;
      if (!desired
        || desired.pvId !== pvId
        || desired.songId !== songId
        || desired.playbackSequence !== playbackSequence) return;
      attemptController.cancel();
      youtubeDesiredVideoRef.current = null;
      clearEndRecoveryTimer();
      stopProgressTimer();
    };
  }, [clearEndRecoveryTimer, currentSong?.id, currentSong?.lengthSeconds, currentYouTubePVId, loadDesiredYouTubeVideo, playbackSequence, setDuration, setProgress, stopProgressTimer]);

  useEffect(() => {
    const restoreAutoplayAudio = () => {
      const player = ytPlayerRef.current;
      if (!player || !isActiveYouTubePlayer(player) || !youtubeAutoplayMutedRef.current
        || !usePlayerStore.getState().isPlaying) return;
      try {
        player.unMute?.();
        player.setVolume?.(volumeRef.current);
        youtubeAutoplayMutedRef.current = false;
      } catch {
        // The player may be changing PV while the user interacts.
      }
    };
    window.addEventListener('pointerdown', restoreAutoplayAudio, { capture: true });
    window.addEventListener('keydown', restoreAutoplayAudio, { capture: true });
    return () => {
      window.removeEventListener('pointerdown', restoreAutoplayAudio, { capture: true });
      window.removeEventListener('keydown', restoreAutoplayAudio, { capture: true });
    };
  }, [isActiveYouTubePlayer]);

  const recoverYouTubePlayback = useCallback((signal: PlaybackWakeSignal) => {
    const player = ytPlayerRef.current;
    const state = usePlayerStore.getState();
    if (!player) ensureYouTubePlayerRef.current();
    if (!player || !isActiveYouTubePlayer(player)) return;
    if (!state.isPlaying) return;
    if (ownershipRef.current?.getState() !== 'local') return;
    if (signal.source === 'resume' || signal.gapMs >= PLAYBACK_WAKE_GAP_MS) {
      youtubeLastWakeAtRef.current = Date.now();
    }
    if (!hasStartedCurrentYouTubeVideo(player)) {
      scheduleEndRecovery(player);
      return;
    }
    try {
      const currentTime = player.getCurrentTime?.() ?? 0;
      const duration = player.getDuration?.() ?? useProgressStore.getState().duration;
      const playerState = player.getPlayerState?.();
      if (playerState === window.YT.PlayerState.ENDED || hasReachedPlaybackEnd(currentTime, duration)) {
        advanceOnce();
        return;
      }
      const rememberedProgress = useProgressStore.getState().progress;
      const safePosition = getSafeWakePosition(currentTime, rememberedProgress, duration);
      if (safePosition > currentTime + 1) {
        player.seekTo?.(safePosition, true);
        setProgress(safePosition);
      }
      const playerNeedsRestart = playerState === window.YT.PlayerState.PAUSED
        || playerState === window.YT.PlayerState.UNSTARTED
        || playerState === window.YT.PlayerState.CUED;
      if (playerNeedsRestart) player.playVideo?.();
      scheduleEndRecovery(player);
    } catch {
      // The iframe may be between player generations.
    }
  }, [advanceOnce, hasStartedCurrentYouTubeVideo, isActiveYouTubePlayer, scheduleEndRecovery, setProgress]);
  usePlaybackWakeRecovery(recoverYouTubePlayback, currentPV?.service === 'Youtube');

  // 再生/一時停止の同期
  useEffect(() => {
    if (!currentPV || currentPV.service !== 'Youtube') return;
    if (!ytPlayerRef.current) {
      if (isPlaying) ensureYouTubePlayerRef.current();
      return;
    }
    const desired = youtubeDesiredVideoRef.current;
    try {
      if (isPlaying) {
        if (desired && youtubeReadyRef.current) {
          loadDesiredYouTubeVideo(ytPlayerRef.current);
        } else {
          ytPlayerRef.current.playVideo?.();
        }
      } else {
        attemptControllerRef.current.cancel();
        if (desired) desired.attempt = null;
        stopProgressTimer();
        clearEndRecoveryTimer();
        youtubePauseRequestedAtRef.current = performance.now();
        ytPlayerRef.current.pauseVideo?.();
      }
    } catch {
      // プレイヤーが準備できていない場合は無視
    }
  }, [isPlaying, currentPV, loadDesiredYouTubeVideo, stopProgressTimer, clearEndRecoveryTimer]);

  // ボリューム同期
  useEffect(() => {
    if (!ytPlayerRef.current || !currentPV || currentPV.service !== 'Youtube') return;
    try {
      ytPlayerRef.current.setVolume?.(volume);
    } catch {
      // ignore
    }
  }, [volume, currentPV]);

  // シーク: seekTarget が設定されたらシーク実行してクリア。読み込み中の動画へのシークは
  // 読み込みで打ち消されるので、その動画の再生が始まった時（onStateChange の PLAYING）に行う。
  useEffect(() => {
    if (seekTarget === null || !ytPlayerRef.current || !currentPV || currentPV.service !== 'Youtube') return;
    const desired = youtubeDesiredVideoRef.current;
    if (desired && desired.pvId === currentPV.pvId && !desired.started) return;
    try {
      ytPlayerRef.current.seekTo?.(seekTarget, true);
      setProgress(seekTarget);
    } catch {
      // ignore
    }
    clearSeekTarget();
  }, [seekTarget, clearSeekTarget, currentPV, setProgress]);

  return (
    <>
      <div ref={containerRef} className={`w-full h-full${currentPV && !isYouTube ? ' hidden' : ''}`} aria-hidden={currentPV ? !isYouTube : true}>
        <div id="yt-player-embed" />
      </div>
      {currentPV?.service === 'NicoNicoDouga' && (
        <NicoEmbed key={`${currentPV.pvId}:${playbackSequence}`} pvId={currentPV.pvId} playbackSequence={playbackSequence} name={currentPV.name} duration={currentSong?.lengthSeconds} isPlaying={isPlaying} />
      )}
      {(currentPV?.service === 'SoundCloud' || currentPV?.service === 'Bilibili') && (
        // Only these two players wait for their code; the YouTube container and the Niconico
        // iframe above are outside this Suspense boundary and never hidden by it.
        <LazyEmbedBoundary key={`${currentPV.service}:${currentPV.pvId}:${playbackSequence}`}>
          <Suspense fallback={LAZY_EMBED_FALLBACK}>
            {currentPV.service === 'SoundCloud'
              ? <SoundCloudEmbed pv={currentPV} isPlaying={isPlaying} />
              : <BilibiliEmbed pv={currentPV} isPlaying={isPlaying} duration={currentSong?.lengthSeconds} />}
          </Suspense>
        </LazyEmbedBoundary>
      )}
    </>
  );
}
