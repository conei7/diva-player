/**
 * ratingStore.ts - 楽曲の星評価（1〜5）グローバル管理
 *
 * Zustand persist ミドルウェアで LocalStorage (キー: "diva-ratings") に保存。
 * 評価は songId (number | string) をキーとした Record で管理する。
 * 同じ星を再クリックすると評価が消え、未評価に戻る。
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface RatingState {
  /** songId (文字列化) → 評価値 (1-5)。未定義は未評価（以前の版は、消した評価を 0 で残していた）。 */
  ratings: Record<string, number>;

  /**
   * 評価を更新する。
   * 現在と同じ rating を渡すと評価を消す。
   */
  setRating: (songId: string | number, rating: number) => void;

  /** 評価値を取得する（未評価なら 0 を返す）。 */
  getRating: (songId: string | number) => number;
}

export const useRatingStore = create<RatingState>()(
  persist(
    (set, get) => ({
      ratings: {},

      setRating: (songId, rating) => {
        const key = String(songId);
        const ratings = { ...get().ratings };
        if (!rating || ratings[key] === rating) delete ratings[key]; // 同じ星でリセット
        else ratings[key] = rating;
        set({ ratings });
      },

      getRating: (songId) => get().ratings[String(songId)] ?? 0,
    }),
    {
      name: 'diva-ratings',
      merge: (persisted, current) => ({
        ...current,
        ratings: (persisted as Partial<RatingState> | undefined)?.ratings ?? {},
      }),
    },
  ),
);
