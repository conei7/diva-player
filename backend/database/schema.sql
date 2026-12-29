-- ============================================================
-- VocaDB Recommender - PostgreSQL Schema
-- ============================================================

-- 拡張機能
CREATE EXTENSION IF NOT EXISTS pg_trgm;    -- 文字列類似検索
CREATE EXTENSION IF NOT EXISTS vector;     -- pgvector (オプション: Qdrant側で管理する場合は不要)
CREATE EXTENSION IF NOT EXISTS pgcrypto;  -- gen_random_uuid()

-- ============================================================
-- 楽曲テーブル
-- ============================================================
CREATE TABLE IF NOT EXISTS songs (
    id              INTEGER PRIMARY KEY,
    name            TEXT NOT NULL,
    name_en         TEXT,
    artist_string   TEXT,
    length_seconds  INTEGER,
    song_type       TEXT,   -- Original / Cover / Remix / Other
    publish_date    DATE,
    rating_score    REAL DEFAULT 0,
    rating_count    INTEGER DEFAULT 0,
    favorited_times INTEGER DEFAULT 0,
    bpm             REAL,
    original_version_id INTEGER,
    is_self_cover   BOOLEAN NOT NULL DEFAULT FALSE,
    raw_json        JSONB,
    synced_at       TIMESTAMPTZ DEFAULT now(),
    CONSTRAINT songs_song_type_check CHECK (song_type IN ('Original','Cover','Remix','Remaster','Arrangement','Mashup','MusicPV','DramaPV','Instrumental','Other','Unspecified'))
);

-- External view counts are maintained by diva-data-pipeline.  Keep these
-- columns ahead of the indexes below so a brand-new PostgreSQL volume can
-- apply this schema without referencing columns that do not exist yet.
ALTER TABLE songs
    ADD COLUMN IF NOT EXISTS youtube_views BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS nico_views BIGINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS songs_publish_date_idx ON songs (publish_date);
-- The recommendation fallback reads only these columns per song (migration 0037).
CREATE INDEX IF NOT EXISTS songs_id_date_type_cover_idx
    ON songs (id)
    INCLUDE (publish_date, song_type);
