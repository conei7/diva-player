using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// Reads a song's view history and checks the numbers and dates it reports.
/// Fixture songs use IDs 9009000xx, which no other test inserts. Every sample
/// is from March 2026, long before the samples the ranking tests write with
/// now(), so the ranking watermark never moves. Each test deletes its rows.
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class ViewHistoryLiveTests : IDisposable
{
    private const int HistorySong = 900900001;
    private const int WindowSong = 900900002;

    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(60));

    public void Dispose() => _timeout.Dispose();

    [LivePostgresFact]
    public async Task History_LeavesUnobservedSamplesOutAndNeverLowersACounter()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, FixtureSql);
        try
        {
            var history = await CreateService(connectionString).GetViewHistoryAsync(
                HistorySong,
                _timeout.Token);

            Assert.Equal(
                [
                    // 14:00 UTC is 23:00 in Japan. YouTube has no sample yet, so
                    // its stored 0 is missing, not zero. Niconico observed a 0.
                    new Sample("2026-03-01", null, 0),
                    // 15:30 UTC is already the next day in Japan.
                    new Sample("2026-03-02", 500, 40),
                    // YouTube fell to 300 and Niconico has no sample: both keep
                    // their highest value so far.
                    new Sample("2026-03-03", 500, 40),
                    // The unobserved 9000 on YouTube does not count.
                    new Sample("2026-03-04", 500, 60),
                ],
                Samples(JsonSerializer.Serialize(history)));
        }
        finally
        {
            await ExecuteAsync(connectionString, CleanupSql);
        }
    }

    [LivePostgresFact]
    public async Task Window_GroupsByJapanDayAndReportsTheValueBeforeTheRange()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, FixtureSql);
        try
        {
            var window = await CreateService(connectionString).GetViewHistoryWindowAsync(
                WindowSong,
                "7d",
                "day",
                _timeout.Token);

            Assert.Equal("day", window.Bucket);
            Assert.Equal(
                [
                    // 02-28 16:00 UTC and 03-01 03:00 UTC are both March 1 in
                    // Japan. YouTube fell from 200 to 150 and stays at 200.
                    new ViewHistoryPoint("2026-03-01", 200, 30),
                    // The YouTube sample of 400 was not observed.
                    new ViewHistoryPoint("2026-03-02", 200, 35),
                    new ViewHistoryPoint("2026-03-03", 450, 50),
                ],
                window.Points);
            // The range starts seven days before the newest sample (02-24
            // 03:00 UTC). The last sample before it is from 02-20.
            Assert.Equal(new ViewHistoryPoint("2026-02-24", 100, 10, Baseline: true), window.Baseline);
        }
        finally
        {
            await ExecuteAsync(connectionString, CleanupSql);
        }
    }

    [LivePostgresFact]
    public async Task Window_WeeksAndMonthsAlsoUseJapanDates()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, FixtureSql);
        try
        {
            var service = CreateService(connectionString);

            var weeks = await service.GetViewHistoryWindowAsync(WindowSong, "all", "week", _timeout.Token);
            var months = await service.GetViewHistoryWindowAsync(WindowSong, "all", "month", _timeout.Token);

            // The whole history has no sample before the range.
            Assert.Null(weeks.Baseline);
            Assert.Null(months.Baseline);
            // Weeks start on Monday.
            Assert.Equal(
                [
                    new ViewHistoryPoint("2026-02-16", 100, 10),
                    new ViewHistoryPoint("2026-02-23", 200, 30),
                    new ViewHistoryPoint("2026-03-02", 450, 50),
                ],
                weeks.Points);
            // 02-28 16:00 UTC is March 1 in Japan, so February keeps only the
            // 02-20 sample.
            Assert.Equal(
                [
                    new ViewHistoryPoint("2026-02-01", 100, 10),
                    new ViewHistoryPoint("2026-03-01", 450, 50),
                ],
                months.Points);
        }
        finally
        {
            await ExecuteAsync(connectionString, CleanupSql);
        }
    }

    [LivePostgresFact]
    public async Task JapanDate_IsTheSameForBothTimestampColumnTypes()
    {
        // A connection of its own, so the session zone below never reaches
        // a pooled connection that another test reuses.
        var connectionString = new NpgsqlConnectionStringBuilder(
            LivePostgresFactAttribute.RequiredConnectionString())
        {
            Pooling = false,
        }.ConnectionString;
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(_timeout.Token);
        // A session zone other than UTC or Japan shows a conversion that
        // depends on it.
        await using (var zone = new NpgsqlCommand("SET TIME ZONE 'America/Los_Angeles'", connection))
            await zone.ExecuteNonQueryAsync(_timeout.Token);

        // Older installations store UTC in a timestamp without time zone;
        // fresh ones use timestamptz.
        var conversion = DbService.ViewHistoryJapanTimestampSql("sample.recorded_at");
        await using var command = new NpgsqlCommand($"""
            SELECT sample.n, ({conversion})::date::text
            FROM (VALUES (1, '2026-03-01 14:59:59'::timestamp), (2, '2026-03-01 15:00:00'::timestamp))
                AS sample(n, recorded_at)
            UNION ALL
            SELECT sample.n, ({conversion})::date::text
            FROM (VALUES (3, '2026-03-01 14:59:59+00'::timestamptz), (4, '2026-03-01 15:00:00+00'::timestamptz))
                AS sample(n, recorded_at)
            ORDER BY 1
            """, connection);
        var dates = new List<string>();
        await using (var reader = await command.ExecuteReaderAsync(_timeout.Token))
        {
            while (await reader.ReadAsync(_timeout.Token))
                dates.Add(reader.GetString(1));
        }

        Assert.Equal(["2026-03-01", "2026-03-02", "2026-03-01", "2026-03-02"], dates);
    }

    private sealed record Sample(string Date, long? Youtube, long? Nico);

    private static List<Sample> Samples(string json)
    {
        using var document = JsonDocument.Parse(json);
        return document.RootElement.EnumerateArray()
            .Select(element => new Sample(
                element.GetProperty("date").GetString()!,
                Number(element.GetProperty("youtube")),
                Number(element.GetProperty("nico"))))
            .ToList();
    }

    private static long? Number(JsonElement element) =>
        element.ValueKind == JsonValueKind.Null ? null : element.GetInt64();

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

    // Deleting the songs also deletes their view history.
    private const string CleanupSql = "DELETE FROM songs WHERE id BETWEEN 900900000 AND 900900999;";

    // Rows are (song, time in UTC, YouTube views, YouTube observed, Niconico
    // views, Niconico observed).
    private const string FixtureSql = CleanupSql + @"
        INSERT INTO songs (id, name, song_type)
        VALUES
            (900900001, 'view-history', 'Original'),
            (900900002, 'view-history-window', 'Original');

        INSERT INTO view_history (
            song_id, recorded_at, youtube_views, youtube_observed, nico_views, nico_observed)
        VALUES
            (900900001, '2026-03-01 14:00:00+00', 0, FALSE, 0, TRUE),
            (900900001, '2026-03-01 15:30:00+00', 500, TRUE, 40, TRUE),
            (900900001, '2026-03-03 03:00:00+00', 300, TRUE, 0, FALSE),
            (900900001, '2026-03-04 03:00:00+00', 9000, FALSE, 60, TRUE),
            (900900002, '2026-02-20 03:00:00+00', 100, TRUE, 10, TRUE),
            (900900002, '2026-02-28 16:00:00+00', 200, TRUE, 0, FALSE),
            (900900002, '2026-03-01 03:00:00+00', 150, TRUE, 30, TRUE),
            (900900002, '2026-03-02 14:30:00+00', 400, FALSE, 35, TRUE),
            (900900002, '2026-03-03 03:00:00+00', 450, TRUE, 50, TRUE);";
}
