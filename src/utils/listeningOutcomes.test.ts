import { describe, expect, it } from 'vitest';
import type { Song } from '../types/vocadb';
import {
  buildListeningOutcomeProfile,
  listeningOutcomeScore,
  MIX_OUTCOME_LIMIT,
  mixOutcomeAdjustment,
  OUTCOME_HALF_LIFE_DAYS,
} from './listeningOutcomes';

const NOW = Date.UTC(2026, 11, 24);
const DAY = 86_400_000;

function song(id: number, producerId: number, vocalistId: number, tags: string[] = []): Song {
  return {
    id,
    artists: [
      { categories: 'Producer', artist: { id: producerId } },
      { categories: 'Vocalist', artist: { id: vocalistId } },
    ],
    tags: tags.map(name => ({ tag: { name } })),
  } as unknown as Song;
}

const finished = (at = NOW, count = 1) => ({ skipCount: 0, removeCount: 0, completeCount: count, autoCompleteCount: count, lastCompletedAt: at });
const skipped = (at = NOW, count = 1) => ({ skipCount: count, removeCount: 0, completeCount: 0, lastSkippedAt: at });

describe('listening outcomes', () => {
  it('gives no signal for a listener who lets everything play', () => {
    const songs = Array.from({ length: 60 }, (_, i) => song(i + 1, 10 + (i % 3), 1, ['rock']));
    const profile = buildListeningOutcomeProfile(songs, Object.fromEntries(songs.map(item => [item.id, finished()])), NOW);
    expect(Math.abs(listeningOutcomeScore(song(999, 10, 1, ['rock']), profile))).toBeLessThan(0.03);
  });

  it('raises what is finished and lowers what is skipped, also for songs the mix chose', () => {
    const songs = Array.from({ length: 40 }, (_, i) => song(i + 1, i % 2 ? 10 : 20, i % 2 ? 1 : 2, [i % 2 ? 'rock' : 'ballad']));
    const feedback = Object.fromEntries(songs.map((item, i) => [item.id, i % 2 ? finished() : skipped()]));
    const profile = buildListeningOutcomeProfile(songs, feedback, NOW);
    expect(mixOutcomeAdjustment(song(998, 10, 1, ['rock']), profile)).toBeGreaterThan(0.2);
    expect(mixOutcomeAdjustment(song(999, 20, 2, ['ballad']), profile)).toBeLessThan(-0.2);
    // Nothing is known about this one.
    expect(mixOutcomeAdjustment(song(997, 30, 3, ['jazz']), profile)).toBe(0);
  });

  it('stays within its limit', () => {
    const songs = Array.from({ length: 100 }, (_, i) => song(i + 1, i < 95 ? 10 : 20, i < 95 ? 1 : 2, [i < 95 ? 'rock' : 'ballad']));
    const feedback = Object.fromEntries(songs.map((item, i) => [item.id, i < 95 ? finished(NOW, 9) : skipped(NOW, 9)]));
    const profile = buildListeningOutcomeProfile(songs, feedback, NOW);
    expect(mixOutcomeAdjustment(song(999, 20, 2, ['ballad']), profile)).toBe(-MIX_OUTCOME_LIMIT);
  });

  it('lets old skips fade', () => {
    const songs = [song(1, 10, 1), ...Array.from({ length: 20 }, (_, i) => song(i + 2, 50 + i, 9))];
    const score = (at: number) => {
      const feedback = Object.fromEntries(songs.map((item, i) => [item.id, i === 0 ? skipped(at) : finished()]));
      return listeningOutcomeScore(song(999, 10, 1), buildListeningOutcomeProfile(songs, feedback, NOW));
    };
    expect(score(NOW)).toBeLessThan(score(NOW - 2 * OUTCOME_HALF_LIFE_DAYS * DAY) * 2);
    expect(score(NOW - 2 * OUTCOME_HALF_LIFE_DAYS * DAY)).toBeLessThan(0);
  });

  it('ignores songs without a record', () => {
    const profile = buildListeningOutcomeProfile([song(1, 10, 1)], {}, NOW);
    expect(profile.finishRate).toBe(0.75);
    expect(profile.producers.size).toBe(0);
  });
});
