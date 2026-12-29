using Npgsql;
using NpgsqlTypes;
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.Options;

namespace VocadbRecommender.Services;

/// <summary>Rankings built from view history.</summary>
public partial class DbService
{
    public Task<string> GetTrendingSongsJsonAsync(
        int days,
        int start,
        int maxResults,
        string? mode = null,
        string? ranking = null,
        int seed = 0,
        bool debug = false,
        long? minYoutubeViews = null,
        long? minNicoViews = null,
        IReadOnlyCollection<string>? excludedSongTypes = null,
        bool forceRefresh = false,
        CancellationToken cancellationToken = default)
    {
        var request = RankingRequest.Create(
            days,
            start,
            maxResults,
            mode,
            ranking,
            seed,
            debug,
            minYoutubeViews,
            minNicoViews,
            excludedSongTypes);
        return _searchCache.GetOrCreateRankingAsync(
            request.CacheKey,
            cacheLoadCancellationToken =>
                LoadTrendingPageAsync(request, forceRefresh, cacheLoadCancellationToken),
            forceRefresh,
            cancellationToken);
    }

    /// <summary>
    /// How many ranked songs one ranking computation keeps. Ranking every
    /// song reads three weeks of view history and takes 5-30 s on the SBC,
    /// which the page proxy cuts off at 15 s. Pages within this depth are cut
    /// from one cached ranked list; deeper pages still run the full query.
    /// </summary>
    internal const int TrendingRankedListDepth = 2000;

    /// <summary>
    /// A counter step is another video's lifetime count, not new listening:
    /// at least this many views between two observations of one service...
    /// </summary>
    private const int CounterStepMinimumViews = 50_000;

    /// <summary>...and this many times the speed both before and after.</summary>
    private const int CounterStepSpeedRatio = 20;

    /// <summary>
    /// Songs whose rough growth is below this are not measured per service for
    /// the surge feed. The feed itself needs 750 views in seven days.
    /// </summary>
    private const int SurgeMeasuredMinimumGrowth = 300;

    private Task<string> LoadTrendingPageAsync(
        RankingRequest request,
        bool forceRefresh,
        CancellationToken cacheLoadCancellationToken) =>
        LoadTrendingPageAsync(request, TrendingRankedListDepth, forceRefresh, cacheLoadCancellationToken);

    internal async Task<string> LoadTrendingPageAsync(
        RankingRequest request,
        int depth,
        bool forceRefresh,
        CancellationToken cacheLoadCancellationToken)
    {
        if (request.Start + request.MaxResults > depth)
        {
            return await ExecuteTrendingSqlAsync(
                request,
                TrendingSqlOutput.Page,
                request.Start,
                request.MaxResults,
                cacheLoadCancellationToken);
        }

        // The global filters only drop rows before ROW_NUMBER, so a filtered
        // ranking is the unfiltered ranking with those rows removed. Every
        // filter setting therefore reads the one unfiltered list that the
        // warmup keeps hot, instead of ranking all songs again on first use.
        // The list shares the page cache's single-flight and stale refresh,
        // so concurrent pages of one ranking wait for one computation.
        var listRequest = request.WithoutGlobalFilters();
        var rankedList = await _searchCache.GetOrCreateRankingAsync(
            listRequest.RankedListCacheKey(depth),
            listLoadCancellationToken => ExecuteTrendingSqlAsync(
                listRequest,
                TrendingSqlOutput.RankedList,
                0,
                depth,
                listLoadCancellationToken),
            forceRefresh,
            cacheLoadCancellationToken,
            SearchResponseCache.RankedListFreshLifetime);
        string? rankedPage;
        if (!request.HasGlobalFilters)
        {
            rankedPage = SliceJsonArray(rankedList, request.Start, request.MaxResults);
        }
        else
        {
            var (rows, listCount) = FilterRankedList(rankedList, request);
            // A full list holds the top of the filtered ranking only as far
            // as its filtered rows reach. A shorter list is the whole ranking.
            if (listCount >= depth && rows.Count < request.Start + request.MaxResults)
            {
                return await ExecuteTrendingSqlAsync(
                    request,
                    TrendingSqlOutput.Page,
                    request.Start,
                    request.MaxResults,
                    cacheLoadCancellationToken);
            }

            var pageRows = rows.Skip(request.Start).Take(request.MaxResults).ToList();
            rankedPage = pageRows.Count == 0 ? null : "[" + string.Join(",", pageRows) + "]";
        }

        return rankedPage is null
            ? "[]"
            : await HydrateTrendingPageAsync(rankedPage, cacheLoadCancellationToken);
    }

    /// <summary>
    /// Keeps the ranked rows that pass the request's global filters, in rank
    /// order, with the same tests as the SQL filter. Also returns how many
    /// rows the list had before filtering.
    /// </summary>
    internal static (List<string> Rows, int ListCount) FilterRankedList(string json, RankingRequest request)
    {
        using var document = JsonDocument.Parse(json);
        var rows = new List<string>();
        var listCount = 0;
        foreach (var row in document.RootElement.EnumerateArray())
        {
            listCount++;
            if (PassesGlobalFilters(row, request))
            {
                rows.Add(row.GetRawText());
            }
        }

        return (rows, listCount);
    }

    private static bool PassesGlobalFilters(JsonElement row, RankingRequest request)
    {
        if (request.MinYoutubeViews > 0 && ViewCount(row, "youtube_views") < request.MinYoutubeViews) return false;
        if (request.MinNicoViews > 0 && ViewCount(row, "nico_views") < request.MinNicoViews) return false;
        return request.ExcludedSongTypes.Length == 0
            || Array.IndexOf(request.ExcludedSongTypes, row.GetProperty("song_type").GetString()) < 0;
    }

    private static long ViewCount(JsonElement row, string name) =>
        row.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number
            ? value.GetInt64()
            : 0;

