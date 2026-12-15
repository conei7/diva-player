using System.Runtime.CompilerServices;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class RecommendationSongInfoSqlContractTests
{
    [Fact]
    public void SongInfoHydration_ReadsIndexedTablesNotRawJson()
    {
        var hydration = DbServiceSource.Member(
            DbServiceSource.Read(),
            "public async Task<SongInfo[]> GetSongInfoBatchAsync(");

        // RecommendationSqlLiveTests checks what the query returns. This
        // checks only that it stays on the indexed tables and off raw_json.
        Assert.Contains("FROM song_album_links album_link", hydration);
        Assert.DoesNotContain("FROM song_features audio_features", hydration);
        Assert.DoesNotContain("raw_json", hydration);
        Assert.DoesNotContain("jsonb_array_elements", hydration);
        Assert.Contains("WHERE s.id = ANY($1)", hydration);
    }

    [Fact]
    public void SongInfoHydration_KeepsEachExistsAPerRowProbe()
    {
        var hydration = DbServiceSource.Member(
            DbServiceSource.Read(),
            "public async Task<SongInfo[]> GetSongInfoBatchAsync(");

        // A hashed EXISTS reads every vocalist credit for a large batch. The
        // OFFSET 0 fence keeps the three flags as per-song index probes.
        foreach (var flag in new[] { "has_core_voice_synth", "has_playable_pv", "has_original_pv" })
        {
            var end = hydration.IndexOf($") AS {flag}", StringComparison.Ordinal);
            Assert.True(end >= 0, $"Missing flag: {flag}");
            var start = hydration.LastIndexOf("EXISTS (", end, StringComparison.Ordinal);
            Assert.True(start >= 0, $"Missing EXISTS for {flag}");
            Assert.Contains("OFFSET 0", hydration[start..end]);
        }
    }

    [Fact]
    public void MetadataRelationshipScore_UsesDoublePrecisionLogarithms()
    {
        var relationshipQuery = DbServiceSource.Member(
            DbServiceSource.Read(),
            "public async Task<int[]> GetMetadataRelationshipCandidateIdsAsync(");
        var scoredCandidates = ExtractBetween(
            relationshipQuery,
            "scored_candidates AS MATERIALIZED (",
            "            SELECT ranked_candidate.song_id");

        // A bare 1.0 is numeric, and LN over numeric is far slower per row.
        Assert.Contains("LN(1.0::double precision + LEAST(candidate_tag.tag_count, 20))", scoredCandidates);
        Assert.Contains("LN(2.0::double precision + frequency.frequency)", scoredCandidates);
        Assert.DoesNotContain("LN(1.0 +", scoredCandidates);
        Assert.DoesNotContain("LN(2.0 +", scoredCandidates);
    }

    [Fact]
    public void MetadataRelationshipCache_IsScopedToPublicationGeneration()
    {
        var first = DbService.MetadataRelationshipCacheKey("generation-a", 368, 300);
        var second = DbService.MetadataRelationshipCacheKey("generation-b", 368, 300);

        Assert.Equal("publication:generation-a:metadata-relationship:368:300", first);
        Assert.NotEqual(first, second);
    }

    [Fact]
    public void MetadataRelationshipQuery_ScoresOnceThenProbesEligibilityInRankOrder()
    {
        var schema = ReadRepositoryFile("backend", "database", "schema.sql");
        var relationshipQuery = DbServiceSource.Member(
            DbServiceSource.Read(),
            "public async Task<int[]> GetMetadataRelationshipCandidateIdsAsync(");
        var scoredCandidates = ExtractBetween(
            relationshipQuery,
            "scored_candidates AS MATERIALIZED (",
            "            SELECT ranked_candidate.song_id");
        var eligibleRanking = relationshipQuery[
            relationshipQuery.IndexOf("            SELECT ranked_candidate.song_id", StringComparison.Ordinal)..];

        // RecommendationSqlLiveTests checks the order and which songs are kept.
        // This checks only the plan: score every candidate once without the
        // quality table, then probe eligibility row by row in rank order.
        Assert.Contains("GROUP BY candidate_tag.song_id", scoredCandidates);
        Assert.DoesNotContain("song_discovery_quality", scoredCandidates);

        Assert.Contains("FROM scored_candidates candidate", eligibleRanking);
        Assert.Contains("JOIN LATERAL (", eligibleRanking);
        Assert.Contains("WHERE quality.song_id = ranked_candidate.song_id", eligibleRanking);
        Assert.Contains("LIMIT 1\n                OFFSET 0", eligibleRanking);
        Assert.Equal(
            2,
            eligibleRanking.Split("OFFSET 0", StringSplitOptions.None).Length - 1);
        Assert.Equal(
            1,
            relationshipQuery.Split(
                "FROM song_discovery_quality quality",
                StringSplitOptions.None).Length - 1);
        Assert.DoesNotContain("JOIN song_discovery_quality quality", relationshipQuery);
        Assert.Contains(
            "CREATE INDEX IF NOT EXISTS song_discovery_eligible_song_idx\n" +
            "    ON song_discovery_quality (song_id)\n" +
            "    WHERE discovery_eligible;",
            schema);

        var rankedSource = eligibleRanking.IndexOf(
            "FROM scored_candidates candidate",
            StringComparison.Ordinal);
        var rankedOrder = eligibleRanking.IndexOf(
            "candidate.relationship_score DESC",
            rankedSource,
            StringComparison.Ordinal);
        var rankedFence = eligibleRanking.IndexOf(
            "OFFSET 0",
            rankedOrder,
            StringComparison.Ordinal);
        var lateralProbe = eligibleRanking.IndexOf(
            "JOIN LATERAL (",
            rankedFence,
            StringComparison.Ordinal);
        var eligibilityLookup = eligibleRanking.IndexOf(
            "FROM song_discovery_quality quality",
            lateralProbe,
            StringComparison.Ordinal);
        var probeLimit = eligibleRanking.IndexOf(
            "LIMIT 1",
            eligibilityLookup,
            StringComparison.Ordinal);
        var probeFence = eligibleRanking.IndexOf(
            "OFFSET 0",
            probeLimit,
            StringComparison.Ordinal);
        var resultLimit = eligibleRanking.IndexOf(
            "LIMIT $2",
            probeFence,
            StringComparison.Ordinal);

        Assert.True(rankedSource >= 0);
        Assert.True(rankedOrder > rankedSource);
        Assert.True(rankedFence > rankedOrder);
        Assert.True(lateralProbe > rankedFence);
        Assert.True(eligibilityLookup > lateralProbe);
        Assert.True(probeLimit > eligibilityLookup);
        Assert.True(probeFence > probeLimit);
        Assert.True(resultLimit > probeFence);
    }

    [Fact]
    public void SongTagsCoverIndexMigration_IsConcurrentAndKeepsTheVisibilityMapCurrent()
    {
        var schema = ReadRepositoryFile("backend", "database", "schema.sql");
        var migration = ReadRepositoryFile(
            "backend", "database", "migrations", "0035_song_tags_tag_cover_index.sql");
        var manifest = ReadRepositoryFile(
            "backend", "database", "migrations", "migration-manifest.tsv");

        // Index-only scans need both the index and a current visibility map.
        Assert.Contains("CREATE INDEX IF NOT EXISTS song_tags_tag_cover_idx", schema);
        Assert.Contains("CREATE INDEX CONCURRENTLY IF NOT EXISTS song_tags_tag_cover_idx", migration);
        foreach (var source in new[] { schema, migration })
        {
            Assert.Contains("ON song_tags (tag_id)\n    INCLUDE (song_id, tag_count);", source);
            Assert.Contains("autovacuum_vacuum_insert_scale_factor = 0,", source);
            Assert.Contains("autovacuum_vacuum_insert_threshold = 1000", source);
        }
        Assert.Contains("0035 did not establish a valid song_tags_tag_cover_idx", migration);
        Assert.Contains("0035_song_tags_tag_cover_index.sql|non-transactional|", manifest);
    }

    [Fact]
    public void DiscoveryQualityMigration_VacuumsByCount()
    {
        var schema = ReadRepositoryFile("backend", "database", "schema.sql");
        var migration = ReadRepositoryFile(
            "backend", "database", "migrations", "0036_discovery_quality_autovacuum.sql");
        var manifest = ReadRepositoryFile(
            "backend", "database", "migrations", "migration-manifest.tsv");

        // The pipeline rewrites only changed rows, so the default 20% scale
        // factor would almost never vacuum and the visibility map would stay
        // empty for the fallback's index-only scans.
        foreach (var source in new[] { schema, migration })
        {
            Assert.Contains(
                "ALTER TABLE song_discovery_quality SET (\n"
                + "    autovacuum_vacuum_scale_factor = 0.01,\n"
                + "    autovacuum_vacuum_threshold = 1000\n);",
                source);
        }
        Assert.Contains("0036_discovery_quality_autovacuum.sql|atomic|", manifest);
    }

    [Fact]
    public void SongsDateTypeCoverMigration_IsConcurrentAndFailClosed()
    {
        var schema = ReadRepositoryFile("backend", "database", "schema.sql");
        var migration = ReadRepositoryFile(
            "backend", "database", "migrations", "0037_songs_id_date_type_cover_index.sql");
        var manifest = ReadRepositoryFile(
            "backend", "database", "migrations", "migration-manifest.tsv");

        // The fallback's per-song date and type lookups stay off the 1 GB heap.
        Assert.Contains("CREATE INDEX IF NOT EXISTS songs_id_date_type_cover_idx", schema);
        Assert.Contains(
            "CREATE INDEX CONCURRENTLY IF NOT EXISTS songs_id_date_type_cover_idx",
            migration);
        foreach (var source in new[] { schema, migration })
            Assert.Contains("ON songs (id)\n    INCLUDE (publish_date, song_type);", source);
        Assert.Contains("0037 did not establish a valid songs_id_date_type_cover_idx", migration);
        Assert.Contains("0037_songs_id_date_type_cover_index.sql|non-transactional|", manifest);
    }

    [Fact]
    public void CoveringIndexMigration_IsConcurrentAndFailClosed()
    {
        var schema = ReadRepositoryFile("backend", "database", "schema.sql");
        var migration = ReadRepositoryFile(
            "backend", "database", "migrations", "0022_recommendation_song_info_covering_indexes.sql");

        foreach (var indexName in new[]
        {
            "song_artists_producer_song_idx",
            "song_artists_vocalist_song_idx",
            "pvs_playable_song_cover_idx",
        })
        {
            Assert.Contains($"CREATE INDEX IF NOT EXISTS {indexName}", schema);
            Assert.Contains($"CREATE INDEX CONCURRENTLY IF NOT EXISTS {indexName}", migration);
        }

        Assert.Contains("INCLUDE (pv_type)", schema);
        Assert.Contains("INCLUDE (pv_type)", migration);
        Assert.Contains("index_state.indisvalid", migration);
        Assert.Contains("index_state.indisready", migration);
        Assert.Contains("index_state.indexprs IS NULL", migration);
        Assert.Contains("access_method.amname = 'btree'", migration);
        Assert.Contains("IS NOT DISTINCT FROM expected.predicate", migration);
    }

    [Fact]
    public void AlbumNormalizationMigration_IsBoundedRetryableAndFailClosed()
    {
        var schema = ReadRepositoryFile("backend", "database", "schema.sql");
        var migration = ReadRepositoryFile(
            "backend", "database", "migrations", "0023_normalize_song_album_links.sql");
        var migrator = ReadRepositoryFile("backend", "database", "migrate.sh");
        var manifest = ReadRepositoryFile(
            "backend", "database", "migrations", "migration-manifest.tsv");

        Assert.Contains("CREATE TABLE IF NOT EXISTS song_album_links", schema);
        Assert.Contains("PRIMARY KEY (song_id, ordinal)", schema);
        Assert.Contains("ordinal   INTEGER NOT NULL CHECK (ordinal > 0)", schema);
        Assert.Contains("CREATE OR REPLACE FUNCTION sync_song_album_links_from_raw_json_v1()", schema);
        Assert.Contains("CREATE OR REPLACE TRIGGER song_album_insert_guard_v1", schema);
        Assert.Contains("CREATE OR REPLACE TRIGGER song_album_key_preserve_v1", schema);
        Assert.Contains("CREATE OR REPLACE TRIGGER song_album_links_sync_v1", schema);
        Assert.Contains("TG_WHEN = 'BEFORE'", schema);
        Assert.Contains("jsonb_typeof(NEW.raw_json) = 'object'", schema);
        Assert.Contains("OLD.raw_json ? 'albums'", schema);
        Assert.Contains("non-owner song INSERT must include an explicit albums key", schema);
        Assert.Contains("NOT (NEW.raw_json ? 'albums')", schema);

        Assert.Contains("pg_try_advisory_lock(hashtext('diva-data-pipeline-publication-v1'))", migration);
        Assert.Contains("pg_try_advisory_lock(hashtext('diva-data-pipeline-child-v1'))", migration);
        Assert.Contains("CREATE OR REPLACE PROCEDURE public.backfill_song_album_links_batch_v1", migration);
        Assert.Contains("DO $backfill_procedure_preflight$", migration);
        Assert.Contains("complete dual-write", migration);
        Assert.Contains("/ 5000", migration);
        Assert.Contains("DELETE FROM public.song_album_links links", migration);
        Assert.Contains("INSERT INTO public.song_album_links (song_id, ordinal, album_id)", migration);
        Assert.Contains("WITH ORDINALITY AS album(value, ordinal)", migration);
        Assert.Contains("album.value ->> 'id' ~ '^[0-9]+$'", migration);
        Assert.Contains("SET statement_timeout = ''120s''", migration);
        Assert.Contains("\\gexec", migration);
        Assert.Contains("EXCEPT", migration);
        Assert.Contains("missing_count <> 0 OR unexpected_count <> 0", migration);
        Assert.Contains("REVOKE ALL ON PROCEDURE", migration);
        Assert.Contains("FROM PUBLIC, diva_api_runtime, diva_pipeline_runtime", migration);
        Assert.Contains("GRANT SELECT ON TABLE public.song_album_links TO diva_api_runtime", migration);
        Assert.Contains("GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.song_album_links", migration);
        Assert.Contains("relation.relowner = (", migration);
        Assert.Contains("NOT trigger_state.tgisinternal", migration);
        Assert.Contains("FROM pg_rewrite rule_state", migration);
        Assert.Contains("CROSS JOIN LATERAL aclexplode", migration);
        Assert.Contains("DO $post_create_acl_validation$", migration);
        Assert.Contains("CREATE OR REPLACE FUNCTION public.sync_song_album_links_from_raw_json_v1()", migration);
        Assert.Contains("SECURITY INVOKER", migration);
        Assert.Contains("jsonb_typeof(NEW.raw_json) = 'object'", migration);
        Assert.Contains("OLD.raw_json ? 'albums'", migration);
        Assert.Contains("NOT (NEW.raw_json ? 'albums')", migration);
        Assert.Contains("CREATE OR REPLACE TRIGGER song_album_insert_guard_v1", migration);
        Assert.Contains("CREATE OR REPLACE TRIGGER song_album_key_preserve_v1", migration);
        Assert.Contains("CREATE OR REPLACE TRIGGER song_album_links_sync_v1", migration);
        Assert.Contains("REVOKE ALL ON FUNCTION public.sync_song_album_links_from_raw_json_v1()", migration);
        Assert.Contains("migrations_sql_dir=\"${MIGRATIONS_SQL_DIR:-/migrations/sql}\"", migrator);
        Assert.Contains("pg_try_advisory_lock", migrator);
        Assert.Contains("content_sha256", migrator);
        Assert.Contains("schema_migration_attempts", migrator);
        Assert.Contains("has incomplete attempt", migrator);
        Assert.Contains("cat \"$migration_file\" >>\"$driver\"", migrator);
        Assert.Contains("INSERT INTO public.schema_migrations", migrator);
        Assert.Matches(
            "(?m)^0023_normalize_song_album_links\\.sql\\|non-transactional\\|[0-9a-f]{64}$",
            manifest.ReplaceLineEndings("\n"));
    }

    [Fact]
    public void SharedExternalPvMigration_RemovesLegacyUniqueIdentity()
    {
        var schema = ReadRepositoryFile("backend", "database", "schema.sql");
        var migration = ReadRepositoryFile(
            "backend", "database", "migrations", "0032_allow_shared_pv_ids.sql");
        var manifest = ReadRepositoryFile(
            "backend", "database", "migrations", "migration-manifest.tsv");

        Assert.DoesNotContain("UNIQUE (service, pv_id)", schema);
        Assert.Contains("ALTER TABLE public.pvs DROP CONSTRAINT pvs_service_pv_id_key", migration);
        Assert.Contains("DROP INDEX IF EXISTS public.pvs_service_pv_id_key_ccnew", migration);
        Assert.Contains("pvs_service_pv_id_lookup_c_idx", migration);
        Assert.Matches(
            "(?m)^0032_allow_shared_pv_ids\\.sql\\|atomic\\|[0-9a-f]{64}$",
            manifest.ReplaceLineEndings("\n"));
    }

    private static string ExtractBetween(string source, string startMarker, string endMarker)
    {
        var start = source.IndexOf(startMarker, StringComparison.Ordinal);
        Assert.True(start >= 0, $"Missing start marker: {startMarker}");
        var end = source.IndexOf(endMarker, start, StringComparison.Ordinal);
        Assert.True(end > start, $"Missing end marker: {endMarker}");
        return source[start..end];
    }

    private static string ReadRepositoryFile(
        string firstRelativeSegment,
        params string[] remainingRelativeSegments)
    {
        var relativeSegments = new[] { firstRelativeSegment }
            .Concat(remainingRelativeSegments)
            .ToArray();
        return ReadRepositoryFile(relativeSegments);
    }

    private static string ReadRepositoryFile(
        string[] relativeSegments,
        [CallerFilePath] string testSourcePath = "")
    {
        var testsDirectory = Path.GetDirectoryName(testSourcePath)
            ?? throw new InvalidOperationException("Unable to locate test source directory.");
        var repositoryRoot = Path.GetFullPath(Path.Combine(testsDirectory, "..", "..", ".."));
        return File.ReadAllText(Path.Combine([repositoryRoot, .. relativeSegments]))
            .Replace("\r\n", "\n", StringComparison.Ordinal);
    }
}
