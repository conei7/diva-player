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
/// platform weight never changes a number.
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
}
