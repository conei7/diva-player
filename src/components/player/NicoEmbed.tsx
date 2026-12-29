import { useCallback, useEffect, useRef, useState } from 'react';
import { usePlayerStore } from '../../stores/playerStore';
import { useProgressStore } from '../../stores/progressStore';
import { getPlaybackOwnership } from '../../services/playbackOwnership';
import { createPlaybackAttemptController, type PlaybackAttemptToken } from '../../services/playbackAttempt';
import {
  buildNicoEmbedUrl,
  createNicoMuteMessage,
  createNicoPlaybackMessage,
  createNicoProgressTracker,
  createNicoSeekMessage,
  createNicoVolumeMessage,
  createVolumeReportGate,
  parseNicoPlayerMessage,
} from '../../services/nicoPlayerSync';
import { hasReachedPlaybackEnd } from '../../services/playbackEndRecovery';
import { isVolumeHeldByMute } from './playerMute';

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
export default function NicoEmbed({ pvId, playbackSequence, name, duration: songDuration, isPlaying }: { pvId: string; playbackSequence: number; name?: string; duration?: number; isPlaying: boolean }) {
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
  const volumeReportsRef = useRef(createVolumeReportGate());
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
  // must not get through: see createVolumeReportGate.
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