    internal static string? SliceJsonArray(string json, int start, int count)
    {
        using var document = JsonDocument.Parse(json);
        var items = document.RootElement
            .EnumerateArray()
            .Skip(start)
            .Take(count)
            .Select(item => item.GetRawText())
            .ToList();
        return items.Count == 0 ? null : "[" + string.Join(",", items) + "]";
    }

    private async Task<string> HydrateTrendingPageAsync(
        string rankedPageJson,
        CancellationToken cacheLoadCancellationToken)
    {
        await using var conn = await OpenAsync(cacheLoadCancellationToken);
        await using var cmd = new NpgsqlCommand(@"
            WITH ranked_page AS (
                SELECT rank, song_id, extra
                FROM jsonb_to_recordset($1::jsonb)
                    AS ranked_row(rank bigint, song_id integer, extra jsonb)
            )
            " + TrendingPageSelectSql, conn);
        cmd.Parameters.AddWithValue(NpgsqlDbType.Jsonb, rankedPageJson);
        return await ReadTrendingItemsAsync(cmd, cacheLoadCancellationToken);
    }

    private static async Task<string> ReadTrendingItemsAsync(
        NpgsqlCommand cmd,
        CancellationToken cancellationToken)
    {
        var items = new List<string>();
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            items.Add(reader.GetString(0));
        }

        return items.Count > 0 ? "[" + string.Join(",", items) + "]" : "[]";
    }

    private static string SqlDayNumber(string timestamp) =>
        $"(EXTRACT(EPOCH FROM {timestamp})::double precision / 86400)";

    internal enum TrendingSqlOutput
    {
        /// <summary>The song JSON of one page.</summary>
        Page,
        /// <summary>Rank, song ID and the rank-dependent fields, as JSON rows.</summary>
        RankedList,
    }

