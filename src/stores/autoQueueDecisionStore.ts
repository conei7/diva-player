import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { AutoQueueDecision } from '../types/autoplay';

const MAX_DECISIONS = 1000;

interface AutoQueueDecisionState {
  decisions: AutoQueueDecision[];
  recordDecisions: (decisions: AutoQueueDecision[]) => void;
  getLatestDecisionForSong: (songId: number) => AutoQueueDecision | undefined;
}

export const useAutoQueueDecisionStore = create<AutoQueueDecisionState>()(
  persist(
    (set, get) => ({
      decisions: [],
      recordDecisions: (decisions) => set(state => ({
        decisions: [...state.decisions, ...decisions].slice(-MAX_DECISIONS),
      })),
      getLatestDecisionForSong: (songId) => get().decisions
        .filter(decision => decision.songId === songId)
        .sort((a, b) => b.generatedAt - a.generatedAt)[0],
    }),
    { name: 'diva-autoplay-decisions-v1' },
  ),
);