CREATE INDEX IF NOT EXISTS songs_favorited_idx    ON songs (favorited_times DESC);
CREATE INDEX IF NOT EXISTS songs_type_idx         ON songs (song_type);
CREATE INDEX IF NOT EXISTS songs_favorited_search_idx
    ON songs (favorited_times DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS songs_youtube_views_search_idx
    ON songs (youtube_views DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS songs_nico_views_search_idx
    ON songs (nico_views DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS songs_total_views_search_idx
    ON songs ((COALESCE(youtube_views, 0) + COALESCE(nico_views, 0)) DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS songs_rating_search_idx
    ON songs (rating_score DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS songs_publish_date_search_idx
    ON songs (publish_date DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS songs_name_trgm_idx
    ON songs USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS songs_name_en_trgm_idx
    ON songs USING gin (name_en gin_trgm_ops);
CREATE INDEX IF NOT EXISTS songs_artist_string_trgm_idx
    ON songs USING gin (artist_string gin_trgm_ops);
CREATE INDEX IF NOT EXISTS songs_original_version_idx
    ON songs (original_version_id)
    WHERE original_version_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS songs_self_cover_idx
    ON songs (id)
    WHERE is_self_cover = TRUE;

-- Recommendation hydration must not detoast each song's complete VocaDB
-- response just to obtain album relationships.  `ordinal` is the original
-- one-based JSON array position; gaps and duplicate album IDs are intentional
-- so the normalized projection has the exact legacy ordering semantics.
CREATE TABLE IF NOT EXISTS song_album_links (
    song_id   INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
    ordinal   INTEGER NOT NULL CHECK (ordinal > 0),
    album_id  INTEGER NOT NULL,
    PRIMARY KEY (song_id, ordinal)
);

-- Keep the normalized relation in the same transaction as raw_json.  Older
-- step-00 clients did not request VocaDB's optional Albums component.  A
-- non-owner INSERT without that key fails closed; an UPDATE copies it from OLD.
-- The AFTER invocation then normalizes the complete value.  New clients always
-- send the key; explicit empty/null/non-array remains authoritative empty data.
CREATE OR REPLACE FUNCTION sync_song_album_links_from_raw_json_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
    IF TG_WHEN = 'BEFORE' THEN
        IF TG_OP = 'INSERT' THEN
            IF jsonb_typeof(NEW.raw_json) = 'object'
               AND NOT (NEW.raw_json ? 'albums')
               AND to_regrole(CURRENT_USER)::OID <> (
                   SELECT relation.relowner
                   FROM pg_class relation
                   WHERE relation.oid = 'public.songs'::regclass
               ) THEN
                RAISE EXCEPTION
                    'non-owner song INSERT must include an explicit albums key'
                    USING ERRCODE = '23514';
            END IF;
        ELSIF TG_OP = 'UPDATE' THEN
            IF jsonb_typeof(NEW.raw_json) = 'object'
               AND NOT (NEW.raw_json ? 'albums')
               AND jsonb_typeof(OLD.raw_json) = 'object'
               AND OLD.raw_json ? 'albums' THEN
                NEW.raw_json := NEW.raw_json || jsonb_build_object(
                    'albums', OLD.raw_json -> 'albums'
                );
            END IF;
        END IF;
        RETURN NEW;
    END IF;

    DELETE FROM public.song_album_links
    WHERE song_id = NEW.id;

    INSERT INTO public.song_album_links (song_id, ordinal, album_id)
    SELECT NEW.id,
           album.ordinal::INTEGER,
           (album.value ->> 'id')::INTEGER
    FROM jsonb_array_elements(
        CASE
            WHEN jsonb_typeof(NEW.raw_json -> 'albums') = 'array'
                THEN NEW.raw_json -> 'albums'
            ELSE '[]'::jsonb
        END
    ) WITH ORDINALITY AS album(value, ordinal)
    WHERE album.value ->> 'id' ~ '^[0-9]+$';

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION sync_song_album_links_from_raw_json_v1() FROM PUBLIC;

CREATE OR REPLACE TRIGGER song_album_insert_guard_v1
BEFORE INSERT ON songs
FOR EACH ROW
EXECUTE FUNCTION sync_song_album_links_from_raw_json_v1();

CREATE OR REPLACE TRIGGER song_album_key_preserve_v1
BEFORE UPDATE OF raw_json ON songs
FOR EACH ROW
EXECUTE FUNCTION sync_song_album_links_from_raw_json_v1();

CREATE OR REPLACE TRIGGER song_album_links_sync_v1
AFTER INSERT OR UPDATE OF raw_json ON songs
FOR EACH ROW
EXECUTE FUNCTION sync_song_album_links_from_raw_json_v1();

-- Heuristic discovery quality signals are refreshed by diva-data-pipeline.
CREATE TABLE IF NOT EXISTS song_discovery_quality (
    song_id             INTEGER PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE,
    quality_score       REAL NOT NULL DEFAULT 0.5,
    duration_score      REAL NOT NULL DEFAULT 0.5,
    support_score       REAL NOT NULL DEFAULT 0,
    tag_support_score   REAL NOT NULL DEFAULT 0,
    producer_score      REAL NOT NULL DEFAULT 0,
    original_pv_score   REAL NOT NULL DEFAULT 0,
    nico_presence_score REAL NOT NULL DEFAULT 0,
    negative_penalty    REAL NOT NULL DEFAULT 0,
    reason_codes        TEXT[] NOT NULL DEFAULT '{}',
    discovery_eligible  BOOLEAN NOT NULL DEFAULT TRUE,
    eligibility_reason_codes TEXT[] NOT NULL DEFAULT ARRAY['legacy_unclassified']::text[],
    model_version       TEXT NOT NULL DEFAULT 'heuristic-v3',
    computed_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The pipeline rewrites only changed rows, so vacuum by count to keep the
-- visibility map current for index-only scans (see migration 0036).
ALTER TABLE song_discovery_quality SET (
    autovacuum_vacuum_scale_factor = 0.01,
    autovacuum_vacuum_threshold = 1000
);

-- Only the explicitly promoted discovery-quality model may write rows.  This
-- protects current classifications from scheduled jobs running an old
-- checkout.  A new model revision must first be promoted by a DB migration;
-- reverting logic should use a new revision rather than lowering this value.
CREATE TABLE IF NOT EXISTS discovery_quality_model_policy (
    singleton              BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    expected_model_version TEXT NOT NULL,
    expected_revision      INTEGER NOT NULL CHECK (expected_revision > 0),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT discovery_quality_model_policy_version_check
        CHECK (expected_model_version = 'heuristic-v' || expected_revision::text)
);

CREATE OR REPLACE FUNCTION enforce_discovery_quality_policy_revision()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.expected_revision < OLD.expected_revision THEN
        RAISE EXCEPTION
            'discovery quality model policy cannot move backward from revision % to %',
            OLD.expected_revision,
            NEW.expected_revision
            USING ERRCODE = '23514',
                  HINT = 'Promote a new revision even when restoring earlier scoring logic.';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS discovery_quality_policy_revision_guard
    ON discovery_quality_model_policy;
CREATE TRIGGER discovery_quality_policy_revision_guard
BEFORE UPDATE ON discovery_quality_model_policy
FOR EACH ROW
EXECUTE FUNCTION enforce_discovery_quality_policy_revision();

INSERT INTO discovery_quality_model_policy (
    singleton,
    expected_model_version,
    expected_revision
)
VALUES (TRUE, 'heuristic-v3', 3)
ON CONFLICT (singleton) DO UPDATE
SET expected_model_version = EXCLUDED.expected_model_version,
    expected_revision = EXCLUDED.expected_revision,
    updated_at = now()
WHERE discovery_quality_model_policy.expected_revision < EXCLUDED.expected_revision;

CREATE OR REPLACE FUNCTION enforce_discovery_quality_model_version()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    expected_version TEXT;
    unexpected_version TEXT;
BEGIN
    SELECT expected_model_version
    INTO expected_version
    FROM discovery_quality_model_policy
    WHERE singleton = TRUE
    FOR SHARE;

    IF expected_version IS NULL THEN
        RAISE EXCEPTION 'discovery quality model policy is missing'
            USING ERRCODE = '55000';
    END IF;

    SELECT model_version
    INTO unexpected_version
    FROM new_quality_rows
    WHERE model_version IS DISTINCT FROM expected_version
    LIMIT 1;

    IF unexpected_version IS NOT NULL THEN
        RAISE EXCEPTION
            'discovery quality model version % is not allowed; expected %',
            unexpected_version,
            expected_version
            USING ERRCODE = '23514',
                  HINT = 'Deploy the matching pipeline checkout or promote a newer model with a DB migration.';
    END IF;

    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS song_discovery_quality_model_version_guard
    ON song_discovery_quality;
DROP TRIGGER IF EXISTS song_discovery_quality_model_version_insert_guard
    ON song_discovery_quality;
DROP TRIGGER IF EXISTS song_discovery_quality_model_version_update_guard
    ON song_discovery_quality;
CREATE TRIGGER song_discovery_quality_model_version_insert_guard
AFTER INSERT ON song_discovery_quality
REFERENCING NEW TABLE AS new_quality_rows
FOR EACH STATEMENT
EXECUTE FUNCTION enforce_discovery_quality_model_version();
CREATE TRIGGER song_discovery_quality_model_version_update_guard
AFTER UPDATE ON song_discovery_quality
REFERENCING NEW TABLE AS new_quality_rows
FOR EACH STATEMENT
EXECUTE FUNCTION enforce_discovery_quality_model_version();

CREATE INDEX IF NOT EXISTS song_discovery_quality_score_idx
    ON song_discovery_quality (quality_score DESC);
CREATE INDEX IF NOT EXISTS song_discovery_eligible_score_idx
    ON song_discovery_quality (quality_score DESC, song_id)
    WHERE discovery_eligible = TRUE;
CREATE INDEX IF NOT EXISTS song_discovery_eligible_song_idx
    ON song_discovery_quality (song_id)
    WHERE discovery_eligible;

CREATE TABLE IF NOT EXISTS view_history (
    id              BIGSERIAL PRIMARY KEY,
    song_id         INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
    recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    recorded_date   DATE,
    youtube_views   BIGINT NOT NULL DEFAULT 0,
    nico_views      BIGINT NOT NULL DEFAULT 0,
    youtube_observed BOOLEAN NOT NULL DEFAULT FALSE,
    nico_observed    BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS view_history_song_date_idx
    ON view_history (song_id, recorded_at ASC);
CREATE INDEX IF NOT EXISTS view_history_song_recorded_cover_idx
    ON view_history (song_id, recorded_at DESC)
    INCLUDE (youtube_views, nico_views);

-- Supports the time-window baseline used by the trending ranking.
CREATE INDEX IF NOT EXISTS view_history_recorded_song_idx
    ON view_history (recorded_at ASC, song_id);

CREATE UNIQUE INDEX IF NOT EXISTS view_history_song_recorded_date_idx
    ON view_history (song_id, recorded_date)
    WHERE recorded_date IS NOT NULL;

-- Monthly empirical YouTube/NicoNico conversion profiles used by discovery rankings.
CREATE TABLE IF NOT EXISTS platform_view_weight_profiles (
    id              BIGSERIAL PRIMARY KEY,
    profile_month   DATE NOT NULL UNIQUE,
    fallback_weight DOUBLE PRECISION NOT NULL,
    max_weight      DOUBLE PRECISION NOT NULL DEFAULT 25.0,
    song_count      INTEGER NOT NULL DEFAULT 0,
    youtube_total   NUMERIC NOT NULL DEFAULT 0,
    nico_total      NUMERIC NOT NULL DEFAULT 0,
    computed_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS platform_view_weight_bands (
    profile_id      BIGINT NOT NULL REFERENCES platform_view_weight_profiles(id) ON DELETE CASCADE,
    youtube_min    BIGINT NOT NULL,
    sample_count   INTEGER NOT NULL,
    median_ratio   DOUBLE PRECISION NOT NULL,
    lower_quartile DOUBLE PRECISION NOT NULL,
    upper_quartile DOUBLE PRECISION NOT NULL,
    applied_weight DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (profile_id, youtube_min)
);

CREATE INDEX IF NOT EXISTS platform_view_weight_profiles_latest_idx
    ON platform_view_weight_profiles (profile_month DESC);

-- ============================================================
-- アーティストテーブル
-- ============================================================
CREATE TABLE IF NOT EXISTS artists (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    name_en     TEXT,
    artist_type TEXT,   -- Producer, Vocaloid, UTAU, CeVIO, SynthesizerV, etc.
    synced_at   TIMESTAMPTZ DEFAULT now()
);

-- ============================================================
-- 楽曲-アーティスト関係
-- ============================================================
CREATE TABLE IF NOT EXISTS song_artists (
    song_id        INTEGER REFERENCES songs(id) ON DELETE CASCADE,
    artist_id      INTEGER REFERENCES artists(id) ON DELETE CASCADE,
    roles          TEXT[],    -- ['Composer','Arranger','Lyricist','Instrumentalist','Vocalist',...]
    is_vocalist    BOOLEAN DEFAULT FALSE,
    is_producer    BOOLEAN DEFAULT FALSE,
    PRIMARY KEY (song_id, artist_id)
);

CREATE INDEX IF NOT EXISTS sa_artist_idx    ON song_artists (artist_id);
CREATE INDEX IF NOT EXISTS sa_producer_idx  ON song_artists (artist_id) WHERE is_producer = TRUE;
CREATE INDEX IF NOT EXISTS sa_vocalist_idx  ON song_artists (artist_id) WHERE is_vocalist = TRUE;
CREATE INDEX IF NOT EXISTS song_artists_producer_song_idx
    ON song_artists (song_id, artist_id)
    WHERE is_producer = TRUE;
CREATE INDEX IF NOT EXISTS song_artists_vocalist_song_idx
    ON song_artists (song_id, artist_id)
    WHERE is_vocalist = TRUE;

-- ============================================================
-- タグテーブル (階層構造あり)
-- ============================================================
CREATE TABLE IF NOT EXISTS tags (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL UNIQUE,
    category    TEXT,       -- Genre / Subjective / Instrumental / Other
    parent_id   INTEGER REFERENCES tags(id)
);

CREATE INDEX IF NOT EXISTS tags_parent_idx ON tags (parent_id);

-- ============================================================
-- 楽曲-タグ関係 (タグの出現頻度付き)
-- ============================================================
CREATE TABLE IF NOT EXISTS song_tags (
    song_id     INTEGER REFERENCES songs(id) ON DELETE CASCADE,
    tag_id      INTEGER REFERENCES tags(id)  ON DELETE CASCADE,
    tag_count   INTEGER DEFAULT 1,  -- タグを付けたユーザー数
    PRIMARY KEY (song_id, tag_id)
);

CREATE INDEX IF NOT EXISTS st_tag_idx  ON song_tags (tag_id);
CREATE INDEX IF NOT EXISTS st_song_idx ON song_tags (song_id);
-- Tag-similarity candidates read only this index (see migration 0035).
CREATE INDEX IF NOT EXISTS song_tags_tag_cover_idx
    ON song_tags (tag_id)
    INCLUDE (song_id, tag_count);
-- The daily sync adds few rows, so vacuum by count to keep the visibility
-- map current for index-only scans.
ALTER TABLE song_tags SET (
    autovacuum_vacuum_insert_scale_factor = 0,
    autovacuum_vacuum_insert_threshold = 1000
);

-- Search-only lyric index. Full lyrics are not returned by the public API.
CREATE TABLE IF NOT EXISTS song_lyrics (
    lyric_id          INTEGER PRIMARY KEY,
    song_id           INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
    culture_codes     TEXT[] NOT NULL DEFAULT '{}',
    translation_type  TEXT,
    source             TEXT,
    source_url         TEXT,
    value              TEXT NOT NULL,
    search_text        TEXT NOT NULL,
    synced_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS song_lyrics_song_idx ON song_lyrics (song_id);
CREATE INDEX IF NOT EXISTS song_lyrics_search_trgm_idx
    ON song_lyrics USING gin (search_text gin_trgm_ops);

-- ============================================================
-- PVテーブル
-- ============================================================
CREATE TABLE IF NOT EXISTS pvs (
    id          SERIAL PRIMARY KEY,
    song_id     INTEGER REFERENCES songs(id) ON DELETE CASCADE,
    service     TEXT NOT NULL,  -- Youtube / NicoNicoDouga / SoundCloud / etc.
    pv_id       TEXT NOT NULL,
    pv_type     TEXT,           -- Original / Reprint / Other
    disabled    BOOLEAN DEFAULT FALSE,
    stats_last_attempt_at TIMESTAMPTZ,
    stats_last_success_at TIMESTAMPTZ,
    stats_consecutive_failures INTEGER NOT NULL DEFAULT 0,
    stats_last_failure_kind TEXT NOT NULL DEFAULT 'none'
        CHECK (stats_last_failure_kind IN ('none', 'missing', 'transient', 'hard')),
    stats_missing_streak INTEGER NOT NULL DEFAULT 0
        CHECK (stats_missing_streak >= 0),
    stats_unavailable_until TIMESTAMPTZ
);

-- A single external PV can be referenced by multiple songs.  Keep this
-- lookup non-unique so collation changes and shared PVs cannot make state
-- updates fail with a stale uniqueness violation.

CREATE INDEX IF NOT EXISTS pvs_song_idx ON pvs (song_id);
CREATE INDEX IF NOT EXISTS pvs_playable_song_idx ON pvs (song_id) WHERE disabled = FALSE;
CREATE INDEX IF NOT EXISTS pvs_playable_song_cover_idx
    ON pvs (song_id)
    INCLUDE (pv_type)
    WHERE disabled = FALSE;
CREATE INDEX IF NOT EXISTS pvs_stats_due_idx
    ON pvs (service, stats_last_success_at ASC NULLS FIRST, song_id)
    WHERE disabled = FALSE;
CREATE INDEX IF NOT EXISTS pvs_unavailable_until_idx
    ON pvs (service, stats_unavailable_until)
    WHERE disabled = FALSE AND stats_unavailable_until IS NOT NULL;
CREATE INDEX IF NOT EXISTS pvs_service_pv_id_lookup_c_idx
    ON pvs (service COLLATE "C", pv_id COLLATE "C");

-- ============================================================
-- YouTubeプレイリスト同期キャッシュ
-- ============================================================
CREATE TABLE IF NOT EXISTS youtube_playlist_cache (
    playlist_id TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    video_ids   JSONB NOT NULL,
    etag        TEXT,
    truncated   BOOLEAN NOT NULL DEFAULT FALSE,
    fetched_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS youtube_playlist_cache_fetched_idx
    ON youtube_playlist_cache (fetched_at);

CREATE TABLE IF NOT EXISTS nico_playlist_cache (
    source_kind TEXT NOT NULL CHECK (source_kind IN ('mylist', 'series')),
    source_id TEXT NOT NULL,
    title TEXT NOT NULL,
    video_ids JSONB NOT NULL,
    truncated BOOLEAN NOT NULL DEFAULT FALSE,
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (source_kind, source_id)
);

CREATE INDEX IF NOT EXISTS nico_playlist_cache_fetched_idx
    ON nico_playlist_cache (fetched_at);

-- ============================================================
-- 特徴量テーブル (Qdrant へのメタデータを補助)
-- ============================================================
CREATE TABLE IF NOT EXISTS song_features (
    song_id             INTEGER PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE,
    -- メタデータ特徴量
    metadata_dim        INTEGER,            -- ベクトル次元数
    metadata_computed   BOOLEAN DEFAULT FALSE,
    -- 音響特徴量
    audio_dim           INTEGER,
    audio_computed      BOOLEAN DEFAULT FALSE,
    -- マルコフ連鎖用
    state_cluster       INTEGER,            -- K-meansクラスタID
    energy              REAL,               -- 0.0 - 1.0
    danceability        REAL,               -- 0.0 - 1.0
    valence             REAL,               -- 0.0 - 1.0 (明るさ)
    computed_at         TIMESTAMPTZ,
    -- 暗黙的フィードバック (再生完了率EMA)
    implicit_score      REAL    DEFAULT 0,  -- -1 (即スキップ) 〜 +1 (完走/ループ)
    implicit_count      INTEGER DEFAULT 0   -- EMAサンプル数
);

-- Derived locally from archived audio. No waveform or audio excerpt is stored.
CREATE TABLE IF NOT EXISTS song_audio_analysis (
    song_id                     INTEGER PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE,
    analysis_version            TEXT NOT NULL,
    bpm                         REAL,
    bpm_alternative             REAL,
    bpm_confidence              REAL NOT NULL DEFAULT 0,
    tempo_stability             REAL NOT NULL DEFAULT 0,
    musical_key                 TEXT,
    key_mode                    TEXT,
    key_confidence              REAL NOT NULL DEFAULT 0,
    energy                      REAL,
    brightness                  REAL,
    percussiveness              REAL,
    chorus_start_seconds        REAL,
    chorus_end_seconds          REAL,
    chorus_confidence           REAL NOT NULL DEFAULT 0,
    chorus_method               TEXT,
    analyzed_duration_seconds   REAL NOT NULL,
    model_versions              JSONB NOT NULL DEFAULT '{}'::jsonb,
    computed_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT song_audio_analysis_bpm_check CHECK (bpm IS NULL OR bpm BETWEEN 20 AND 400),
    CONSTRAINT song_audio_analysis_bpm_alt_check CHECK (bpm_alternative IS NULL OR bpm_alternative BETWEEN 20 AND 400),
    CONSTRAINT song_audio_analysis_bpm_confidence_check CHECK (bpm_confidence BETWEEN 0 AND 1),
    CONSTRAINT song_audio_analysis_tempo_stability_check CHECK (tempo_stability BETWEEN 0 AND 1),
    CONSTRAINT song_audio_analysis_key_mode_check CHECK (key_mode IS NULL OR key_mode IN ('major', 'minor')),
    CONSTRAINT song_audio_analysis_key_confidence_check CHECK (key_confidence BETWEEN 0 AND 1),
    CONSTRAINT song_audio_analysis_energy_check CHECK (energy IS NULL OR energy BETWEEN 0 AND 1),
    CONSTRAINT song_audio_analysis_brightness_check CHECK (brightness IS NULL OR brightness BETWEEN 0 AND 1),
    CONSTRAINT song_audio_analysis_percussiveness_check CHECK (percussiveness IS NULL OR percussiveness BETWEEN 0 AND 1),
    CONSTRAINT song_audio_analysis_chorus_range_check CHECK (
        (chorus_start_seconds IS NULL AND chorus_end_seconds IS NULL)
        OR (
            chorus_start_seconds IS NOT NULL
            AND chorus_end_seconds IS NOT NULL
            AND chorus_start_seconds >= 0
            AND chorus_end_seconds > chorus_start_seconds
            AND chorus_end_seconds <= analyzed_duration_seconds + 1
        )
    ),
    CONSTRAINT song_audio_analysis_chorus_confidence_check CHECK (chorus_confidence BETWEEN 0 AND 1)
);

CREATE INDEX IF NOT EXISTS song_audio_analysis_bpm_idx
    ON song_audio_analysis (bpm)
    WHERE bpm IS NOT NULL;
CREATE INDEX IF NOT EXISTS song_audio_analysis_bpm_alternative_idx
    ON song_audio_analysis (bpm_alternative)
    WHERE bpm_alternative IS NOT NULL;
CREATE INDEX IF NOT EXISTS song_audio_analysis_version_idx
    ON song_audio_analysis (analysis_version, computed_at);
CREATE INDEX IF NOT EXISTS song_audio_analysis_chorus_idx
    ON song_audio_analysis (chorus_confidence DESC, song_id)
    WHERE chorus_start_seconds IS NOT NULL;

CREATE TABLE IF NOT EXISTS song_audio_instruments (
    song_id          INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
    instrument_key   TEXT NOT NULL,
    score            REAL NOT NULL,
    rank             SMALLINT NOT NULL,
    computed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (song_id, instrument_key),
    CONSTRAINT song_audio_instruments_score_check CHECK (score BETWEEN 0 AND 1),
    CONSTRAINT song_audio_instruments_rank_check CHECK (rank BETWEEN 1 AND 100)
);

CREATE INDEX IF NOT EXISTS song_audio_instruments_filter_idx
    ON song_audio_instruments (instrument_key, score DESC, song_id);

-- ============================================================
-- マルコフ連鎖遷移確率テーブル
-- ============================================================
CREATE TABLE IF NOT EXISTS markov_transitions (
    from_state  INTEGER NOT NULL,
    to_state    INTEGER NOT NULL,
    probability REAL    NOT NULL,
    PRIMARY KEY (from_state, to_state)
);

-- ============================================================
-- TF-IDF 事前計算テーブル (検索・特徴量生成の高速化)
-- ============================================================
CREATE TABLE IF NOT EXISTS tag_idf (
    tag_id  INTEGER PRIMARY KEY REFERENCES tags(id),
    idf     REAL NOT NULL   -- log(N / df)
);

-- ============================================================
-- 便利なビュー
-- ============================================================
CREATE OR REPLACE VIEW v_song_producers AS
    SELECT sa.song_id, a.id AS artist_id, a.name AS producer_name
    FROM song_artists sa
    JOIN artists a ON a.id = sa.artist_id
    WHERE sa.is_producer = TRUE;

CREATE OR REPLACE VIEW v_song_vocalists AS
    SELECT sa.song_id, a.id AS artist_id, a.name AS vocalist_name, a.artist_type
    FROM song_artists sa
    JOIN artists a ON a.id = sa.artist_id
    WHERE sa.is_vocalist = TRUE;

-- ============================================================
-- 同期メタテーブル
-- ============================================================
CREATE TABLE IF NOT EXISTS sync_state (
    key         TEXT PRIMARY KEY,
    value       TEXT,
    updated_at  TIMESTAMPTZ DEFAULT now()
);

-- 初期レコード
INSERT INTO sync_state (key, value) VALUES
    ('last_daily_sync', NULL),
    ('dump_imported',   'false')
ON CONFLICT (key) DO NOTHING;
