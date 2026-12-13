import { describe, expect, it } from 'vitest';
import {
  buildNicoEmbedUrl,
  createNicoMuteMessage,
  createNicoPlaybackMessage,
  createNicoProgressTracker,
  createNicoSeekMessage,
  createNicoVolumeMessage,
  createNicoVolumeReportGate,
  NICO_VOLUME_REPORT_SETTLE_MS,
  normalizeNicoProgress,
  normalizeNicoVolume,
  parseNicoPlayerMessage,
} from './nicoPlayerSync';

describe('nico player synchronization', () => {
  it('keeps native iframe autoplay disabled and enables the control API', () => {
    const url = new URL(buildNicoEmbedUrl('sm7918983', 'diva-player-1'));
    expect(url.origin).toBe('https://embed.nicovideo.jp');
    expect(url.pathname).toBe('/watch/sm7918983');
    expect(url.searchParams.get('jsapi')).toBe('1');
    expect(url.searchParams.get('autoplay')).toBe('0');
    expect(url.searchParams.get('playerId')).toBe('diva-player-1');
  });

  it('parses current time in seconds and legacy milliseconds', () => {
    expect(parseNicoPlayerMessage(JSON.stringify({ eventName: 'player:currentTime', data: { currentTime: 12.5 } }))).toEqual({ type: 'progress', seconds: 12.5 });
    expect(parseNicoPlayerMessage({ eventName: 'playerMetadataChange', data: { currentTime: 12500 } })).toEqual({ type: 'progress', seconds: 12.5 });
    expect(parseNicoPlayerMessage({ eventName: 'seekStatusChange', data: { currentTime: 12500 } })).toEqual({ type: 'progress', seconds: 12.5 });
  });

  it('reads Nico volume metadata so native volume changes can be persisted', () => {
    expect(parseNicoPlayerMessage({
      eventName: 'playerMetadataChange',
      data: { currentTime: 12_500, volume: 0.35 },
    })).toEqual({ type: 'progress', seconds: 12.5, volume: 35 });
    expect(parseNicoPlayerMessage({
      eventName: 'playerMetadataChange',
      data: { volume: 0.5 },
    })).toEqual({ type: 'volume', volume: 50 });
  });

  it('maps status and ignores malformed messages', () => {
    expect(parseNicoPlayerMessage({ eventName: 'playerStatusChange', data: { playerStatus: 3 } })).toEqual({ type: 'playing' });
    expect(parseNicoPlayerMessage({ eventName: 'statusChange', data: { playerStatus: 4, seekStatus: 0 } })).toEqual({ type: 'paused' });
    expect(parseNicoPlayerMessage({ eventName: 'playerStatusChange', data: { playerStatus: 5 } })).toEqual({ type: 'ended' });
    expect(parseNicoPlayerMessage('{bad')).toBeNull();
  });

  it('keeps a single progress clock without double counting pause', () => {
    let time = 1_000;
    const tracker = createNicoProgressTracker(() => time);
    tracker.confirm(10);
    tracker.setPlaying(true);
    time += 2_000;
    expect(tracker.current()).toBe(12);
    tracker.setPlaying(false);
    expect(tracker.current()).toBe(12);
    time += 2_000;
    expect(tracker.current()).toBe(12);
  });

  it('clamps progress to valid bounds', () => {
    expect(normalizeNicoProgress(-1, 120)).toBe(0);
    expect(normalizeNicoProgress(200, 120)).toBe(120);
  });

  it('normalizes and serializes volume for the Nico iframe API', () => {
    expect(normalizeNicoVolume(35)).toBeCloseTo(0.35);
    expect(normalizeNicoVolume(-10)).toBe(0);
    expect(normalizeNicoVolume(150)).toBe(1);
    expect(createNicoVolumeMessage('diva-player-1', 35)).toEqual({
      sourceConnectorType: 1,
      playerId: 'diva-player-1',
      eventName: 'volumeChange',
      data: { volume: 0.35 },
    });
  });

  it('does not send back a volume the embed reports from before the last send', () => {
    // On 12/13 the app had 55 and the embed had 71. The embed reports its old
    // volume once before the one it was sent, and the app sends back every
    // report it takes. Without the gate the two swapped volumes for good.
    let clock = 0;
    const gate = createNicoVolumeReportGate(() => clock);
    let appVolume = 55;
    let embedVolume = 71;
    const inFlight: number[] = [];
    let sends = 0;
    const send = () => {
      sends += 1;
      gate.sent(appVolume);
      inFlight.push(appVolume);
    };
    send();
    for (let step = 0; step < 200; step += 1) {
      clock += 3;
      const reports = [embedVolume];
      const applied = inFlight.shift();
      if (applied !== undefined) {
        embedVolume = applied;
        reports.push(applied);
      }
      for (const reported of reports) {
        if (gate.accepts(reported) && reported !== appVolume) {
          appVolume = reported;
          send();
        }
      }
    }
    expect(sends).toBe(1);
    expect(appVolume).toBe(55);
    expect(embedVolume).toBe(55);
  });

  it('takes a volume changed in the embed once the last send has settled', () => {
    let clock = 0;
    const gate = createNicoVolumeReportGate(() => clock);
    expect(gate.accepts(30)).toBe(true);
    gate.sent(54.6);
    expect(gate.accepts(71)).toBe(false);
    expect(gate.accepts(55)).toBe(true);
    clock += NICO_VOLUME_REPORT_SETTLE_MS - 1;
    expect(gate.accepts(71)).toBe(false);
    clock += 1;
    expect(gate.accepts(30)).toBe(true);
    expect(gate.accepts(71)).toBe(true);
  });

  it('uses the current Nico connector protocol for playback commands', () => {
    expect(createNicoPlaybackMessage('diva-player-1', true)).toEqual({
      sourceConnectorType: 1,
      playerId: 'diva-player-1',
      eventName: 'play',
      data: {},
    });
    expect(createNicoPlaybackMessage('diva-player-1', false)).toEqual({
      sourceConnectorType: 1,
      playerId: 'diva-player-1',
      eventName: 'pause',
      data: {},
    });
    expect(createNicoMuteMessage('diva-player-1', true)).toEqual({
      sourceConnectorType: 1,
      playerId: 'diva-player-1',
      eventName: 'mute',
      data: { mute: true },
    });
    expect(createNicoSeekMessage('diva-player-1', 12.5)).toEqual({
      sourceConnectorType: 1,
      playerId: 'diva-player-1',
      eventName: 'seek',
      data: { time: 12500 },
    });
  });
});
