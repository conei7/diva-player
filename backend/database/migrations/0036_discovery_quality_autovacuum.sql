-- The pipeline's discovery quality step now writes only the rows whose
-- values changed (diva-data-pipeline ceba1d4).  Before, it rewrote all
-- ~776k rows every day, which both cleared the visibility map and produced
-- enough dead rows to start autovacuum at the default 20% scale factor.
-- With a few changed rows a day the default would almost never run, so the
-- visibility map would stay empty and the recommendation fallback would keep
-- reading the heap row by row.  Vacuum by count instead, as songs does.
ALTER TABLE song_discovery_quality SET (
    autovacuum_vacuum_scale_factor = 0.01,
    autovacuum_vacuum_threshold = 1000
);
