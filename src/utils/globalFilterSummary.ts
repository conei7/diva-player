import type { GlobalFilterSettings } from '../stores/globalFilterStore';
import type { AppLanguage } from '../stores/languageStore';
import { songTypeLabel } from './songMeta';

// What the top bar shows about the display filters. Kept apart from globalFilters.ts so the shell
// does not load the song filters at startup (DESIGN_SPEC §1-12).

/** 再生数・曲種フィルターに条件が入力されているか。クールダウン等は含めない。 */
export function hasConfiguredSongFilters(settings: GlobalFilterSettings): boolean {
  return settings.minYoutubeViews > 0
    || settings.minNicoViews > 0
    || settings.excludedSongTypes.length > 0
    || settings.excludeSelfCovers
    || settings.vocalistFilters.length > 0;
}

/** 現在、再生数・曲種フィルターが実際に表示結果へ適用されているか。 */
export function isGlobalSongFilterActive(settings: GlobalFilterSettings): boolean {
  return settings.enabled && hasConfiguredSongFilters(settings);
}

export function isDiscoveryFilterActive(settings: GlobalFilterSettings): boolean {
  return isGlobalSongFilterActive(settings)
    || settings.cooldownHours > 0
    || settings.excludeRatedFromDiscovery;
}

/** 「最近聴いた曲を除く」の期間: 1時間 / 24時間 / 3日 / 7日（英語 1 hour / 1 day / 3 days / 7 days）。 */
export function formatCooldownDuration(hours: number, language: AppLanguage = 'ja'): string {
  const value = Number.isFinite(hours) ? Math.max(0, Math.round(hours)) : 0;
  if (language === 'en') {
    if (value > 0 && value % 24 === 0) {
      const days = value / 24;
      return days === 1 ? '1 day' : `${days} days`;
    }
    return value === 1 ? '1 hour' : `${value} hours`;
  }
  return value >= 48 && value % 24 === 0 ? `${value / 24}日` : `${value}時間`;
}

/** Vocalist names as the user picked them (voicebank variants collapse into their group). */
function summarizedVocalistNames(settings: GlobalFilterSettings): string[] {
  return settings.vocalistFilters
    .filter((filter, index, all) => (
      !filter.variantGroup
      || all.findIndex(candidate => candidate.variantGroup === filter.variantGroup) === index
    ))
    .map(filter => filter.variantGroup ?? filter.name);
}

const VOCALIST_MATCH_LABELS: Record<GlobalFilterSettings['vocalistMatchMode'], { ja: string; en: string }> = {
  Any: { ja: 'いずれかを含む', en: 'Any of these' },
  All: { ja: 'すべて含む', en: 'All of these' },
  Exact: { ja: 'このボーカルだけ', en: 'Only these' },
};

/** 表示フィルターの要約（設定・上部バーで共通）。言語ごとの文はこの関数の中で作る。 */
export function getGlobalFilterSummary(settings: GlobalFilterSettings, language: AppLanguage = 'ja'): string[] {
  const en = language === 'en';
  const summary: string[] = [];
  if (settings.enabled && settings.minYoutubeViews > 0) {
    summary.push(en
      ? `YouTube ≥ ${settings.minYoutubeViews.toLocaleString('en-US')} views`
      : `YouTube ${settings.minYoutubeViews.toLocaleString('ja-JP')}以上`);
  }
  if (settings.enabled && settings.minNicoViews > 0) {
    summary.push(en
      ? `Niconico ≥ ${settings.minNicoViews.toLocaleString('en-US')} views`
      : `ニコニコ ${settings.minNicoViews.toLocaleString('ja-JP')}以上`);
  }
  if (settings.enabled && (settings.excludedSongTypes.length > 0 || settings.excludeSelfCovers)) {
    // 設定の「除外する種類」のチップと同じ名前（songTypeLabel）・同じ並びにそろえる
    const labels = settings.excludedSongTypes.map(type => songTypeLabel(type, language));
    if (settings.excludeSelfCovers) labels.push(en ? 'Self-cover' : 'セルフカバー');
    summary.push(en ? `${labels.join(', ')} excluded` : `${labels.join('・')}を除外`);
  }
  if (settings.enabled && settings.vocalistFilters.length > 0) {
    const names = summarizedVocalistNames(settings);
    // 1人の時は一致方法に意味がないので付けない
    const mode = names.length > 1 ? VOCALIST_MATCH_LABELS[settings.vocalistMatchMode] ?? VOCALIST_MATCH_LABELS.Any : null;
    if (en) {
      summary.push(`${names.length > 1 ? 'Vocalists' : 'Vocalist'}: ${names.join(', ')}${mode ? ` (${mode.en})` : ''}`);
    } else {
      summary.push(`ボーカル: ${names.join('・')}${mode ? `（${mode.ja}）` : ''}`);
    }
  }
  if (settings.cooldownHours > 0) {
    const duration = formatCooldownDuration(settings.cooldownHours, language);
    summary.push(en ? `Skip recently played (${duration})` : `最近聴いた曲を除く（${duration}）`);
  }
  if (settings.excludeRatedFromDiscovery) summary.push(en ? 'Skip rated songs' : '評価した曲を除く');
  return summary;
}
