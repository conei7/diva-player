-- Tag-similarity candidates read every song_tags row of the seed's tags (up
-- to about 130k rows). st_tag_idx sends each row to a scattered heap page, so
-- a cold request read most of the table and took about 2 s. This covering
-- index lets the query read only the index.
--
-- Index-only scans also need the visibility map, which song_tags has never
-- had: its only vacuum ran during the October restore, and the default insert
-- threshold (20% of 1.5M rows) is never reached by the daily sync. A zero
-- insert scale factor lets autovacuum run after every 1,000 inserted rows,
-- which also covers the rows already inserted since October.
DO $$
DECLARE
    existing_index regclass := to_regclass('public.song_tags_tag_cover_idx');
BEGIN
    IF existing_index IS NOT NULL AND NOT EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_am a ON a.oid = c.relam
        WHERE i.indexrelid = existing_index
          AND i.indrelid = 'public.song_tags'::regclass
          AND a.amname = 'btree' AND NOT i.indisunique
          AND i.indisvalid AND i.indisready
          AND i.indexprs IS NULL AND i.indpred IS NULL
          AND i.indnkeyatts = 1 AND i.indnatts = 3
          AND pg_get_indexdef(i.indexrelid, 1, true) = 'tag_id'
          AND pg_get_indexdef(i.indexrelid, 2, true) = 'song_id'
          AND pg_get_indexdef(i.indexrelid, 3, true) = 'tag_count'
    ) THEN
        RAISE EXCEPTION
            'song_tags_tag_cover_idx exists with invalid or unexpected semantics; inspect and remove it before retrying 0035';
    END IF;
END
$$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS song_tags_tag_cover_idx
    ON song_tags (tag_id)
    INCLUDE (song_id, tag_count);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_am a ON a.oid = c.relam
        WHERE i.indexrelid = to_regclass('public.song_tags_tag_cover_idx')
          AND i.indrelid = 'public.song_tags'::regclass
          AND a.amname = 'btree' AND NOT i.indisunique
          AND i.indisvalid AND i.indisready
          AND i.indexprs IS NULL AND i.indpred IS NULL
          AND i.indnkeyatts = 1 AND i.indnatts = 3
          AND pg_get_indexdef(i.indexrelid, 1, true) = 'tag_id'
          AND pg_get_indexdef(i.indexrelid, 2, true) = 'song_id'
          AND pg_get_indexdef(i.indexrelid, 3, true) = 'tag_count'
    ) THEN
        RAISE EXCEPTION '0035 did not establish a valid song_tags_tag_cover_idx';
    END IF;
END
$$;

ALTER TABLE song_tags SET (
    autovacuum_vacuum_insert_scale_factor = 0,
    autovacuum_vacuum_insert_threshold = 1000
);