    internal async Task<string> ExecuteTrendingSqlAsync(
        RankingRequest request,
        TrendingSqlOutput output,
        int start,
        int limit,
        CancellationToken cacheLoadCancellationToken)
    {
        var clampedDays = request.Days;
        var normalizedStart = start;
        var clampedMaxResults = limit;
        var normalizedMode = request.Mode;
        var normalizedRanking = request.Ranking;
        var normalizedSeed = request.Seed;
        var debug = request.Debug;
        var normalizedExcludedTypes = request.ExcludedSongTypes;
        var normalizedMinYoutube = request.MinYoutubeViews;
        var normalizedMinNico = request.MinNicoViews;
        const string songTypeExpression = "COALESCE(NULLIF(s.raw_json->>'songType', ''), s.song_type, 'Unspecified')";

        var modeCondition = normalizedMode switch
        {
            "surge" when normalizedRanking == "quality" => "AND g.current_window_days >= 3 AND (g.previous_views IS NULL OR (g.baseline_views > g.previous_views AND g.prior_window_days >= 3)) AND g.view_growth >= 750 AND g.surge_rate >= 1.25 AND s.song_type IN ('Original', 'Cover', 'Remix', 'Remaster', 'Arrangement', 'Mashup', 'MusicPV') AND g.quality_score >= 0.45 AND NOT (g.quality_score < 0.60 AND EXISTS (SELECT 1 FROM unnest(g.quality_reasons) reason WHERE reason LIKE 'negative_tag:%')) AND (s.publish_date >= CURRENT_DATE - interval '180 days' OR g.support_score >= 0.10 OR g.growth_rate >= 0.01)",
            "surge" => $"AND g.previous_views IS NOT NULL AND g.baseline_views > g.previous_views AND g.prior_window_days >= 3 AND g.view_growth >= 1000 AND g.surge_rate >= 1.5 AND {songTypeExpression} IN ('Original', 'Cover', 'Remix', 'Remaster', 'MusicPV')",
            "recent" => "AND s.publish_date >= CURRENT_DATE - interval '30 days'",
            "deep" => "AND g.baseline_views BETWEEN 100 AND 150000",
            _ => string.Empty,
        };
        var normalizedModeCondition = modeCondition.Replace("s.song_type", songTypeExpression, StringComparison.Ordinal);
        var orderBy = normalizedMode switch
        {
            // These feeds are user-facing rankings. Keep their order
            // independent of the optional exploration seed and break ties by
            // song ID so repeated requests produce the same list.
            "weekly" => "g.average_daily_growth DESC, g.view_growth DESC, g.quality_score DESC, s.favorited_times DESC NULLS LAST, s.id ASC",
            "surge" when normalizedRanking == "legacy" => "g.surge_rate DESC, g.view_growth DESC, s.favorited_times DESC NULLS LAST, s.id ASC",
            "surge" => "CASE WHEN g.current_window_days >= 7 AND g.previous_views IS NOT NULL AND g.prior_window_days >= 3 THEN 1 ELSE 0 END DESC, g.trend_tier DESC, g.surge_rank_score DESC, g.view_growth DESC, g.quality_score DESC, s.favorited_times DESC NULLS LAST, s.id ASC",
            "recent" => "g.recent_score DESC, g.view_growth DESC, s.publish_date DESC, s.id ASC",
            "alltime" => "g.popular_score DESC, g.view_growth DESC, s.favorited_times DESC NULLS LAST, s.id ASC",
            "pace" => "g.recent_score DESC, g.view_growth DESC, s.publish_date DESC, s.id ASC",
            "deep" => "g.deep_score DESC, g.quality_score DESC, g.view_growth DESC",
            _ => "g.popular_score + (g.ranking_noise - 0.5) * 0.035 DESC, g.growth_rate DESC, s.favorited_times DESC NULLS LAST",
        };
        var sourceTable = normalizedMode switch
        {
            "alltime" or "pace" or "recent" or "deep" => "catalog_candidates",
            "weekly" => "weekly_candidates",
            "surge" when normalizedRanking == "quality" => "surge_ranked",
            _ => "growth",
        };
        var surgeRankScoreExpression = sourceTable == "surge_ranked"
            ? "g.surge_rank_score"
            : "0::double precision";
        var trendTierExpression = sourceTable == "surge_ranked"
            ? "g.trend_tier"
            : "0";
        // Recent songs are intentionally allowed to have zero recorded views;
        // requiring view_growth > 0 made a freshly published song disappear
        // until the first analytics snapshot arrived.
        var minimumCondition = normalizedMode switch
        {
            "growth" => "g.popular_score > 0",
            "weekly" => "g.average_daily_growth > 0",
            "surge" => "g.view_growth > 0",
            "alltime" => "g.popular_score > 0",
            "pace" or "recent" => "g.recent_score > 0",
            _ => "TRUE",
        };
        var debugFields = debug && normalizedMode == "surge"
            ? ", 'qualityScore', ranked.quality_score, 'surgeRankScore', ranked.surge_rank_score, 'qualityReasons', to_jsonb(ranked.quality_reasons)"
            : string.Empty;
        var trendFields = normalizedMode switch
        {
            "weekly" => ", 'averageDailyGrowth', ranked.average_daily_growth, 'trendWindowDays', ROUND(ranked.current_window_days)",
            "surge" => ", 'surgeRate', ranked.surge_rate, 'trendTier', ranked.trend_tier, 'trendWindowDays', ROUND(ranked.current_window_days)",
            _ => string.Empty,
        };
        var filterConditions = new List<string>();
        var nextFilterParameter = 5;
        if (normalizedMinYoutube > 0) filterConditions.Add($"COALESCE(s.youtube_views, 0) >= ${nextFilterParameter++}");
        if (normalizedMinNico > 0) filterConditions.Add($"COALESCE(s.nico_views, 0) >= ${nextFilterParameter++}");
        if (normalizedExcludedTypes.Length > 0) filterConditions.Add($"{songTypeExpression} <> ALL(${nextFilterParameter})");
        var globalFilterCondition = filterConditions.Count > 0 ? "AND " + string.Join(" AND ", filterConditions) : string.Empty;
        await using var conn = await OpenAsync(cacheLoadCancellationToken);
        var viewWeightProfile = await LoadViewWeightProfileAsync(conn, cacheLoadCancellationToken);
        var latestTotalViewsSql = WeightedViewsSql("h.youtube_views", "h.nico_views", viewWeightProfile);
        var baselineTotalViewsSql = WeightedViewsSql("h.youtube_views", "h.nico_views", viewWeightProfile);
        var currentSongTotalViewsSql = WeightedViewsSql("s.youtube_views", "s.nico_views", viewWeightProfile);
        var growthNicoWeightSql = NicoWeightSql("b.youtube_views", viewWeightProfile);
        var catalogCandidateSql = normalizedMode switch
        {
            "weekly" => "SELECT id FROM songs WHERE publish_date BETWEEN CURRENT_DATE - interval '7 days' AND CURRENT_DATE",
            "recent" => "SELECT id FROM songs WHERE publish_date >= CURRENT_DATE - interval '30 days'",
            "alltime" or "pace" => $"""
                SELECT id FROM songs WHERE publish_date >= CURRENT_DATE - interval '90 days'
                UNION
                SELECT id FROM (
                    SELECT s.id
                    FROM songs s
                    WHERE s.publish_date IS NOT NULL
                      AND EXISTS (
                          SELECT 1
                          FROM song_artists sa
                          JOIN artists a ON a.id = sa.artist_id
                          WHERE sa.song_id = s.id
                            AND sa.is_vocalist = TRUE
                            AND a.artist_type IN ({VoiceSynthArtistTypesSql})
                      )
                    ORDER BY s.youtube_views DESC NULLS LAST
                    LIMIT 2000
                ) youtube_top
                UNION
                SELECT id FROM (
                    SELECT s.id
                    FROM songs s
                    WHERE s.publish_date IS NOT NULL
                      AND EXISTS (
                          SELECT 1
                          FROM song_artists sa
                          JOIN artists a ON a.id = sa.artist_id
                          WHERE sa.song_id = s.id
                            AND sa.is_vocalist = TRUE
                            AND a.artist_type IN ({VoiceSynthArtistTypesSql})
                      )
                    ORDER BY s.nico_views DESC NULLS LAST
                    LIMIT 2000
                ) nico_top
                """,
            "deep" => """
                SELECT song_id AS id
                FROM song_discovery_quality
                WHERE discovery_eligible
                ORDER BY quality_score DESC, support_score DESC, song_id
                LIMIT 10000
                """,
            _ => "SELECT id FROM songs WHERE FALSE",
        };
        // A newly initialized daily history cannot provide both a seven-day
        // baseline and the preceding comparison window. During that bootstrap
        // period, surge ranking may use an actual three-to-ten-day window and
        // the existing conservative 100 views/day acceleration floor. Once a
        // song has the complete history, the ORDER BY above always prioritizes
        // the normal seven-day + prior-window evidence.
        var isSurge = normalizedMode == "surge";
        var baselineMinimumDays = isSurge ? 3 : clampedDays;

        // Which songs need their per-service observations read back. The surge
        // feed measures every song that can reach its smallest growth. The
        // other feeds only look for counter steps, so a song without one large
        // increase is left alone.
        var observedSongCondition = isSurge
            ? $"""
                (GREATEST(0, l.youtube_views - b.youtube_views)
                 + ({growthNicoWeightSql} * GREATEST(0, l.nico_views - b.nico_views))) >= {SurgeMeasuredMinimumGrowth}
                """
            : $"""
                l.youtube_views - b.youtube_views >= {CounterStepMinimumViews}
                OR l.nico_views - b.nico_views >= {CounterStepMinimumViews}
                """;
        var baselineSql = isSurge
            ? """
                SELECT b.*, sg.view_growth, sg.prior_views, sg.window_days, sg.prior_window_days, sg.surge_rate
                FROM baseline_rows b
                LEFT JOIN surge_growth sg ON sg.song_id = b.song_id
                """
            : """
                SELECT
                    b.song_id,
                    b.observed_at,
                    b.youtube_views + COALESCE(step.youtube_views, 0)::bigint AS youtube_views,
                    b.nico_views + COALESCE(step.nico_views, 0)::bigint AS nico_views,
                    b.total_views
                FROM baseline_rows b
                LEFT JOIN counter_steps step ON step.song_id = b.song_id
                """;
        var windowGrowthSql = $"""
            (
                CASE WHEN b.youtube_views >= 100 THEN GREATEST(0, l.youtube_views - b.youtube_views) ELSE 0 END
                + ({growthNicoWeightSql} * CASE WHEN b.nico_views >= 100 THEN GREATEST(0, l.nico_views - b.nico_views) ELSE 0 END)
            )
            """;
        var viewGrowthSql = isSurge ? "COALESCE(b.view_growth, 0)" : windowGrowthSql;
        var windowDaysSql = isSurge
            ? "b.window_days"
            : "EXTRACT(EPOCH FROM (l.observed_at - b.observed_at)) / 86400.0";

        var rankingCtesSql = $@"
            WITH latest_watermark AS (
                SELECT MAX(recorded_at) AS observed_at
                FROM view_history
            ),
            history_observation_groups AS NOT MATERIALIZED (
                -- This projection has one consumer. Stream it into the carry
                -- window instead of writing and rereading all 21 days of rows.
                -- Only the shared history_windows result is materialized below.
                -- YouTube and NicoNico are acquired independently. Explicit
                -- observation flags distinguish a real zero from a missing
                -- service sample without guessing from the counter value.
                SELECT
                    h.song_id,
                    h.id AS observation_id,
                    h.recorded_at,
                    CASE WHEN h.youtube_observed THEN h.youtube_views END AS youtube_views,
                    CASE WHEN h.nico_observed THEN h.nico_views END AS nico_views
                FROM view_history h
                CROSS JOIN latest_watermark watermark
                WHERE watermark.observed_at IS NOT NULL
                  AND h.recorded_at >= watermark.observed_at - interval '21 days'
            ),
            history_filled AS NOT MATERIALIZED (
                -- A cumulative counter cannot legitimately decrease. Running
                -- maxima both carry independent-service gaps and suppress API
                -- regressions without fabricating a pre-observation value.
                SELECT
                    h.song_id,
                    h.recorded_at,
                    MAX(h.youtube_views) OVER (
                        PARTITION BY h.song_id
                        ORDER BY h.recorded_at, h.observation_id
                        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                    ) AS youtube_views,
                    MAX(h.nico_views) OVER (
                        PARTITION BY h.song_id
                        ORDER BY h.recorded_at, h.observation_id
                        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                    ) AS nico_views
                FROM history_observation_groups h
            ),
            history_windows AS MATERIALIZED (
                SELECT
                    h.song_id,
                    h.recorded_at,
                    h.youtube_views,
                    h.nico_views,
                    last_value(h.recorded_at) OVER normal_window AS normal_baseline_at,
                    last_value(h.recorded_at) OVER fallback_window AS fallback_baseline_at
                FROM history_filled h
                WINDOW
                    normal_window AS (
                        PARTITION BY h.song_id
                        ORDER BY h.recorded_at
                        RANGE BETWEEN interval '10 days' PRECEDING AND interval '7 days' PRECEDING
                    ),
                    fallback_window AS (
                        PARTITION BY h.song_id
                        ORDER BY h.recorded_at
                        RANGE BETWEEN interval '10 days' PRECEDING AND interval '3 days' PRECEDING
                    )
            ),
            latest AS (
                SELECT DISTINCT ON (h.song_id)
                       h.song_id,
                       h.recorded_at AS observed_at,
                       h.youtube_views,
                       h.nico_views,
                       {latestTotalViewsSql} AS total_views
                FROM history_windows h
                JOIN songs latest_song ON latest_song.id = h.song_id
                JOIN song_discovery_quality latest_quality
                  ON latest_quality.song_id = h.song_id
                 AND latest_quality.discovery_eligible = TRUE
                CROSS JOIN latest_watermark watermark
                WHERE watermark.observed_at IS NOT NULL
                  AND h.recorded_at >= watermark.observed_at - interval '24 hours'
                  AND EXISTS (
                      SELECT 1
                      FROM song_artists latest_song_artist
                      JOIN artists latest_artist ON latest_artist.id = latest_song_artist.artist_id
                      WHERE latest_song_artist.song_id = latest_song.id
                        AND latest_song_artist.is_vocalist = TRUE
                        AND latest_artist.artist_type IN ({VoiceSynthArtistTypesSql})
                  )
                  AND EXISTS (
                      SELECT 1 FROM pvs latest_pv
                      WHERE latest_pv.song_id = latest_song.id AND latest_pv.disabled = FALSE
                  )
                ORDER BY h.song_id, h.recorded_at DESC
            ),
            baseline_rows AS (
                SELECT latest.song_id,
                       h.recorded_at AS observed_at,
                       h.youtube_views,
                       h.nico_views,
                       {baselineTotalViewsSql} AS total_views
                FROM latest
                JOIN history_windows latest_window
                  ON latest_window.song_id = latest.song_id
                 AND latest_window.recorded_at = latest.observed_at
                JOIN history_windows h
                  ON h.song_id = latest.song_id
                 AND h.recorded_at = CASE
                     WHEN {baselineMinimumDays} = $1::int THEN latest_window.normal_baseline_at
                     ELSE COALESCE(latest_window.normal_baseline_at, latest_window.fallback_baseline_at)
                 END
            ),
            observed_songs AS MATERIALIZED (
                SELECT b.song_id, l.observed_at, s.publish_date
                FROM baseline_rows b
                JOIN latest l ON l.song_id = b.song_id
                JOIN songs s ON s.id = b.song_id
                WHERE {observedSongCondition}
            ),
            service_segments AS (
                -- One row between two neighbouring observations of the same
                -- service. The services are fetched on different days, some of
                -- them weekly, so a carried value says nothing about when the
                -- views arrived. The rate between two observations does.
                -- Times are day numbers, which are cheap to compare.
                SELECT
                    segment.*,
                    (segment.ended_views - segment.started_views)
                        / (segment.ended_day - segment.started_day) AS daily_views,
                    (segment.started_views - segment.previous_views)
                        / NULLIF(segment.started_day - segment.previous_day, 0) AS daily_views_before,
                    (segment.next_views - segment.ended_views)
                        / NULLIF(segment.next_day - segment.ended_day, 0) AS daily_views_after
                FROM (
                    SELECT
                        o.song_id,
                        o.service,
                        o.publish_date,
                        {SqlDayNumber("o.observed_at")} AS observed_day,
                        o.recorded_day AS started_day,
                        o.views AS started_views,
                        LEAD(o.recorded_day) OVER in_order AS ended_day,
                        LEAD(o.views) OVER in_order AS ended_views,
                        LAG(o.recorded_day) OVER in_order AS previous_day,
                        LAG(o.views) OVER in_order AS previous_views,
                        LEAD(o.recorded_day, 2) OVER in_order AS next_day,
                        LEAD(o.views, 2) OVER in_order AS next_views,
                        MIN(o.recorded_day) OVER all_rows AS first_day,
                        MAX(o.recorded_day) OVER all_rows AS last_day,
                        MAX(o.views) OVER all_rows AS last_views
                    FROM (
                        SELECT
                            song.song_id,
                            song.observed_at,
                            song.publish_date,
                            sample.service,
                            h.recorded_day,
                            MAX(sample.views) OVER (
                                PARTITION BY song.song_id, sample.service
                                ORDER BY h.recorded_day
                            ) AS views
                        FROM observed_songs song
                        CROSS JOIN LATERAL (
                            -- OFFSET 0 keeps this an index read per song.
                            SELECT history.*, {SqlDayNumber("history.recorded_at")} AS recorded_day
                            FROM view_history history
                            WHERE history.song_id = song.song_id
                              AND history.recorded_at >= song.observed_at - interval '30 days'
                              AND history.recorded_at <= song.observed_at
                            OFFSET 0
                        ) h
                        CROSS JOIN LATERAL (VALUES
                            ('youtube', h.youtube_views, h.youtube_observed),
                            ('nico', h.nico_views, h.nico_observed)
                        ) AS sample(service, views, observed)
                        WHERE sample.observed
                    ) o
                    WINDOW
                        in_order AS (PARTITION BY o.song_id, o.service ORDER BY o.recorded_day),
                        all_rows AS (PARTITION BY o.song_id, o.service)
                ) segment
                WHERE segment.ended_day > segment.started_day
            ),
            checked_segments AS (
                -- When another video is linked to a song, its whole lifetime
                -- count arrives between two observations. Such a step is far
                -- faster than the time before and after it. A newer song has
                -- no settled speed yet, so its first big day is not a step.
                SELECT
                    s.*,
                    s.publish_date < CURRENT_DATE - interval '14 days'
                        AND s.ended_views - s.started_views >= {CounterStepMinimumViews}
                        AND s.daily_views > {CounterStepSpeedRatio} * s.daily_views_before
                        AND (s.daily_views_after IS NULL
                             OR s.daily_views > {CounterStepSpeedRatio} * s.daily_views_after)
                        AS is_step
                FROM service_segments s
            ),
            counter_steps AS (
                -- What a step added beyond the speed that followed it. The
                -- newest observation is not judged until the next one arrives.
                SELECT
                    b.song_id,
                    SUM(step.extra_views) FILTER (WHERE step.service = 'youtube') AS youtube_views,
                    SUM(step.extra_views) FILTER (WHERE step.service = 'nico') AS nico_views
                FROM (
                    SELECT
                        c.song_id,
                        c.service,
                        c.ended_day,
                        (c.daily_views - c.daily_views_after) * (c.ended_day - c.started_day) AS extra_views
                    FROM checked_segments c
                    WHERE c.is_step AND c.daily_views_after IS NOT NULL
                ) step
                JOIN baseline_rows b
                  ON b.song_id = step.song_id
                 AND step.ended_day > {SqlDayNumber("b.observed_at")}
                GROUP BY b.song_id
            ),
            service_growth AS (
                -- The last seven days up to the service's own newest
                -- observation, and the seven days before them. A service
                -- without three days in the earlier period has no usual speed
                -- (prior_days stays NULL). A step inside the two periods makes
                -- them incomparable, so that service is left out.
                SELECT *
                FROM (
                    SELECT
                        c.song_id,
                        c.service,
                        LEAST(7, c.last_day - c.first_day) AS days,
                        CASE WHEN c.last_day - c.first_day >= 10
                            THEN LEAST(7, c.last_day - 7 - c.first_day)
                        END AS prior_days,
                        c.last_views - SUM(c.daily_views * overlap.days) AS baseline_views,
                        SUM(c.daily_views * overlap.days) AS views,
                        SUM(c.daily_views * overlap.prior_days) AS prior_views
                    FROM checked_segments c
                    CROSS JOIN LATERAL (
                        SELECT
                            GREATEST(0, c.ended_day - GREATEST(c.started_day, c.last_day - 7)) AS days,
                            GREATEST(0, LEAST(c.ended_day, c.last_day - 7)
                                - GREATEST(c.started_day, c.last_day - 14)) AS prior_days
                    ) overlap
                    WHERE c.ended_day > c.last_day - 14
                      AND c.last_day >= c.observed_day - 10
                    GROUP BY c.song_id, c.service, c.first_day, c.last_day, c.last_views
                    HAVING NOT COALESCE(BOOL_OR(c.is_step), FALSE)
                ) measured
                WHERE measured.days >= 3 AND measured.baseline_views >= 100
            ),
            surge_growth AS (
                -- Compare only services that have both periods. When no service
                -- has them, the bootstrap rule compares with 100 views/day.
                SELECT
                    weighted.song_id,
                    SUM(weighted.weight * weighted.views) AS view_growth,
                    MAX(weighted.days) AS window_days,
                    MAX(weighted.prior_days) AS prior_window_days,
                    SUM(weighted.weight * weighted.prior_views)
                        FILTER (WHERE weighted.prior_days IS NOT NULL) AS prior_views,
                    COALESCE(
                        SUM(weighted.weight * weighted.views / weighted.days)
                            FILTER (WHERE weighted.prior_days IS NOT NULL)
                        / GREATEST(100.0, SUM(weighted.weight * weighted.prior_views / weighted.prior_days)),
                        SUM(weighted.weight * weighted.views / weighted.days) / 100.0
                    ) AS surge_rate
                FROM (
                    SELECT
                        g.*,
                        CASE WHEN g.service = 'youtube' THEN 1 ELSE {growthNicoWeightSql} END AS weight
                    FROM service_growth g
                    JOIN baseline_rows b ON b.song_id = g.song_id
                ) weighted
                GROUP BY weighted.song_id
            ),
            baseline AS MATERIALIZED (
                -- Joined on its own: the planner expects a few rows here and
                -- would otherwise compare every song with every other one.
                {baselineSql}
            ),
            growth AS (
                SELECT
                    s.id AS song_id,
                    b.total_views AS baseline_views,
                    {(isSurge ? "b.total_views - b.prior_views" : "NULL::double precision")} AS previous_views,
                    {windowDaysSql} AS current_window_days,
                    {(isSurge ? "b.prior_window_days" : "NULL::double precision")} AS prior_window_days,
                    {viewGrowthSql} AS view_growth,
                    (
                        GREATEST(0, l.youtube_views - b.youtube_views)
                        + ({growthNicoWeightSql} * GREATEST(0, l.nico_views - b.nico_views))
                    )::double precision
                    / GREATEST(1.0, EXTRACT(EPOCH FROM (l.observed_at - b.observed_at)) / 86400.0)
                    AS average_daily_growth,
                    CASE
                        WHEN b.total_views > 0
                            THEN {viewGrowthSql}::double precision / b.total_views
                        ELSE 0
                    END AS growth_rate,
                    {(isSurge ? "COALESCE(b.surge_rate, 0)" : "0")}::double precision AS surge_rate,
                    (
                        CASE WHEN b.youtube_views >= 100
                            THEN LN(1 + GREATEST(0, l.youtube_views - b.youtube_views))
                            ELSE 0.35 * LN(1 + l.youtube_views)
                        END
                        + LN(1 + ({growthNicoWeightSql} * CASE WHEN b.nico_views >= 100
                            THEN GREATEST(0, l.nico_views - b.nico_views)
                            ELSE 0.35 * l.nico_views
                        END))
                        + 0.5 * LN(1 + COALESCE(s.favorited_times, 0))
                    ) AS popular_score,
                    CASE WHEN COALESCE(q.duration_score, 0.5) < 0.50
                        THEN GREATEST(0, COALESCE(q.quality_score, 0.5) - 0.25)
                        ELSE COALESCE(q.quality_score, 0.5)
                    END AS quality_score,
                    COALESCE(q.duration_score, 0.5) AS duration_score,
                    COALESCE(q.support_score, 0) AS support_score,
                    COALESCE(q.reason_codes, ARRAY['quality_missing']::text[]) AS quality_reasons,
                    COALESCE(q.discovery_eligible, FALSE) AS discovery_eligible,
                    (
                        (
                            CASE WHEN b.youtube_views >= 100 THEN GREATEST(0, l.youtube_views - b.youtube_views) ELSE 0 END
                            + ({growthNicoWeightSql} * CASE WHEN b.nico_views >= 100 THEN GREATEST(0, l.nico_views - b.nico_views) ELSE 0 END)
                        )
                        * EXP(-GREATEST(0, CURRENT_DATE - s.publish_date) / 30.0)
                    ) AS recent_score,
                    CASE WHEN $4 = 0 THEN 0.5
                         ELSE mod(abs(hashtext(s.id::text || ':' || $4::text))::bigint, 100000)::double precision / 100000.0
                    END AS ranking_noise
                FROM baseline b
                JOIN songs s ON s.id = b.song_id
                JOIN latest l ON l.song_id = b.song_id
                LEFT JOIN song_discovery_quality q ON q.song_id = s.id
            ),
            surge_ranked AS (
                SELECT
                    g.*,
                    PERCENT_RANK() OVER (ORDER BY g.view_growth) AS growth_percentile,
                    PERCENT_RANK() OVER (ORDER BY g.surge_rate) AS acceleration_percentile,
                    PERCENT_RANK() OVER (ORDER BY g.growth_rate) AS relative_growth_percentile,
                    CASE
                        WHEN g.view_growth >= 1000 AND g.surge_rate >= 1.5 THEN 2
                        ELSE 1
                    END AS trend_tier,
                    (
                        0.30 * PERCENT_RANK() OVER (ORDER BY g.view_growth)
                        + 0.25 * PERCENT_RANK() OVER (ORDER BY g.surge_rate)
                        + 0.25 * PERCENT_RANK() OVER (ORDER BY g.growth_rate)
                        + 0.20 * g.quality_score
                    ) AS surge_rank_score
                FROM growth g
            ),
            catalog_candidates AS (
                SELECT
                    s.id AS song_id,
                    {currentSongTotalViewsSql}::double precision AS baseline_views,
                    NULL::double precision AS previous_views,
                    0::double precision AS current_window_days,
                    0::double precision AS prior_window_days,
                    {currentSongTotalViewsSql}::double precision AS view_growth,
                    (
                        {currentSongTotalViewsSql}::double precision
                        / GREATEST(1, CURRENT_DATE - s.publish_date)
                    ) AS average_daily_growth,
                    (
                        {currentSongTotalViewsSql}::double precision
                        / GREATEST(1, CURRENT_DATE - s.publish_date)
                    ) AS growth_rate,
                    0::double precision AS surge_rate,
                    LN(1 + {currentSongTotalViewsSql}) AS popular_score,
                    COALESCE(q.quality_score, 0.5) AS quality_score,
                    COALESCE(q.duration_score, 0.5) AS duration_score,
                    COALESCE(q.support_score, 0) AS support_score,
                    COALESCE(q.reason_codes, ARRAY['quality_missing']::text[]) AS quality_reasons,
                    -- A missing quality row is normal for a newly ingested
                    -- song. Keep explicit FALSE values excluded, but let the
                    -- recent feed surface unscored new releases.
                    COALESCE(q.discovery_eligible, TRUE) AS discovery_eligible,
                    0::double precision AS surge_rank_score,
                    (
                        {currentSongTotalViewsSql}::double precision
                        / GREATEST(1, CURRENT_DATE - s.publish_date)
                    ) AS recent_score,
                    CASE WHEN $4 = 0 THEN 0.5
                         ELSE mod(abs(hashtext(s.id::text || ':' || $4::text))::bigint, 100000)::double precision / 100000.0
                    END AS ranking_noise,
                    (
                        0.60 * COALESCE(q.quality_score, 0.5)
                        + 0.20 * COALESCE(q.support_score, 0)
                        + 0.15 * CASE WHEN EXISTS (
                            SELECT 1 FROM song_features sf
                            WHERE sf.song_id = s.id AND sf.audio_computed IS TRUE
                        ) THEN 1.0 ELSE 0.0 END
                        + 0.05 * CASE WHEN $4 = 0 THEN 0.5
                            ELSE mod(abs(hashtext('deep:' || s.id::text || ':' || $4::text))::bigint, 100000)::double precision / 100000.0
                          END
                    ) AS deep_score
                FROM songs s
                JOIN ({catalogCandidateSql}) candidate ON candidate.id = s.id
                LEFT JOIN song_discovery_quality q ON q.song_id = s.id
                WHERE s.publish_date IS NOT NULL
            ),
            weekly_candidates AS (
                -- Established songs use the measured seven-day history
                -- window. Songs published in the last seven days use their
                -- complete lifetime counters divided by their actual age
                -- (minimum one day), so a new release is not diluted by a
                -- seven-day denominator or penalized for lacking a baseline.
                SELECT
                    g.song_id,
                    (g.average_daily_growth * GREATEST(1.0, g.current_window_days)) AS view_growth,
                    g.growth_rate,
                    g.surge_rate,
                    g.current_window_days,
                    g.quality_score,
                    g.quality_reasons,
                    g.discovery_eligible,
                    g.average_daily_growth
                FROM growth g
                JOIN songs s ON s.id = g.song_id
                WHERE s.publish_date < CURRENT_DATE - interval '7 days'

                UNION ALL

                SELECT
                    c.song_id,
                    c.view_growth,
                    c.growth_rate,
                    c.surge_rate,
                    GREATEST(1.0, (CURRENT_DATE - s.publish_date)::double precision) AS current_window_days,
                    c.quality_score,
                    c.quality_reasons,
                    c.discovery_eligible,
                    c.average_daily_growth
                FROM catalog_candidates c
                JOIN songs s ON s.id = c.song_id
                WHERE s.publish_date BETWEEN CURRENT_DATE - interval '7 days' AND CURRENT_DATE
            ),
            ranked_ids AS (
                SELECT
                    s.id AS song_id,
                    g.view_growth,
                    g.average_daily_growth,
                    g.growth_rate,
                    g.surge_rate,
                    g.current_window_days,
                    {trendTierExpression} AS trend_tier,
                    g.quality_score,
                    {surgeRankScoreExpression} AS surge_rank_score,
                    g.quality_reasons,
                    ROW_NUMBER() OVER (ORDER BY {orderBy}) AS rank
                FROM {sourceTable} g
                JOIN songs s ON s.id = g.song_id
                WHERE {minimumCondition}
                  AND g.discovery_eligible
                  {globalFilterCondition}
                  AND EXISTS (
                      SELECT 1
                      FROM song_artists sa
                      JOIN artists a ON a.id = sa.artist_id
                      WHERE sa.song_id = s.id
                        AND sa.is_vocalist = TRUE
                        AND a.artist_type IN ({VoiceSynthArtistTypesSql})
                  )
                  AND EXISTS (
                      SELECT 1 FROM pvs p
                      WHERE p.song_id = s.id AND p.disabled = FALSE
                  )
                  {normalizedModeCondition}
            ),
            limited_ids AS (
                SELECT song_id, view_growth, average_daily_growth, growth_rate, surge_rate, current_window_days, trend_tier, quality_score, surge_rank_score, quality_reasons, rank
                FROM ranked_ids
                WHERE rank > $2
                ORDER BY rank
                LIMIT $3
            )
            ";
        // The fields that depend on the ranking are built here, with the
        // ranking's own types, and merged into the song JSON afterwards. A
        // cached list therefore produces the same JSON as the full query.
        var rankedPageSql = $@",
            ranked_page AS (
                SELECT
                    ranked.rank,
                    ranked.song_id,
                    jsonb_build_object(
                        'viewGrowth', ranked.view_growth,
                        'growthRate', ranked.growth_rate{trendFields}{debugFields}
                    ) AS extra
                FROM limited_ids ranked
            )
            ";
        var sql = rankingCtesSql + rankedPageSql + (output == TrendingSqlOutput.RankedList
            ? @"
            SELECT jsonb_build_object(
                'rank', ranked.rank,
                'song_id', ranked.song_id,
                'extra', ranked.extra,
                -- The values the global filters test, so a filtered request
                -- can be cut from this unfiltered list.
                'song_type', " + songTypeExpression + @",
                'youtube_views', s.youtube_views,
                'nico_views', s.nico_views
            )::text
            FROM ranked_page ranked
            JOIN songs s ON s.id = ranked.song_id
            ORDER BY ranked.rank"
            : TrendingPageSelectSql);
        if (normalizedMode is "weekly" or "surge")
        {
            // Compiling this many expressions costs more than it saves: without
            // JIT the weekly feed took 14 s instead of 28 s on the SBC. The
            // connection pool resets the setting when the connection returns.
            await using var disableJit = new NpgsqlCommand("SET jit = off", conn);
            await disableJit.ExecuteNonQueryAsync(cacheLoadCancellationToken);
        }

        await using var cmd = new NpgsqlCommand(sql, conn);
        // The surge feed evaluates several million daily history rows. Its
        // candidate is warmed before readiness and refreshed in the background,
        // so a cold database must be allowed to finish without exposing that
        // work to an interactive request or publishing an empty fallback.
        cmd.CommandTimeout = normalizedMode is "weekly" or "surge" ? 90 : 30;
        cmd.Parameters.AddWithValue(clampedDays);
        cmd.Parameters.AddWithValue(normalizedStart);
        cmd.Parameters.AddWithValue(clampedMaxResults);
        cmd.Parameters.AddWithValue(normalizedSeed);
        if (normalizedMinYoutube > 0) cmd.Parameters.AddWithValue(normalizedMinYoutube);
        if (normalizedMinNico > 0) cmd.Parameters.AddWithValue(normalizedMinNico);
        if (normalizedExcludedTypes.Length > 0) cmd.Parameters.Add(new NpgsqlParameter { Value = normalizedExcludedTypes, NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Text });

        return await ReadTrendingItemsAsync(cmd, cacheLoadCancellationToken);
    }

