import { useCallback } from 'react';
import { getEnglishTranslations, useLanguageStore, type AppLanguage } from './stores/languageStore';

const messages = {
  ja: {
    navPlaylists: 'プレイリスト',
    sidebarChorus: 'サビ発掘',
    songSearch: '曲名',
    vocalistSearch: 'ボーカル',
    suggestionSong: '曲',
    suggestionVocalist: 'ボーカル',
    categoryRecommended: 'おすすめ',
    noSongsMatchFilters: '条件に合う曲がありません',
    filterRecommended: 'おすすめ',
    vocalistLabel: 'ボーカル',
    pvLinks: '動画',
    // 新しいキーは自分のエリアの区画の中に足す（DESIGN_SPEC §8.2-A）。英語の messages にも同じキーを足す
    // ── foundation ──
    // ── /foundation ──
    // ── area:shell ──
    sidebarChorusShort: 'サビ発掘',
    sidebarPlaylistsShort: 'プレイリスト',
    // 検索履歴の行の「削除」(英語は Remove。共通語彙の「削除」= Delete とは別)
    searchHistoryRemove: '削除',
    // ── /area:shell ──
    // ── area:player ──
    // ── /area:player ──
    // ── area:playlists ──
    // Same Japanese as other source texts but a different English (singular kind, folder, rules, action).
    playlistKindPlaylist: 'プレイリスト',
    playlistUnfiled: '未分類',
    playlistSmartEmpty: '条件に合う曲がありません',
    // ── /area:playlists ──
    // ── area:watch ──
    // ── /area:watch ──
    // ── area:home ──
    // ── /area:home ──
    // ── area:library ──
    // Keys (not source text): settings / home use the same Japanese with other English or may add the same text.
    libraryBackupSave: 'バックアップを保存',
    // ── /area:library ──
    // ── area:discovery ──
    // ── /area:discovery ──
    // ── area:settings ──
    // 他のエリアも原文方式で足しうる汎用の語（同じ日本語で英語が違う・重複キーになる）は settings* のキーにした
    settingsVocalists: 'ボーカル',
    settingsMatchAll: 'すべて含む',
    settingsRecommendations: 'おすすめ',
    settingsSaveBackup: 'バックアップを保存',
    settingsFolders: 'フォルダー',
    // ── /area:settings ──
  }
} as const;

export type TranslationKey = keyof typeof messages.ja;

export function translate(
  language: AppLanguage,
  key: TranslationKey,
  values: Record<string, string | number> = {},
): string {
  const englishMessages = language === 'en' ? getEnglishTranslations()?.messages : undefined;
  let message: string = englishMessages?.[key] ?? messages.ja[key];
  for (const [name, value] of Object.entries(values)) {
    message = message.replaceAll(`{${name}}`, String(value));
  }
  return message;
}

export function translateSourceText(
  language: AppLanguage,
  source: string,
  values: Record<string, string | number> = {},
): string {
  const englishSourceText = language === 'en' ? getEnglishTranslations()?.englishSourceText : undefined;
  let message = englishSourceText?.[source] ?? source;
  for (const [name, value] of Object.entries(values)) {
    message = message.replaceAll(`{${name}}`, String(value));
  }
  return message;
}

export function useTranslate() {
  const language = useLanguageStore(state => state.language);
  return useCallback(
    (key: TranslationKey, values?: Record<string, string | number>) => translate(language, key, values),
    [language],
  );
}

export function useTranslateSourceText() {
  const language = useLanguageStore(state => state.language);
  return useCallback(
    (source: string, values?: Record<string, string | number>) => translateSourceText(language, source, values),
    [language],
  );
}
