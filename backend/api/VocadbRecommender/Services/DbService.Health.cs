using Npgsql;
using NpgsqlTypes;
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.Options;

namespace VocadbRecommender.Services;

/// <summary>Dependency, discovery quality and audio feature health.</summary>
public partial class DbService
{
    public async Task<DependencyHealth> CheckHealthAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var stopwatch = Stopwatch.StartNew();
        try
        {
            await using var conn = await OpenAsync(cancellationToken);
            await using var cmd = new NpgsqlCommand("SELECT 1", conn) { CommandTimeout = 3 };
            await cmd.ExecuteScalarAsync(cancellationToken);
            return new DependencyHealth(true, stopwatch.ElapsedMilliseconds);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            cancellationToken.ThrowIfCancellationRequested();
            return new DependencyHealth(false, stopwatch.ElapsedMilliseconds, exception.GetType().Name);
        }
    }

    /// <summary>
    /// The sync_state key the pipeline's discovery quality step sets when a
    /// run finishes, even if no quality row changed.
    /// </summary>
    internal const string DiscoveryQualityCompletedAtSyncKey = "discovery_quality_completed_at";

    public async Task<DiscoveryQualityHealth> CheckDiscoveryQualityAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var stopwatch = Stopwatch.StartNew();
        try
        {
            await using var conn = await OpenAsync(cancellationToken);
            // The pipeline rewrites only the quality rows whose values changed,
            // so MAX(computed_at) can stay old while the daily run still works.
            // It records each finished run in sync_state; either time counts.
            await using var cmd = new NpgsqlCommand($@"
                WITH version_counts AS (
                    SELECT model_version, COUNT(*)::bigint AS song_count
                    FROM song_discovery_quality
                    GROUP BY model_version
                )
                SELECT COUNT(quality.song_id)::bigint,
                       COALESCE(AVG(quality.quality_score), 0),
                       COALESCE(AVG(CASE WHEN quality.duration_score < 0.5 THEN 1.0 ELSE 0.0 END), 0),
                       COALESCE(AVG(CASE WHEN quality.nico_presence_score > 0 THEN 1.0 ELSE 0.0 END), 0),
                       COALESCE(AVG(CASE WHEN quality.discovery_eligible THEN 1.0 ELSE 0.0 END), 0),
                       GREATEST(
                           MAX(quality.computed_at),
                           (
                               SELECT run.updated_at
                               FROM sync_state run
                               WHERE run.key = '{DiscoveryQualityCompletedAtSyncKey}'
                           )),
                       policy.expected_model_version,
                       COALESCE((
                           SELECT jsonb_object_agg(model_version, song_count)
                           FROM version_counts
                       ), '{{}}'::jsonb)::text
                FROM discovery_quality_model_policy policy
                LEFT JOIN song_discovery_quality quality ON TRUE
                WHERE policy.singleton = TRUE
                GROUP BY policy.expected_model_version", conn)
            {
                // This health aggregate scans the full discovery-quality table.
                // Keep it within the operational probe's 25-second total budget,
                // but allow normal cache and parallel-query variance beyond 3s.
                CommandTimeout = DiscoveryQualityHealthQueryTimeoutSeconds,
            };
            await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
            if (!await reader.ReadAsync(cancellationToken))
                return new DiscoveryQualityHealth(false, stopwatch.ElapsedMilliseconds, 0, 0, 0, 0, 0, null, new Dictionary<string, long>(), 0, null, "model_policy_missing");

            var total = reader.GetInt64(0);
            var averageQuality = reader.GetDouble(1);
            var shortRatio = reader.GetDouble(2);
            var nicoRatio = reader.GetDouble(3);
            var eligibleRatio = reader.GetDouble(4);
            DateTimeOffset? latest = reader.IsDBNull(5) ? null : reader.GetFieldValue<DateTimeOffset>(5);
            var expectedModelVersion = reader.GetString(6);
            var modelVersionCounts = JsonSerializer.Deserialize<Dictionary<string, long>>(reader.GetString(7))
                ?? new Dictionary<string, long>();
            var unexpectedModelVersionCount = modelVersionCounts
                .Where(entry => !string.Equals(entry.Key, expectedModelVersion, StringComparison.Ordinal))
                .Sum(entry => entry.Value);
            var warnings = new List<string>();
            if (total == 0) warnings.Add("empty");
            if (!IsWithinMaximumAge(latest, DateTimeOffset.UtcNow, _discoveryQualityMaximumAge)) warnings.Add("stale");
            if (nicoRatio == 0) warnings.Add("nico_presence_zero");
            if (shortRatio > 0.08) warnings.Add("short_ratio_high");
            if (eligibleRatio < 0.85) warnings.Add("discovery_eligible_ratio_low");
            if (unexpectedModelVersionCount > 0) warnings.Add("unexpected_model_version");
            return new DiscoveryQualityHealth(
                warnings.Count == 0,
                stopwatch.ElapsedMilliseconds,
                total,
                averageQuality,
                shortRatio,
                nicoRatio,
                eligibleRatio,
                expectedModelVersion,
                modelVersionCounts,
                unexpectedModelVersionCount,
                latest,
                warnings.Count == 0 ? null : string.Join(',', warnings));
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            cancellationToken.ThrowIfCancellationRequested();
            return new DiscoveryQualityHealth(false, stopwatch.ElapsedMilliseconds, 0, 0, 0, 0, 0, null, new Dictionary<string, long>(), 0, null, AggregateHealthErrorName(exception));
        }
    }

    public async Task<AudioFeatureHealth> CheckAudioFeatureHealthAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var stopwatch = Stopwatch.StartNew();
        try
        {
            await using var conn = await OpenAsync(cancellationToken);
            await using var cmd = new NpgsqlCommand(@"
                WITH high_view_pool AS MATERIALIZED (
                    SELECT s.id,
                           s.song_type,
                           s.original_version_id,
                           sf.audio_computed,
                           sf.computed_at
                    FROM songs s
                    LEFT JOIN song_features sf ON sf.song_id = s.id
                    WHERE (s.nico_views >= $1 OR s.youtube_views >= $2)
                ), high_view_summary AS (
                    SELECT COUNT(*)::bigint AS target_count,
                           COUNT(*) FILTER (WHERE audio_computed IS TRUE)::bigint AS computed_count,
                           COUNT(*) FILTER (WHERE audio_computed IS NOT TRUE)::bigint AS pending_count,
                           MAX(computed_at) FILTER (WHERE audio_computed IS TRUE) AS latest_computed_at
                    FROM high_view_pool
                ), actionable_summary AS (
                    SELECT COUNT(*)::bigint AS target_count,
                           COUNT(*) FILTER (WHERE h.audio_computed IS TRUE)::bigint AS computed_count,
                           COUNT(*) FILTER (WHERE h.audio_computed IS NOT TRUE)::bigint AS pending_count
                    FROM high_view_pool h
                    WHERE EXISTS (
                           SELECT 1
                           FROM pvs p
                           WHERE p.song_id = h.id
                             AND " + AudioHealthActionablePvPredicateSql + @"
                       )
                      AND (
                          h.song_type = 'Original'
                          OR (
                              h.song_type <> 'Original'
                              AND h.original_version_id IS NOT NULL
                              AND EXISTS (
                                  SELECT 1
                                  FROM song_artists sa_cover
                                  JOIN song_artists sa_orig ON sa_cover.artist_id = sa_orig.artist_id
                                  WHERE sa_cover.song_id = h.id
                                    AND sa_cover.is_producer = TRUE
                                    AND sa_orig.song_id = h.original_version_id
                                    AND sa_orig.is_producer = TRUE
                              )
                          )
                      )
                      AND EXISTS (
                          SELECT 1
                          FROM song_artists sa_vocal
                          JOIN artists a_vocal ON a_vocal.id = sa_vocal.artist_id
                          WHERE sa_vocal.song_id = h.id
                            AND sa_vocal.is_vocalist = TRUE
                            AND a_vocal.artist_type IN (" + VoiceSynthArtistTypesSql + @")
                      )
                )
                SELECT high_view.target_count,
                       high_view.computed_count,
                       high_view.pending_count,
                       high_view.latest_computed_at,
                       actionable.target_count,
                       actionable.computed_count,
                       actionable.pending_count
                FROM high_view_summary high_view
                CROSS JOIN actionable_summary actionable", conn)
            {
                // The actionable boundary joins the large credit/PV tables;
                // keep it separate from the 3s liveness query and allow a
                // cold-cache probe to finish without marking the API broken.
                CommandTimeout = 20
            };
            cmd.Parameters.AddWithValue(5_000);
            cmd.Parameters.AddWithValue(50_000);
            await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
            if (!await reader.ReadAsync(cancellationToken))
                return new AudioFeatureHealth(false, stopwatch.ElapsedMilliseconds, 0, 0, 0, 0, 0, 0, 0, 0, null, null, "no result");

            var targetCount = reader.GetInt64(0);
            var computedCount = reader.GetInt64(1);
            var pendingCount = reader.GetInt64(2);
            DateTimeOffset? latest = reader.IsDBNull(3) ? null : reader.GetFieldValue<DateTimeOffset>(3);
            var actionableTargetCount = reader.GetInt64(4);
            var actionableComputedCount = reader.GetInt64(5);
            var actionablePendingCount = reader.GetInt64(6);
            double? latestAgeHours = latest is null
                ? null
                : Math.Max(0, (DateTimeOffset.UtcNow - latest.Value).TotalHours);
            var warnings = new List<string>();
            if (targetCount == 0) warnings.Add("empty");
            if (pendingCount > 0
                && !IsWithinMaximumAge(latest, DateTimeOffset.UtcNow, _audioFeatureMaximumAge)) warnings.Add("stale");
            return new AudioFeatureHealth(
                warnings.Count == 0,
                stopwatch.ElapsedMilliseconds,
                targetCount,
                computedCount,
                pendingCount,
                targetCount == 0 ? 0 : computedCount / (double)targetCount,
                actionableTargetCount,
                actionableComputedCount,
                actionablePendingCount,
                actionableTargetCount == 0 ? 0 : actionableComputedCount / (double)actionableTargetCount,
                latest,
                latestAgeHours,
                warnings.Count == 0 ? null : string.Join(',', warnings));
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            cancellationToken.ThrowIfCancellationRequested();
            return new AudioFeatureHealth(false, stopwatch.ElapsedMilliseconds, 0, 0, 0, 0, 0, 0, 0, 0, null, null, AggregateHealthErrorName(exception));
        }
    }

    /// <summary>
    /// Names a failed diagnostic aggregate. A command timeout or a server-side
    /// statement cancellation means the database was briefly too busy (for
    /// example during the off-box disaster backup), not that the aggregate is
    /// unhealthy. Reporting it as "Timeout" lets the operational probe keep the
    /// last good sample; the snapshot still fails closed after
    /// MaximumSnapshotAge, and every other failure keeps its exception name.
    /// </summary>
    internal static string AggregateHealthErrorName(Exception exception)
    {
        for (Exception? current = exception; current is not null; current = current.InnerException)
        {
            if (current is TimeoutException
                || current is PostgresException { SqlState: PostgresErrorCodes.QueryCanceled })
            {
                return "Timeout";
            }
        }
        return exception.GetType().Name;
    }
}