    // The song JSON for one page, read from ranked_page (rank, song_id, extra).
    // Both the full query and a page cut from a cached ranked list use it.
    private const string TrendingPageSelectSql = @"
            SELECT jsonb_strip_nulls(jsonb_build_object(
                'id', s.id,
                'name', COALESCE(s.raw_json->'name', to_jsonb(s.name)),
                'defaultName', COALESCE(s.raw_json->'defaultName', to_jsonb(s.name)),
                'defaultNameLanguage', COALESCE(s.raw_json->'defaultNameLanguage', '""Default""'::jsonb),
                'artistString', to_jsonb(COALESCE(s.artist_string, '')),
                'createDate', COALESCE(s.raw_json->'createDate', '""""'::jsonb),
                'publishDate', COALESCE(s.raw_json->'publishDate', to_jsonb(s.publish_date)),
                'favoritedTimes', COALESCE(to_jsonb(s.favorited_times), '0'::jsonb),
                'lengthSeconds', COALESCE(to_jsonb(s.length_seconds), '0'::jsonb),
                'ratingScore', COALESCE(s.raw_json->'ratingScore', '0'::jsonb),
                'songType', COALESCE(s.raw_json->'songType', to_jsonb(COALESCE(s.song_type, 'Unspecified'))),
                'status', COALESCE(s.raw_json->'status', '""Finished""'::jsonb),
                'version', COALESCE(s.raw_json->'version', '0'::jsonb),
                'originalVersionId', s.raw_json->'originalVersionId',
                'pvServices', COALESCE(s.raw_json->'pvServices', '""""'::jsonb),
                'youtubeViews', s.youtube_views,
                'nicoViews', s.nico_views,
                'isSelfCover', s.is_self_cover,
                'hasLyrics', EXISTS (SELECT 1 FROM song_lyrics sl WHERE sl.song_id = s.id),
                'audioComputed', EXISTS (
                    SELECT 1 FROM song_features sf
                    WHERE sf.song_id = s.id AND sf.audio_computed IS TRUE
                ),
                'chorusStartSeconds', (SELECT aa.chorus_start_seconds FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                'chorusEndSeconds', (SELECT aa.chorus_end_seconds FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                'chorusConfidence', (SELECT aa.chorus_confidence FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                'thumbUrl', COALESCE(s.raw_json->'thumbUrl', s.raw_json->'pvs'->0->'thumbUrl'),
                'artists', COALESCE((
                    SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                        'id', credit->'id',
                        'name', credit->'name',
                        'roles', credit->'roles',
                        'effectiveRoles', credit->'effectiveRoles',
                        'categories', credit->'categories',
                        'isCustomName', credit->'isCustomName',
                        'isSupport', credit->'isSupport',
                        'artist', CASE
                            WHEN jsonb_typeof(credit->'artist') = 'object' THEN
                                jsonb_strip_nulls(jsonb_build_object(
                                    'id', credit->'artist'->'id',
                                    'name', credit->'artist'->'name',
                                    'artistType', credit->'artist'->'artistType'
                                ))
                            ELSE NULL
                        END
                    )))
                    FROM jsonb_array_elements(
                        CASE WHEN jsonb_typeof(s.raw_json->'artists') = 'array'
                            THEN s.raw_json->'artists' ELSE '[]'::jsonb END
                    ) credit
                ), '[]'::jsonb),
                'pvs', COALESCE((
                    SELECT jsonb_agg(pv - 'description')
                    FROM jsonb_array_elements(
                        CASE WHEN jsonb_typeof(s.raw_json->'pvs') = 'array'
                            THEN s.raw_json->'pvs' ELSE '[]'::jsonb END
                    ) pv
                ), '[]'::jsonb),
                'tags', COALESCE((
                    SELECT jsonb_agg(jsonb_build_object(
                        'tag', jsonb_build_object('name', tag_entry->'tag'->'name')
                    ))
                    FROM jsonb_array_elements(
                        CASE WHEN jsonb_typeof(s.raw_json->'tags') = 'array'
                            THEN s.raw_json->'tags' ELSE '[]'::jsonb END
                    ) tag_entry
                    WHERE tag_entry->'tag'->>'name' IS NOT NULL
                ), '[]'::jsonb)
            ) || ranked.extra)::text
            FROM ranked_page ranked
            JOIN songs s ON s.id = ranked.song_id
            ORDER BY ranked.rank";
}
