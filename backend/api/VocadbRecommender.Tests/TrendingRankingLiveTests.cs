using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// Runs the weekly and surge rankings over a small view history and checks
/// the numbers they report. Fixture songs use IDs 9007000xx, which no other
/// test inserts. The only other view history comes from ViewHistoryLiveTests,
/// which writes older samples and deletes them, so the fixture's newest
/// sample is the ranking's watermark. Niconico counts stay zero, so the
/// platform weight never changes a number. Only the steady songs of
/// <see cref="ServiceFixtureSql"/> have Niconico views.
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class TrendingRankingLiveTests : IDisposable
{
    private const int UnobservedSampleSong = 900700001;
    private const int RegressionSong = 900700002;
    private const int BaselineWindowSong = 900700003;
    private const int NewReleaseSong = 900700004;
    private const int TiedSong = 900700005;
    private const int BootstrapSurgeSong = 900700006;
    private const int SteadyWeeklyNicoSong = 900700011;
    private const int SteadyWeeklyYoutubeSong = 900700012;
    private const int DoubledSong = 900700013;
    private const int LinkedVideoSong = 900700014;
    private const int UnconfirmedStepSong = 900700015;
    private const int LastingRiseSong = 900700016;
    private const int NewSongFirstJumpSong = 900700017;

    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(60));

    public void Dispose() => _timeout.Dispose();

    [LivePostgresFact]
    public async Task Weekly_MeasuresObservedMonotonicGrowthFromTheSevenToTenDayBaseline()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, FixtureSql);

        var json = await CreateService(connectionString).GetTrendingSongsJsonAsync(
            days: 7,
            start: 0,
            maxResults: 100,
            mode: "weekly",
            forceRefresh: true,
            cancellationToken: _timeout.Token);
        var rows = FixtureRows(json);

        // Highest average daily growth first; equal songs by ID. The bootstrap
        // song has no sample seven to ten days back, so the weekly feed skips it.
        Assert.Equal(
            [NewReleaseSong, BaselineWindowSong, RegressionSong, UnobservedSampleSong, TiedSong],
            rows.Select(row => row.Id).ToList());
        // A song published two days ago divides its lifetime views by its age.
        AssertWeekly(rows[0], averageDailyGrowth: 1500, viewGrowth: 3000, windowDays: 2);
        // Growth from the day-9 sample (1000) to the newest (1900), not from day 12 or day 5.
        AssertWeekly(rows[1], averageDailyGrowth: 100, viewGrowth: 900, windowDays: 9);
        // The counter fell from 1600 to 1200; the highest seen value stands.
        AssertWeekly(rows[2], averageDailyGrowth: 75, viewGrowth: 600, windowDays: 8);
        // The newest sample was not observed, so its stored 9000 does not count.
        AssertWeekly(rows[3], averageDailyGrowth: 50, viewGrowth: 400, windowDays: 8);
        AssertWeekly(rows[4], averageDailyGrowth: 50, viewGrowth: 400, windowDays: 8);
    }

    [LivePostgresFact]
    public async Task Surge_KeepsASongWhosePriorWindowDoesNotExistYet()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, FixtureSql);

        var json = await CreateService(connectionString).GetTrendingSongsJsonAsync(
            days: 7,
            start: 0,
            maxResults: 100,
            mode: "surge",
            forceRefresh: true,
            cancellationToken: _timeout.Token);
        var rows = FixtureRows(json);

        // Five days of history give a baseline but no prior window. The missing
        // prior window must stay missing: counted as zero views, it would turn
        // into a prior window of unknown length and drop the song. The other
        // fixture songs grow too little or too evenly to surge.
        var row = Assert.Single(rows);
        Assert.Equal(BootstrapSurgeSong, row.Id);
        Assert.Equal(5, row.Number("trendWindowDays"), 6);
        // 4000 views in 5 days against the 100 views/day floor.
        Assert.Equal(8, row.Number("surgeRate"), 6);
        Assert.Equal(2, row.Number("trendTier"), 6);
    }

    [LivePostgresFact]
    public async Task Surge_ComparesEachServiceWithItsOwnPreviousWeek()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, FixtureSql + ServiceFixtureSql);

        var json = await CreateService(connectionString).GetTrendingSongsJsonAsync(
            days: 7,
            start: 0,
            maxResults: 100,
            mode: "surge",
            forceRefresh: true,
            cancellationToken: _timeout.Token);
        var rows = FixtureRows(json).ToDictionary(row => row.Id);

        // The two steady songs grow at one speed. Their weekly service must not
        // count two weeks of views against a week that shows none. The linked
        // video's lifetime count is not growth, and a step on the newest sample
        // waits for the next one.
        Assert.Equal(
            [BootstrapSurgeSong, DoubledSong, LastingRiseSong, NewSongFirstJumpSong],
            rows.Keys.Order().ToList());
        // 500 views/day, then 1000 views/day.
        Assert.Equal(2, rows[DoubledSong].Number("surgeRate"), 3);
        Assert.Equal(7000, rows[DoubledSong].Number("viewGrowth"), 3);
        Assert.Equal(7, rows[DoubledSong].Number("trendWindowDays"), 6);
        // Four days of 60000 and three of 100 against 100 views/day.
        Assert.Equal(240300, rows[LastingRiseSong].Number("viewGrowth"), 3);
        Assert.Equal(240300 / 7.0 / 100, rows[LastingRiseSong].Number("surgeRate"), 3);
        // Published ten days ago, so its one big day is its own.
        Assert.Equal(100600, rows[NewSongFirstJumpSong].Number("viewGrowth"), 3);
    }

    [LivePostgresFact]
    public async Task Weekly_LeavesOutTheLifetimeCountOfANewlyLinkedVideo()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, FixtureSql + ServiceFixtureSql);

        var json = await CreateService(connectionString).GetTrendingSongsJsonAsync(
            days: 7,
            start: 0,
            maxResults: 100,
            mode: "weekly",
            forceRefresh: true,
            cancellationToken: _timeout.Token);
        var rows = FixtureRows(json).ToDictionary(row => row.Id);

        AssertWeekly(rows[LinkedVideoSong], averageDailyGrowth: 100, viewGrowth: 700, windowDays: 7);
        // Only the surge feed waits for the sample after a step.
        AssertWeekly(rows[UnconfirmedStepSong], averageDailyGrowth: 300600 / 7.0, viewGrowth: 300600, windowDays: 7);
        AssertWeekly(rows[LastingRiseSong], averageDailyGrowth: 240300 / 7.0, viewGrowth: 240300, windowDays: 7);
        AssertWeekly(rows[NewSongFirstJumpSong], averageDailyGrowth: 100600 / 7.0, viewGrowth: 100600, windowDays: 7);
    }

    [LivePostgresFact]
    public async Task PagesCutFromTheRankedList_MatchTheFullQuery()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, FixtureSql);
        var db = CreateService(connectionString);

        foreach (var (mode, debug) in new[]
        {
            ("weekly", false), ("surge", false), ("surge", true),
            ("alltime", false), ("pace", false), ("recent", false), ("deep", false),
        })
        for (var start = 0; start < 6; start += 2)
        {
            var days = mode is "weekly" or "surge" ? 7 : 30;
            var request = RankingRequest.Create(
                days, start, 2, mode, null, 0, debug, null, null, null);
            var full = await db.ExecuteTrendingSqlAsync(
                request,
                DbService.TrendingSqlOutput.Page,
                request.Start,
                request.MaxResults,
                _timeout.Token);
            var fromList = await db.GetTrendingSongsJsonAsync(
                days,
                start,
                2,
                mode,
                debug: debug,
                forceRefresh: start == 0,
                cancellationToken: _timeout.Token);
            Assert.Equal(full, fromList);
        }
    }

    [LivePostgresFact]
    public async Task FilteredPagesCutFromTheUnfilteredList_MatchTheFilteredQuery()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, FixtureSql + @"
            UPDATE songs SET song_type = 'Cover' WHERE id IN (900700002, 900700004);
            UPDATE songs SET raw_json = '{""songType"": ""Remix""}'::jsonb WHERE id = 900700005;");
        var db = CreateService(connectionString);
        var filters = new (long? MinYoutube, long? MinNico, string[]? Excluded)[]
        {
            (null, null, ["Cover"]),
            (null, null, ["Remix", "Cover"]),
            (1500, null, null),
            (1500, null, ["Cover"]),
            (null, 1, null),
            (null, null, ["Original"]),
        };

        foreach (var (mode, debug) in new[]
        {
            ("weekly", false), ("surge", false), ("surge", true),
            ("alltime", false), ("pace", false), ("recent", false), ("deep", false),
        })
        foreach (var (minYoutube, minNico, excluded) in filters)
        foreach (var depth in new[] { DbService.TrendingRankedListDepth, 2 })
        for (var start = 0; start < 4; start++)
        {
            var days = mode is "weekly" or "surge" ? 7 : 30;
            var request = RankingRequest.Create(
                days, start, 1, mode, null, 0, debug, minYoutube, minNico, excluded);
            var full = await db.ExecuteTrendingSqlAsync(
                request,
                DbService.TrendingSqlOutput.Page,
                request.Start,
                request.MaxResults,
                _timeout.Token);
            // Depth 2 leaves the list shorter than the filtered pages, so
            // those pages must fall back to the full filtered query.
            var fromList = await db.LoadTrendingPageAsync(
                request,
                depth,
                forceRefresh: start == 0,
                _timeout.Token);
            Assert.Equal(full, fromList);
        }
    }

    [Fact]
    public void FilterRankedList_AppliesTheSqlFilterTests()
    {
        const string list = """
            [{"rank":1,"song_id":1,"song_type":"Original","youtube_views":2000,"nico_views":null},
             {"rank":2,"song_id":2,"song_type":"Cover","youtube_views":5000,"nico_views":10},
             {"rank":3,"song_id":3,"song_type":"Original","youtube_views":null,"nico_views":300}]
            """;
        static int[] Ids(List<string> rows) =>
            rows.Select(row => JsonDocument.Parse(row).RootElement.GetProperty("song_id").GetInt32()).ToArray();
        RankingRequest Request(long? minYoutube, long? minNico, string[]? excluded) =>
            RankingRequest.Create(7, 0, 24, "weekly", null, 0, false, minYoutube, minNico, excluded);

        var (rows, listCount) = DbService.FilterRankedList(list, Request(null, null, ["Cover"]));
        Assert.Equal(3, listCount);
        Assert.Equal(new[] { 1, 3 }, Ids(rows));
        Assert.Equal(new[] { 1, 2 }, Ids(DbService.FilterRankedList(list, Request(2000, null, null)).Rows));
        Assert.Equal(new[] { 3 }, Ids(DbService.FilterRankedList(list, Request(null, 11, null)).Rows));
        Assert.Equal(new[] { 2 }, Ids(DbService.FilterRankedList(list, Request(1, 1, null)).Rows));
        Assert.Empty(DbService.FilterRankedList(list, Request(null, null, ["Original", "Cover"])).Rows);
        Assert.False(Request(null, null, null).HasGlobalFilters);
        Assert.False(Request(null, null, ["Cover"]).WithoutGlobalFilters().HasGlobalFilters);
    }

    [Fact]
    public void SliceJsonArray_KeepsTheRowsAndReturnsNullPastTheEnd()
    {
        const string list = "[{\"rank\":1},{\"rank\":2},{\"rank\":3}]";
        Assert.Equal("[{\"rank\":2},{\"rank\":3}]", DbService.SliceJsonArray(list, 1, 5));
        Assert.Null(DbService.SliceJsonArray(list, 3, 2));
        Assert.Null(DbService.SliceJsonArray("[]", 0, 24));
    }

    private static void AssertWeekly(
        RankedRow row,
        double averageDailyGrowth,
        double viewGrowth,
        double windowDays)
    {
        Assert.Equal(averageDailyGrowth, row.Number("averageDailyGrowth"), 6);
        Assert.Equal(viewGrowth, row.Number("viewGrowth"), 6);
        Assert.Equal(windowDays, row.Number("trendWindowDays"), 6);
    }

    private static List<RankedRow> FixtureRows(string json)
    {
        using var document = JsonDocument.Parse(json);
        var rows = new List<RankedRow>();
        foreach (var element in document.RootElement.EnumerateArray())
        {
            var id = element.GetProperty("id").GetInt32();
            if (id is < 900700000 or > 900700999)
                continue;
            var numbers = new Dictionary<string, double>(StringComparer.Ordinal);
            foreach (var property in element.EnumerateObject())
            {
                if (property.Value.ValueKind == JsonValueKind.Number)
                    numbers[property.Name] = property.Value.GetDouble();
            }
            rows.Add(new RankedRow(id, numbers));
        }
        return rows;
    }

    private sealed record RankedRow(int Id, IReadOnlyDictionary<string, double> Numbers)
    {
        public double Number(string name) =>
            Numbers.TryGetValue(name, out var value)
                ? value
                : throw new InvalidOperationException($"Song {Id} has no number {name}.");
    }

    private async Task ExecuteAsync(string connectionString, string sql)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(_timeout.Token);
        await using var command = new NpgsqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync(_timeout.Token);
    }

    private static DbService CreateService(string connectionString)
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:Postgres"] = connectionString,
            })
            .Build();
        var options = Options.Create(new RecommenderOptions());
        return new DbService(
            configuration,
            new ApiDatabaseConnectionBudget(ApiBulkheadOptions.FromConfiguration(configuration)),
            new RecommendationObjectCache(options, NullLogger<RecommendationObjectCache>.Instance),
            new SearchResponseCache(options, NullLogger<SearchResponseCache>.Instance),
            options);
    }

    // Every song has a Vocaloid vocalist, an enabled PV and an eligible quality
    // row. View history rows are (song, age before the newest sample, YouTube
    // views, observed); all of them come from one now(), so ages are exact.
    private const string FixtureSql = @"
        DELETE FROM songs WHERE id BETWEEN 900700000 AND 900700999;
        DELETE FROM artists WHERE id BETWEEN 910700000 AND 910700999;

        INSERT INTO songs (id, name, song_type, publish_date, youtube_views, nico_views)
        VALUES
            (900700001, 'ranking-unobserved-sample', 'Original', CURRENT_DATE - 60, 1400, 0),
            (900700002, 'ranking-regression', 'Original', CURRENT_DATE - 60, 1600, 0),
            (900700003, 'ranking-baseline-window', 'Original', CURRENT_DATE - 60, 1900, 0),
            (900700004, 'ranking-new-release', 'Original', CURRENT_DATE - 2, 3000, 0),
            (900700005, 'ranking-tied', 'Original', CURRENT_DATE - 60, 1400, 0),
            (900700006, 'ranking-surge-bootstrap', 'Original', CURRENT_DATE - 30, 5000, 0);

        INSERT INTO artists (id, name, artist_type)
        VALUES (910700001, 'ranking-vocaloid', 'Vocaloid');
        INSERT INTO song_artists (song_id, artist_id, is_vocalist, is_producer)
        SELECT id, 910700001, TRUE, FALSE
        FROM generate_series(900700001, 900700006) AS id;

        INSERT INTO pvs (song_id, service, pv_id, pv_type, disabled)
        SELECT id, 'Youtube', 'ranking-' || id, 'Original', FALSE
        FROM generate_series(900700001, 900700006) AS id;

        INSERT INTO song_discovery_quality (song_id, quality_score, discovery_eligible)
        SELECT id, 0.8, TRUE
        FROM generate_series(900700001, 900700006) AS id;

        INSERT INTO view_history (
            song_id, recorded_at, youtube_views, youtube_observed, nico_views, nico_observed)
        SELECT sample.song_id, now() - sample.age, sample.youtube_views, sample.observed, 0, TRUE
        FROM (VALUES
            (900700001, interval '8 days', 1000, TRUE),
            (900700001, interval '1 day', 1400, TRUE),
            (900700001, interval '0 days', 9000, FALSE),
            (900700002, interval '8 days', 1000, TRUE),
            (900700002, interval '1 day', 1600, TRUE),
            (900700002, interval '0 days', 1200, TRUE),
            (900700003, interval '12 days', 100, TRUE),
            (900700003, interval '9 days', 1000, TRUE),
            (900700003, interval '5 days', 1500, TRUE),
            (900700003, interval '0 days', 1900, TRUE),
            (900700005, interval '8 days', 1000, TRUE),
            (900700005, interval '1 day', 1400, TRUE),
            (900700005, interval '0 days', 9000, FALSE),
            (900700006, interval '5 days', 1000, TRUE),
            (900700006, interval '0 days', 5000, TRUE)
        ) AS sample(song_id, age, youtube_views, observed);";

    // Songs whose services are sampled on different days, added to FixtureSql.
    // Weekly samples come 6.99 days apart, as on the server. The daily songs
    // have a sample at every full day back to day 20, given as the views gained
    // on each of the days before the newest sample.
    private const string ServiceFixtureSql = @"
        INSERT INTO songs (id, name, song_type, publish_date, youtube_views, nico_views)
        SELECT id, 'ranking-service-' || id, 'Original',
               CURRENT_DATE - CASE WHEN id = 900700017 THEN 10 ELSE 60 END, 100000, 0
        FROM generate_series(900700011, 900700017) AS id;
        INSERT INTO song_artists (song_id, artist_id, is_vocalist, is_producer)
        SELECT id, 910700001, TRUE, FALSE
        FROM generate_series(900700011, 900700017) AS id;
        INSERT INTO pvs (song_id, service, pv_id, pv_type, disabled)
        SELECT id, 'Youtube', 'ranking-' || id, 'Original', FALSE
        FROM generate_series(900700011, 900700017) AS id;
        INSERT INTO song_discovery_quality (song_id, quality_score, discovery_eligible)
        SELECT id, 0.8, TRUE
        FROM generate_series(900700011, 900700017) AS id;

        -- YouTube daily at 100 views/day, Niconico weekly at 3000 views/week.
        INSERT INTO view_history (song_id, recorded_at, youtube_views, youtube_observed, nico_views, nico_observed)
        SELECT 900700011, now() - day * interval '1 day', 100000 - 100 * day, TRUE, 50000, day = 0
        FROM generate_series(0, 20) AS day;
        INSERT INTO view_history (song_id, recorded_at, youtube_views, youtube_observed, nico_views, nico_observed)
        SELECT 900700011, now() - week * interval '6.99 days', 0, FALSE, 50000 - 3000 * week, TRUE
        FROM generate_series(1, 3) AS week;

        -- YouTube weekly at 7000 views/week, Niconico daily at one view/day.
        INSERT INTO view_history (song_id, recorded_at, youtube_views, youtube_observed, nico_views, nico_observed)
        SELECT 900700012, now() - week * interval '6.99 days', 100000 - 7000 * week, TRUE, 200, week = 0
        FROM generate_series(0, 3) AS week;
        INSERT INTO view_history (song_id, recorded_at, youtube_views, youtube_observed, nico_views, nico_observed)
        SELECT 900700012, now() - day * interval '1 day', 0, FALSE, 200 - day, TRUE
        FROM generate_series(1, 20) AS day;

        INSERT INTO view_history (song_id, recorded_at, youtube_views, youtube_observed, nico_views, nico_observed)
        SELECT song.id, now() - day * interval '1 day',
               1000000 - COALESCE((
                   SELECT SUM(CASE song.id
                       WHEN 900700013 THEN CASE WHEN gained < 7 THEN 1000 ELSE 500 END
                       WHEN 900700014 THEN CASE WHEN gained = 3 THEN 300100 ELSE 100 END
                       WHEN 900700015 THEN CASE WHEN gained = 0 THEN 300000 ELSE 100 END
                       WHEN 900700016 THEN CASE WHEN gained < 4 THEN 60000 ELSE 100 END
                       ELSE CASE WHEN gained = 3 THEN 100000 ELSE 100 END
                   END)
                   FROM generate_series(0, day - 1) AS gained), 0),
               TRUE, 0, FALSE
        FROM generate_series(900700013, 900700017) AS song(id)
        CROSS JOIN generate_series(0, 20) AS day
        WHERE song.id <> 900700017 OR day <= 9;";
}
