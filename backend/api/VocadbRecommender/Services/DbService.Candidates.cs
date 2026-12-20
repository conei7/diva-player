using Npgsql;
using NpgsqlTypes;
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.Options;

namespace VocadbRecommender.Services;

/// <summary>Recommendation candidates: metadata relationships, other versions, diverse fallbacks, Markov transitions and producers.</summary>
public partial class DbService
{
    public async Task<int[]> GetMetadataRelationshipCandidateIdsAsync(
        int seedSongId,
        int limit,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var normalizedLimit = Math.Clamp(limit, 1, 1000);
        var publicationGeneration =
            await GetRecommendationPublicationGenerationAsync(cancellationToken);
        var cacheKey = MetadataRelationshipCacheKey(
            publicationGeneration,
            seedSongId,
            normalizedLimit);
        if (_objectCache.TryGetValue(cacheKey, out int[]? cached) && cached is not null)
            return cached;

        // Keep the per-song aggregate behind a materialized planner fence. Joining
        // discovery quality per tag match multiplies heap visibility checks on the
        // frequently refreshed quality table without changing the final score.
        // The ordered OFFSET 0 boundary and correlated LATERAL LIMIT are also
        // intentional planner fences: eligibility only removes rows, so probing
        // the partial index in rank order is exact and can stop once the requested
        // number of eligible songs has been found.
        // The score uses double precision literals on purpose. With a bare 1.0
        // PostgreSQL computes LN in arbitrary-precision numeric for every one of
        // the ~100k matched rows, which made this query about 2.5 times slower.
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand(@"
            WITH seed_tags AS (
                SELECT st.tag_id
                FROM song_tags st
                JOIN tags t ON t.id = st.tag_id
                WHERE st.song_id = $1
                  AND COALESCE(t.category, '') <> 'Vocalists'
            ),
            tag_frequency AS (
                SELECT candidate_tag.tag_id, COUNT(*)::double precision AS frequency
                FROM song_tags candidate_tag
                JOIN seed_tags seed_tag ON seed_tag.tag_id = candidate_tag.tag_id
                GROUP BY candidate_tag.tag_id
            ),
            scored_candidates AS MATERIALIZED (
                SELECT candidate_tag.song_id,
                       SUM(
                           (1.0::double precision
                               + LN(1.0::double precision + LEAST(candidate_tag.tag_count, 20)))
                           / LN(2.0::double precision + frequency.frequency)
                       ) AS relationship_score,
                       COUNT(*) AS matching_tag_count
                FROM song_tags candidate_tag
                JOIN seed_tags seed_tag ON seed_tag.tag_id = candidate_tag.tag_id
                JOIN tag_frequency frequency ON frequency.tag_id = candidate_tag.tag_id
                WHERE candidate_tag.song_id <> $1
                GROUP BY candidate_tag.song_id
            )
            SELECT ranked_candidate.song_id
            FROM (
                SELECT candidate.song_id,
                       candidate.relationship_score,
                       candidate.matching_tag_count
                FROM scored_candidates candidate
                ORDER BY
                    candidate.relationship_score DESC,
                    candidate.matching_tag_count DESC,
                    candidate.song_id
                OFFSET 0
            ) ranked_candidate
            JOIN LATERAL (
                SELECT 1
                FROM song_discovery_quality quality
                WHERE quality.song_id = ranked_candidate.song_id
                  AND quality.discovery_eligible = TRUE
                LIMIT 1
                OFFSET 0
            ) eligible_candidate ON TRUE
            ORDER BY
                ranked_candidate.relationship_score DESC,
                ranked_candidate.matching_tag_count DESC,
                ranked_candidate.song_id
            LIMIT $2", conn);
        cmd.Parameters.AddWithValue(seedSongId);
        cmd.Parameters.AddWithValue(normalizedLimit);

        var result = new List<int>(normalizedLimit);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            result.Add(reader.GetInt32(0));

        var ids = result.ToArray();
        _objectCache.Set(cacheKey, ids, TimeSpan.FromMinutes(15), EstimateIdArrayBytes(ids));
        return ids;
    }

    public async Task<int[]> GetVersionRelatedCandidateIdsAsync(
        int seedSongId,
        int? seedOriginalVersionId,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var publicationGeneration =
            await GetRecommendationPublicationGenerationAsync(cancellationToken);
        var cacheKey = RecommendationCacheKey(
            publicationGeneration,
            $"version-related:{seedSongId}:{seedOriginalVersionId?.ToString(CultureInfo.InvariantCulture) ?? "none"}");
        if (_objectCache.TryGetValue(cacheKey, out int[]? cached) && cached is not null)
            return cached;

        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand(@"
            SELECT s.id
            FROM songs s
            WHERE s.id = $2
               OR s.original_version_id = $1
               OR ($2 IS NOT NULL AND s.original_version_id = $2)
            ORDER BY CASE
                         WHEN s.id = $2 THEN 0
                         WHEN s.original_version_id = $1 THEN 1
                         ELSE 2
                     END,
                     s.id
            LIMIT 100", conn);
        cmd.Parameters.AddWithValue(seedSongId);
        cmd.Parameters.Add(new NpgsqlParameter
        {
            NpgsqlDbType = NpgsqlDbType.Integer,
            Value = (object?)seedOriginalVersionId ?? DBNull.Value,
        });

        var ids = new List<int>();
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            if (reader.GetInt32(0) != seedSongId)
                ids.Add(reader.GetInt32(0));

        var result = ids.Distinct().ToArray();
        _objectCache.Set(cacheKey, result, TimeSpan.FromMinutes(15), EstimateIdArrayBytes(result));
        return result;
    }

    internal static string MetadataRelationshipCacheKey(
        string publicationGeneration,
        int seedSongId,
        int normalizedLimit) =>
        RecommendationCacheKey(
            publicationGeneration,
            $"metadata-relationship:{seedSongId}:{normalizedLimit}");

    public async Task<int[]> GetDiverseFallbackCandidateIdsAsync(
        int seedSongId,
        int limit,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var normalizedLimit = Math.Clamp(limit, 1, 500);
        var publicationGeneration =
            await GetRecommendationPublicationGenerationAsync(cancellationToken);
        var cacheKey = RecommendationCacheKey(
            publicationGeneration,
            $"diverse-fallback:{seedSongId}:{normalizedLimit}");
        if (_objectCache.TryGetValue(cacheKey, out int[]? cached) && cached is not null)
            return cached;

        // The exact query sorts every eligible song within two years of the seed
        // and took 9.5 s on production. Songs that share a seed vocalist sort
        // after all others, so when enough other-vocalist songs pass the checks,
        // the first ones in the remaining order are exactly the exact query's
        // answer. Only when they run short does the exact query run.
        var ids = await QueryGlobalDiverseFallbackOtherVocalistIdsAsync(
            seedSongId,
            normalizedLimit,
            cancellationToken);
        if (ids.Length < normalizedLimit)
        {
            ids = await QueryDiverseFallbackCandidateIdsAsync(
                seedSongId,
                normalizedLimit,
                restrictedCandidateIds: null,
                cancellationToken);
        }
        _objectCache.Set(cacheKey, ids, TimeSpan.FromMinutes(15), EstimateIdArrayBytes(ids));
        return ids;
    }

    public async Task<int[]> GetRestrictedDiverseFallbackCandidateIdsAsync(
        int seedSongId,
        int limit,
        IEnumerable<int> candidateSongIds,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var restrictedCandidateIds = NormalizeRestrictedDiverseFallbackCandidateIds(
            candidateSongIds);
        if (restrictedCandidateIds.Length == 0)
            return [];

        return await QueryDiverseFallbackCandidateIdsAsync(
            seedSongId,
            Math.Clamp(limit, 1, 500),
            restrictedCandidateIds,
            cancellationToken);
    }

    public async Task<int[]> GetQualityDiverseFallbackCandidateIdsAsync(
        int seedSongId,
        int limit,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var normalizedLimit = Math.Clamp(limit, 1, QualityDiverseFallbackPoolCount);
        var publicationGeneration =
            await GetRecommendationPublicationGenerationAsync(cancellationToken);
        var cacheKey = QualityDiverseFallbackSourceCacheKey(
            publicationGeneration,
            seedSongId);
        if (!_objectCache.TryGetValue(cacheKey, out int[]? sourceIds)
            || sourceIds is null)
        {
            sourceIds = await QueryQualityDiverseFallbackSourceCandidateIdsAsync(
                seedSongId,
                cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
            _objectCache.Set(
                cacheKey,
                sourceIds,
                TimeSpan.FromMinutes(15),
                EstimateIdArrayBytes(sourceIds));
        }

        cancellationToken.ThrowIfCancellationRequested();
        if (sourceIds.Length == 0)
            return [];

        // The cached reservoir is intentionally only the cheap quality/date source.
        // Re-run the shared exact query on every request so PV, vocalist, producer,
        // eligibility and ordering changes cannot be hidden by a stale cached result.
        return await QueryDiverseFallbackCandidateIdsAsync(
            seedSongId,
            normalizedLimit,
            sourceIds,
            cancellationToken);
    }

    internal static string QualityDiverseFallbackSourceCacheKey(
        string publicationGeneration,
        int seedSongId) =>
        RecommendationCacheKey(
            publicationGeneration,
            $"quality-diverse-fallback-source:v1:{seedSongId}:source-{QualityDiverseFallbackSourceCount}");

    private async Task<int[]> QueryQualityDiverseFallbackSourceCandidateIdsAsync(
        int seedSongId,
        CancellationToken cancellationToken)
    {
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand($@"
            WITH seed AS (
                SELECT id, publish_date
                FROM songs
                WHERE id = $1
            )
            SELECT quality.song_id
            FROM song_discovery_quality quality
            JOIN songs candidate ON candidate.id = quality.song_id
            CROSS JOIN seed
            WHERE quality.discovery_eligible = TRUE
              AND candidate.id <> seed.id
              AND (
                  seed.publish_date IS NULL
                  OR candidate.publish_date BETWEEN seed.publish_date - 730 AND seed.publish_date + 730
              )
            ORDER BY
                quality.quality_score DESC,
                mod(abs(hashtext(candidate.id::text || ':' || seed.id::text))::bigint, 100000),
                candidate.id
            LIMIT {QualityDiverseFallbackSourceCount}", conn);
        cmd.Parameters.AddWithValue(seedSongId);

        var result = new List<int>(QualityDiverseFallbackSourceCount);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            result.Add(reader.GetInt32(0));
        return result.ToArray();
    }

    internal static int[] NormalizeRestrictedDiverseFallbackCandidateIds(
        IEnumerable<int> candidateSongIds)
    {
        ArgumentNullException.ThrowIfNull(candidateSongIds);
        var result = new List<int>(MaxRestrictedDiverseFallbackCandidateCount);
        var seen = new HashSet<int>();
        foreach (var candidateSongId in candidateSongIds)
        {
            if (candidateSongId <= 0 || !seen.Add(candidateSongId))
                continue;

            result.Add(candidateSongId);
            if (result.Count >= MaxRestrictedDiverseFallbackCandidateCount)
                break;
        }
        return result.ToArray();
    }

    /// <summary>
    /// The global fallback without songs that share a seed vocalist, in the
    /// exact query's order. Every song is ranked by the cheap keys first; the
    /// PV, voice synth, producer and vocalist checks then run row by row in
    /// that order and stop at the limit. The OFFSET 0 fences keep both steps.
    /// </summary>
    private async Task<int[]> QueryGlobalDiverseFallbackOtherVocalistIdsAsync(
        int seedSongId,
        int normalizedLimit,
        CancellationToken cancellationToken)
    {
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand($@"
            WITH seed AS (
                SELECT s.id, s.song_type, s.publish_date, sf.state_cluster
                FROM songs s
                LEFT JOIN song_features sf ON sf.song_id = s.id
                WHERE s.id = $1
            ),
            seed_producers AS (
                SELECT artist_id
                FROM song_artists
                WHERE song_id = $1 AND is_producer = TRUE
            ),
            seed_vocalists AS (
                SELECT artist_id
                FROM song_artists
                WHERE song_id = $1 AND is_vocalist = TRUE
            ),
            ranked AS (
                SELECT candidate.id,
                       CASE WHEN candidate.song_type = seed.song_type THEN 0 ELSE 1 END AS type_rank,
                       CASE
                           WHEN seed.state_cluster IS NOT NULL
                            AND features.state_cluster = seed.state_cluster THEN 0
                           ELSE 1
                       END AS cluster_rank,
                       CASE
                           WHEN seed.publish_date IS NULL OR candidate.publish_date IS NULL THEN 100000
                           ELSE ABS(candidate.publish_date - seed.publish_date)
                       END AS date_distance,
                       quality.quality_score,
                       mod(abs(hashtext(candidate.id::text || ':' || seed.id::text))::bigint, 100000) AS tie_break
                FROM songs candidate
                CROSS JOIN seed
                JOIN song_discovery_quality quality
                  ON quality.song_id = candidate.id
                 AND quality.discovery_eligible = TRUE
                LEFT JOIN song_features features ON features.song_id = candidate.id
                WHERE candidate.id <> $1
                  AND (
                      seed.publish_date IS NULL
                      OR candidate.publish_date BETWEEN seed.publish_date - 730 AND seed.publish_date + 730
                  )
                ORDER BY
                    type_rank,
                    cluster_rank,
                    date_distance,
                    quality.quality_score DESC,
                    tie_break,
                    candidate.id
                OFFSET 0
            )
            SELECT ranked.id
            FROM ranked
            JOIN LATERAL (
                SELECT 1
                WHERE EXISTS (
                      SELECT 1
                      FROM pvs playable
                      WHERE playable.song_id = ranked.id AND playable.disabled = FALSE
                  )
                  AND EXISTS (
                      SELECT 1
                      FROM song_artists vocalist_credit
                      JOIN artists vocalist ON vocalist.id = vocalist_credit.artist_id
                      WHERE vocalist_credit.song_id = ranked.id
                        AND vocalist_credit.is_vocalist = TRUE
                        AND vocalist.artist_type IN ({VoiceSynthArtistTypesSql})
                  )
                  AND NOT EXISTS (
                      SELECT 1
                      FROM song_artists candidate_producer
                      JOIN seed_producers seed_producer
                        ON seed_producer.artist_id = candidate_producer.artist_id
                      WHERE candidate_producer.song_id = ranked.id
                        AND candidate_producer.is_producer = TRUE
                  )
                  AND NOT EXISTS (
                      SELECT 1
                      FROM song_artists candidate_vocalist
                      JOIN seed_vocalists seed_vocalist
                        ON seed_vocalist.artist_id = candidate_vocalist.artist_id
                      WHERE candidate_vocalist.song_id = ranked.id
                        AND candidate_vocalist.is_vocalist = TRUE
                  )
                OFFSET 0
            ) accepted ON TRUE
            ORDER BY
                ranked.type_rank,
                ranked.cluster_rank,
                ranked.date_distance,
                ranked.quality_score DESC,
                ranked.tie_break,
                ranked.id
            LIMIT $2", conn);
        cmd.Parameters.AddWithValue(seedSongId);
        cmd.Parameters.AddWithValue(normalizedLimit);

        var result = new List<int>(normalizedLimit);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            result.Add(reader.GetInt32(0));
        return result.ToArray();
    }

    private async Task<int[]> QueryDiverseFallbackCandidateIdsAsync(
        int seedSongId,
        int normalizedLimit,
        int[]? restrictedCandidateIds,
        CancellationToken cancellationToken)
    {
        var restrictedCandidatePredicate = restrictedCandidateIds is null
            ? string.Empty
            : "AND candidate.id = ANY($3)";
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand($@"
            WITH seed AS (
                SELECT s.id, s.song_type, s.publish_date, sf.state_cluster
                FROM songs s
                LEFT JOIN song_features sf ON sf.song_id = s.id
                WHERE s.id = $1
            ),
            seed_producers AS (
                SELECT artist_id
                FROM song_artists
                WHERE song_id = $1 AND is_producer = TRUE
            ),
            seed_vocalists AS (
                SELECT artist_id
                FROM song_artists
                WHERE song_id = $1 AND is_vocalist = TRUE
            )
            SELECT candidate.id
            FROM songs candidate
            CROSS JOIN seed
            JOIN song_discovery_quality quality
              ON quality.song_id = candidate.id
             AND quality.discovery_eligible = TRUE
            LEFT JOIN song_features features ON features.song_id = candidate.id
            WHERE candidate.id <> $1
              {restrictedCandidatePredicate}
              AND (
                  seed.publish_date IS NULL
                  OR candidate.publish_date BETWEEN seed.publish_date - 730 AND seed.publish_date + 730
              )
              AND EXISTS (
                  SELECT 1
                  FROM pvs playable
                  WHERE playable.song_id = candidate.id AND playable.disabled = FALSE
              )
              AND EXISTS (
                  SELECT 1
                  FROM song_artists vocalist_credit
                  JOIN artists vocalist ON vocalist.id = vocalist_credit.artist_id
                  WHERE vocalist_credit.song_id = candidate.id
                    AND vocalist_credit.is_vocalist = TRUE
                    AND vocalist.artist_type IN ({VoiceSynthArtistTypesSql})
              )
              AND NOT EXISTS (
                  SELECT 1
                  FROM song_artists candidate_producer
                  JOIN seed_producers seed_producer
                    ON seed_producer.artist_id = candidate_producer.artist_id
                  WHERE candidate_producer.song_id = candidate.id
                    AND candidate_producer.is_producer = TRUE
              )
            ORDER BY
                CASE WHEN EXISTS (
                    SELECT 1
                    FROM song_artists candidate_vocalist
                    JOIN seed_vocalists seed_vocalist
                      ON seed_vocalist.artist_id = candidate_vocalist.artist_id
                    WHERE candidate_vocalist.song_id = candidate.id
                      AND candidate_vocalist.is_vocalist = TRUE
                ) THEN 1 ELSE 0 END,
                CASE WHEN candidate.song_type = seed.song_type THEN 0 ELSE 1 END,
                CASE
                    WHEN seed.state_cluster IS NOT NULL
                     AND features.state_cluster = seed.state_cluster THEN 0
                    ELSE 1
                END,
                CASE
                    WHEN seed.publish_date IS NULL OR candidate.publish_date IS NULL THEN 100000
                    ELSE ABS(candidate.publish_date - seed.publish_date)
                END,
                quality.quality_score DESC,
                mod(abs(hashtext(candidate.id::text || ':' || seed.id::text))::bigint, 100000),
                candidate.id
            LIMIT $2", conn);
        cmd.Parameters.AddWithValue(seedSongId);
        cmd.Parameters.AddWithValue(normalizedLimit);
        if (restrictedCandidateIds is not null)
        {
            cmd.Parameters.AddWithValue(
                NpgsqlDbType.Array | NpgsqlDbType.Integer,
                restrictedCandidateIds);
        }

        var result = new List<int>(normalizedLimit);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            result.Add(reader.GetInt32(0));

        var ids = result.ToArray();
        return ids;
    }

    // ---- マルコフ遷移確率 -----------------------------------------

    public async Task<Dictionary<int, Dictionary<int, double>>> LoadMarkovMatrixAsync(
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var publicationGeneration =
            await GetRecommendationPublicationGenerationAsync(cancellationToken);
        var cacheKey = RecommendationCacheKey(publicationGeneration, "markov_matrix");
        if (_objectCache.TryGetValue(cacheKey, out Dictionary<int, Dictionary<int, double>>? m))
            return m!;

        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand(
            "SELECT from_state, to_state, probability FROM markov_transitions", conn);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);

        var matrix = new Dictionary<int, Dictionary<int, double>>();
        while (await reader.ReadAsync(cancellationToken))
        {
            var from = reader.GetInt32(0);
            var to   = reader.GetInt32(1);
            var prob = reader.GetDouble(2);
            if (!matrix.TryGetValue(from, out var row))
                matrix[from] = row = [];
            row[to] = prob;
        }

        _objectCache.Set(cacheKey, matrix, TimeSpan.FromHours(1), EstimateMarkovMatrixBytes(matrix));
        return matrix;
    }

    // ---- プロデューサー関連曲 (知識グラフ) ------------------------

    public async Task<int[]> GetSongsByProducersAsync(
        int[] producerIds,
        int excludeSongId,
        int limit,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (producerIds.Length == 0) return [];
        // The producers' most favorited songs, not their oldest: song ID order
        // gave a prolific producer's first 20 uploads. The ranked list sits behind
        // an OFFSET 0 fence so the eligibility checks run in rank order and stop
        // after `limit` songs instead of checking every song of the producers.
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand($@"
            SELECT ranked.song_id
            FROM (
                SELECT sa.song_id, MAX(s.favorited_times) AS favorited_times
                FROM song_artists sa
                JOIN songs s ON s.id = sa.song_id
                WHERE sa.artist_id = ANY($1)
                  AND sa.is_producer = TRUE
                  AND sa.song_id <> $2
                  AND s.song_type IN ('Original', 'Cover', 'Remix', 'Remaster', 'Arrangement', 'Mashup', 'MusicPV')
                GROUP BY sa.song_id
                ORDER BY MAX(s.favorited_times) DESC NULLS LAST, sa.song_id
                OFFSET 0
            ) ranked
            WHERE EXISTS (
                  SELECT 1 FROM song_discovery_quality dq
                  WHERE dq.song_id = ranked.song_id AND dq.discovery_eligible = TRUE
              )
              AND EXISTS (
                  SELECT 1 FROM song_artists synth_artist
                  JOIN artists synth ON synth.id = synth_artist.artist_id
                  WHERE synth_artist.song_id = ranked.song_id
                    AND synth_artist.is_vocalist = TRUE
                    AND synth.artist_type IN ({VoiceSynthArtistTypesSql})
              )
              AND EXISTS (
                  SELECT 1 FROM pvs p
                  WHERE p.song_id = ranked.song_id AND p.disabled = FALSE
              )
            ORDER BY ranked.favorited_times DESC NULLS LAST, ranked.song_id
            LIMIT $3", conn);
        cmd.Parameters.AddWithValue(producerIds);
        cmd.Parameters.AddWithValue(excludeSongId);
        cmd.Parameters.AddWithValue(limit);

        var result = new List<int>();
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            result.Add(reader.GetInt32(0));
        return [..result];
    }

    /// <summary>
    /// 同一プロデューサーの楽曲を人気順で取得する。
    /// </summary>
    public async Task<List<(int SongId, string Name, string ArtistString)>> GetSongsByProducerAsync(
        int seedSongId,
        int limit,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand($@"
            SELECT s.id, s.name, s.artist_string
            FROM songs s
            WHERE EXISTS (
                SELECT 1
                FROM song_artists candidate_artist
                WHERE candidate_artist.song_id = s.id
                  AND candidate_artist.is_producer = TRUE
                  AND candidate_artist.artist_id IN (
                      SELECT seed_artist.artist_id
                      FROM song_artists seed_artist
                      WHERE seed_artist.song_id = $1
                        AND seed_artist.is_producer = TRUE
                  )
            )
            AND s.id <> $1
            AND s.song_type IN ('Original', 'Cover', 'Remix', 'Remaster', 'Arrangement', 'Mashup', 'MusicPV')
            AND EXISTS (
                SELECT 1 FROM song_discovery_quality dq
                WHERE dq.song_id = s.id AND dq.discovery_eligible = TRUE
            )
            AND EXISTS (
                SELECT 1 FROM song_artists synth_artist
                JOIN artists synth ON synth.id = synth_artist.artist_id
                WHERE synth_artist.song_id = s.id
                  AND synth_artist.is_vocalist = TRUE
                  AND synth.artist_type IN ({VoiceSynthArtistTypesSql})
            )
            AND EXISTS (SELECT 1 FROM pvs WHERE pvs.song_id = s.id AND pvs.disabled = FALSE)
            ORDER BY s.favorited_times DESC NULLS LAST
            LIMIT $2", conn);
        cmd.Parameters.AddWithValue(seedSongId);
        cmd.Parameters.AddWithValue(limit);

        var result = new List<(int, string, string)>();
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            result.Add((reader.GetInt32(0), reader.GetString(1), reader.GetString(2)));
        return result;
    }
}
