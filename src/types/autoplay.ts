export type AutoQueueReasonCode =
  | 'long_term_taste'
  | 'short_term_taste'
  | 'root_seed'
  | 'known_favorite'
  | 'rated_rediscovery'
  | 'playlist_familiar'
  | 'new_discovery'
  | 'fallback';

export type AutoQueueStatus = 'idle' | 'fetching' | 'reranking' | 'ready' | 'relaxed' | 'degraded' | 'exhausted' | 'error';

export interface QueueRecommendation {
  strategyVersion: string;
  reasonCode: AutoQueueReasonCode;
  reasonText: string;
  seedSongIds: number[];
  familiarity: 'known' | 'unknown';
  generatedAt: number;
}

export interface AutoQueueDecision extends QueueRecommendation {
  id: string;
  sessionId: string | null;
  songId: number;
  queuePosition: number;
  stage: 'early' | 'middle' | 'late';
  /** Continuous preference used by current mixes. Legacy records may omit it. */
  familiarityBias?: number;
  /** Legacy quota-shaped telemetry retained only for persisted-record compatibility. */
  targetKnown?: number;
  targetUnknown?: number;
  recentSkipRate: number;
  /** Part of the saved record only; older records may name a removed policy. */
  strategyArm: 'balanced';
}
