export type NicoPlayerEvent =
  | { type: 'ready'; duration?: number }
  | { type: 'progress'; seconds: number; volume?: number }
  | { type: 'volume'; volume: number }
  | { type: 'playing' }
  | { type: 'paused' }
  | { type: 'ended' };

export type NicoControllerEventName = 'play' | 'pause' | 'mute' | 'volumeChange' | 'seek';

export interface NicoControllerMessage {
  sourceConnectorType: 1;
  playerId: string;
  eventName: NicoControllerEventName;
  data: Record<string, unknown>;
}

export function buildNicoEmbedUrl(pvId: string, playerId: string): string {
  const params = new URLSearchParams({
    jsapi: '1',
    // Playback is controlled by the current foreground app intent through the
    // connector. Native autoplay can outlive a pause while the iframe is still
    // loading and start unexpectedly when a background tab wakes.
    autoplay: '0',
    allowProgrammaticFullscreen: '1',
    playerId,
  });
  return `https://embed.nicovideo.jp/watch/${encodeURIComponent(pvId)}?${params.toString()}`;
}

export function normalizeNicoVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 0;
  return Math.max(0, Math.min(1, volume / 100));
}

export function createNicoControllerMessage(
  playerId: string,
  eventName: NicoControllerEventName,
  data: Record<string, unknown> = {},
): NicoControllerMessage {
  return {
    sourceConnectorType: 1,
    playerId,
    eventName,
    data,
  };
}

export function createNicoPlaybackMessage(playerId: string, isPlaying: boolean): NicoControllerMessage {
  return createNicoControllerMessage(playerId, isPlaying ? 'play' : 'pause');
}

export function createNicoMuteMessage(playerId: string, muted: boolean): NicoControllerMessage {
  return createNicoControllerMessage(playerId, 'mute', { mute: muted });
}

export function createNicoVolumeMessage(playerId: string, volume: number): NicoControllerMessage {
  return createNicoControllerMessage(playerId, 'volumeChange', {
    volume: normalizeNicoVolume(volume),
  });
}

/** Reports this soon after the app sent a volume can still carry the volume from before it. */
export const VOLUME_REPORT_SETTLE_MS = 1_500;

/**
 * Decides which volume reports from the embed are the user's own change.
 *
 * Every playerMetadataChange carries the embed's volume, and the one sent right
 * after a volumeChange can still carry the volume from before it. When the app
 * took that as the user's change and sent it back, the app and the embed kept
 * swapping two volumes: on 12/13 they swapped 55 and 71 every 3 ms, which is
 * heard as crackling. So for a while after each send, only a report of the sent
 * volume is taken. PlayerEmbed uses it for YouTube's polled volume too.
 */
export function createVolumeReportGate(now: () => number = () => performance.now()) {
  let sent: { volume: number; until: number } | null = null;
  return {
    /** The app sent this volume (0-100) to the embed. */
    sent(volume: number) {
      sent = { volume: Math.round(volume), until: now() + VOLUME_REPORT_SETTLE_MS };
    },
    /** Whether a reported volume (0-100) may be applied to the app. */
    accepts(reported: number): boolean {
      if (sent === null) return true;
      if (now() >= sent.until) {
        sent = null;
        return true;
      }
      return reported === sent.volume;
    },
  };
}

export function createNicoSeekMessage(playerId: string, seconds: number): NicoControllerMessage {
  const safeSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  return createNicoControllerMessage(playerId, 'seek', { time: safeSeconds * 1000 });
}

function parseNicoPlayerStatus(status: unknown): NicoPlayerEvent | null {
  if (status === 3) return { type: 'playing' };
  if (status === 4) return { type: 'paused' };
  if (status === 5) return { type: 'ended' };
  return null;
}

function parseNicoVolume(volume: unknown): number | null {
  if (typeof volume !== 'number' || !Number.isFinite(volume)) return null;
  return Math.round(Math.max(0, Math.min(1, volume)) * 100);
}

export function parseNicoPlayerMessage(data: unknown): NicoPlayerEvent | null {
  let message: { eventName?: string; data?: Record<string, unknown> };
  try {
    message = typeof data === 'string' ? JSON.parse(data) : data as typeof message;
  } catch {
    return null;
  }
  if (!message || typeof message.eventName !== 'string') return null;

  switch (message.eventName) {
    case 'player:loadComplete':
    case 'loadComplete': {
      const info = message.data?.videoInfo as { lengthInSeconds?: unknown } | undefined;
      const duration = typeof info?.lengthInSeconds === 'number' && info.lengthInSeconds > 0
        ? info.lengthInSeconds
        : undefined;
      return { type: 'ready', duration };
    }
    case 'player:currentTime': {
      const seconds = (message.data as { currentTime?: unknown } | undefined)?.currentTime;
      return typeof seconds === 'number' && Number.isFinite(seconds) ? { type: 'progress', seconds } : null;
    }
    case 'playerMetadataChange': {
      const data = message.data as { currentTime?: unknown; volume?: unknown } | undefined;
      const seconds = data?.currentTime;
      const volume = parseNicoVolume(data?.volume);
      if (typeof seconds === 'number' && Number.isFinite(seconds)) {
        return { type: 'progress', seconds: seconds / 1000, ...(volume === null ? {} : { volume }) };
      }
      return volume === null ? null : { type: 'volume', volume };
    }
    case 'seekStatusChange': {
      const milliseconds = (message.data as { currentTime?: unknown } | undefined)?.currentTime;
      return typeof milliseconds === 'number' && Number.isFinite(milliseconds)
        ? { type: 'progress', seconds: milliseconds / 1000 }
        : null;
    }
    case 'player:play':
      return { type: 'playing' };
    case 'player:pause':
      return { type: 'paused' };
    case 'player:ended':
      return { type: 'ended' };
    case 'playerStatusChange': {
      const status = (message.data as { playerStatus?: unknown } | undefined)?.playerStatus;
      return parseNicoPlayerStatus(status);
    }
    case 'statusChange': {
      const status = (message.data as { playerStatus?: unknown } | undefined)?.playerStatus;
      return parseNicoPlayerStatus(status);
    }
    default:
      return null;
  }
}

export function normalizeNicoProgress(seconds: number, duration?: number): number {
  if (!Number.isFinite(seconds)) return 0;
  const lowerBound = Math.max(0, seconds);
  return duration && duration > 0 ? Math.min(duration, lowerBound) : lowerBound;
}

export function createNicoProgressTracker(now: () => number = () => Date.now()) {
  let confirmedSeconds = 0;
  let confirmedAt: number | null = null;
  let playing = false;
  let duration: number | undefined;

  const current = () => normalizeNicoProgress(
    playing && confirmedAt !== null ? confirmedSeconds + (now() - confirmedAt) / 1000 : confirmedSeconds,
    duration,
  );

  return {
    setDuration(nextDuration?: number) {
      duration = nextDuration && nextDuration > 0 ? nextDuration : undefined;
      confirmedSeconds = normalizeNicoProgress(confirmedSeconds, duration);
    },
    confirm(seconds: number) {
      confirmedSeconds = normalizeNicoProgress(seconds, duration);
      confirmedAt = playing ? now() : null;
    },
    setPlaying(nextPlaying: boolean) {
      if (playing === nextPlaying) return;
      if (!nextPlaying) confirmedSeconds = current();
      playing = nextPlaying;
      confirmedAt = playing ? now() : null;
    },
    current,
    reset() {
      confirmedSeconds = 0;
      confirmedAt = playing ? now() : null;
    },
  };
}
