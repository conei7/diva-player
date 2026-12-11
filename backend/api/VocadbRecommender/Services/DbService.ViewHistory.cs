using Npgsql;
using NpgsqlTypes;
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.Options;

namespace VocadbRecommender.Services;

public sealed record ViewHistoryPoint(
    string Date,
    long? Youtube,
    long? Nico,
    bool Baseline = false);

public sealed record ViewHistoryResponse(
    IReadOnlyList<ViewHistoryPoint> Points,
    ViewHistoryPoint? Baseline,
    string Bucket);

/// <summary>View count history for one song.</summary>
public partial class DbService
{
    internal static string ViewHistoryJapanTimestampSql(string timestampSql)
    {
        // Existing installations store UTC in a timestamp without time zone.
        // Fresh databases use timestamptz, which already identifies the instant.
        return $"""
            (CASE
                WHEN pg_typeof({timestampSql}) = 'timestamp without time zone'::regtype
                    THEN {timestampSql}::timestamp AT TIME ZONE 'UTC'
                ELSE {timestampSql}::timestamptz
            END AT TIME ZONE 'Asia/Tokyo')
            """;
    }

    public async Task<List<object>> GetViewHistoryAsync(
        int songId,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand($@"
            WITH observations AS (
                SELECT id,
                       recorded_at,
                       CASE WHEN youtube_observed THEN youtube_views END AS youtube_views,
                       CASE WHEN nico_observed THEN nico_views END AS nico_views
                FROM view_history
                WHERE song_id = $1
            ), monotonic AS (
                SELECT recorded_at,
                       MAX(youtube_views) OVER cumulative_window AS youtube_views,
                       MAX(nico_views) OVER cumulative_window AS nico_views
                FROM observations
                WINDOW cumulative_window AS (
                    ORDER BY recorded_at, id
                    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                )
            )
            SELECT {ViewHistoryJapanTimestampSql("recorded_at")}::date,
                   youtube_views,
                   nico_views
            FROM monotonic
            ORDER BY recorded_at ASC", conn);
        cmd.Parameters.AddWithValue(songId);

        var result = new List<object>();
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            result.Add(new
            {
                date = reader.GetDateTime(0).ToString("yyyy-MM-dd"),
                youtube = reader.IsDBNull(1) ? (long?)null : reader.GetInt64(1),
                nico = reader.IsDBNull(2) ? (long?)null : reader.GetInt64(2)
            });
        }
        return result;
    }

    public async Task<ViewHistoryResponse> GetViewHistoryWindowAsync(
        int songId,
        string range,
        string bucket,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var days = range switch
        {
            "7d" => 7,
            "30d" => 30,
            "90d" => 90,
            "all" => (int?)null,
            _ => 30,
        };
        var normalizedBucket = bucket is "day" or "week" or "month" ? bucket : "day";
        var japanTimestamp = ViewHistoryJapanTimestampSql("h.recorded_at");
        var bucketExpression = normalizedBucket switch
        {
            "week" => $"date_trunc('week', {japanTimestamp})::date",
            "month" => $"date_trunc('month', {japanTimestamp})::date",
            _ => $"{japanTimestamp}::date",
        };
        var baselineJapanTimestamp = ViewHistoryJapanTimestampSql("(l.latest_at - (@days::int * interval '1 day'))");

        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand($@"
            WITH latest AS (
                SELECT MAX(recorded_at) AS latest_at
                FROM view_history
                WHERE song_id = @songId
            ), observations AS (
                SELECT h.id,
                       h.recorded_at,
                       CASE WHEN h.youtube_observed THEN h.youtube_views END AS youtube_views,
                       CASE WHEN h.nico_observed THEN h.nico_views END AS nico_views
                FROM view_history h
                WHERE h.song_id = @songId
            ), monotonic AS (
                -- Platform counters are cumulative. Missing platform samples
                -- remain NULL until first observation; later gaps carry the
                -- last measurement and API regressions cannot lower history.
                SELECT h.id,
                       h.recorded_at,
                       MAX(h.youtube_views) OVER cumulative_window AS youtube_views,
                       MAX(h.nico_views) OVER cumulative_window AS nico_views
                FROM observations h
                WINDOW cumulative_window AS (
                    ORDER BY h.recorded_at, h.id
                    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                )
            ), filtered AS (
                SELECT {bucketExpression} AS bucket_date,
                       h.recorded_at,
                       h.youtube_views,
                       h.nico_views
                FROM monotonic h
                CROSS JOIN latest l
                WHERE l.latest_at IS NOT NULL
                  AND (@days::int IS NULL OR h.recorded_at >= l.latest_at - (@days::int * interval '1 day'))
            ), points AS (
                SELECT bucket_date,
                       MAX(recorded_at) AS recorded_at,
                       MAX(youtube_views) AS youtube_views,
                       MAX(nico_views) AS nico_views,
                       false AS is_baseline
                FROM filtered
                GROUP BY bucket_date
            ), baseline AS (
                SELECT {baselineJapanTimestamp}::date AS bucket_date,
                       l.latest_at - (@days::int * interval '1 day') AS recorded_at,
                       (
                           SELECT h.youtube_views
                           FROM monotonic h
                           WHERE h.recorded_at < l.latest_at - (@days::int * interval '1 day')
                           ORDER BY h.recorded_at DESC, h.id DESC
                           LIMIT 1
                       ) AS youtube_views,
                       (
                           SELECT h.nico_views
                           FROM monotonic h
                           WHERE h.recorded_at < l.latest_at - (@days::int * interval '1 day')
                           ORDER BY h.recorded_at DESC, h.id DESC
                           LIMIT 1
                       ) AS nico_views,
                       true AS is_baseline
                FROM latest l
                WHERE @days::int IS NOT NULL
                  AND l.latest_at IS NOT NULL
            )
            SELECT bucket_date, youtube_views, nico_views, is_baseline
            FROM points
            UNION ALL
            SELECT bucket_date, youtube_views, nico_views, is_baseline
            FROM baseline
            WHERE youtube_views IS NOT NULL OR nico_views IS NOT NULL
            ORDER BY bucket_date ASC", conn);
        cmd.Parameters.AddWithValue("songId", songId);
        cmd.Parameters.Add(new NpgsqlParameter("days", NpgsqlDbType.Integer)
        {
            Value = (object?)days ?? DBNull.Value,
        });

        var points = new List<ViewHistoryPoint>();
        ViewHistoryPoint? baselinePoint = null;
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            var point = new ViewHistoryPoint(
                reader.GetDateTime(0).ToString("yyyy-MM-dd"),
                reader.IsDBNull(1) ? null : reader.GetInt64(1),
                reader.IsDBNull(2) ? null : reader.GetInt64(2),
                reader.GetBoolean(3));
            if (point.Baseline) baselinePoint = point;
            else points.Add(point);
        }

        return new ViewHistoryResponse(points, baselinePoint, normalizedBucket);
    }
}
