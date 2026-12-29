-- The recommendation fallback ranks eligible songs by quality and keeps only
-- those published within two years of the seed. Its first step looks up
-- publish_date for about 16k songs, and its exact step reads publish_date and
-- song_type for up to 2,000 more. songs holds raw VocaDB JSON and is 1.1 GB,
-- far larger than shared_buffers, so each lookup lands on a cold heap page.
-- This narrow covering index (about 30 MB) answers both from the index; songs
-- already keeps its visibility map current through its autovacuum settings.
DO $$
DECLARE
    existing_index regclass := to_regclass('public.songs_id_date_type_cover_idx');
BEGIN
    IF existing_index IS NOT NULL AND NOT EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_am a ON a.oid = c.relam
        WHERE i.indexrelid = existing_index
          AND i.indrelid = 'public.songs'::regclass
          AND a.amname = 'btree' AND NOT i.indisunique
          AND i.indisvalid AND i.indisready
          AND i.indexprs IS NULL AND i.indpred IS NULL
          AND i.indnkeyatts = 1 AND i.indnatts = 3
          AND pg_get_indexdef(i.indexrelid, 1, true) = 'id'
          AND pg_get_indexdef(i.indexrelid, 2, true) = 'publish_date'
          AND pg_get_indexdef(i.indexrelid, 3, true) = 'song_type'
    ) THEN
        RAISE EXCEPTION
            'songs_id_date_type_cover_idx exists with invalid or unexpected semantics; inspect and remove it before retrying 0037';
    END IF;
END
$$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS songs_id_date_type_cover_idx
    ON songs (id)
    INCLUDE (publish_date, song_type);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_am a ON a.oid = c.relam
        WHERE i.indexrelid = to_regclass('public.songs_id_date_type_cover_idx')
          AND i.indrelid = 'public.songs'::regclass
          AND a.amname = 'btree' AND NOT i.indisunique
          AND i.indisvalid AND i.indisready
          AND i.indexprs IS NULL AND i.indpred IS NULL
          AND i.indnkeyatts = 1 AND i.indnatts = 3
          AND pg_get_indexdef(i.indexrelid, 1, true) = 'id'
          AND pg_get_indexdef(i.indexrelid, 2, true) = 'publish_date'
          AND pg_get_indexdef(i.indexrelid, 3, true) = 'song_type'
    ) THEN
        RAISE EXCEPTION '0037 did not establish a valid songs_id_date_type_cover_idx';
    END IF;
END
$$;
