import { describe, expect, it } from 'vitest';
import {
  adjustFamiliarityBiasForStrategy,
  createDefaultBanditStats,
  selectThompsonArm,
  updateBanditStats,
} from './strategyBandit';

describe('autoplay strategy bandit', () => {
  it('updates the beta distribution from complete and skip outcomes', () => {
    const initial = createDefaultBanditStats();
    const completed = updateBanditStats(initial, 'balanced', 'complete');
    const skipped = updateBanditStats(completed, 'balanced', 'skip');

    expect(skipped.balanced).toEqual({ alpha: 2, beta: 2 });
  });

  it('always chooses the single supported balanced policy', () => {
    const stats = createDefaultBanditStats();
    expect(selectThompsonArm(stats, () => 0)).toBe('balanced');
  });

  it('keeps the continuous familiarity score unchanged for the balanced policy', () => {
    expect(adjustFamiliarityBiasForStrategy(0.35, 'balanced')).toBe(0.35);
  });
});
