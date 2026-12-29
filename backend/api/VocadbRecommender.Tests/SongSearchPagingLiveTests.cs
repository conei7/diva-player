using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// Search pages over songs that share every sort value. Fixture songs use IDs
/// 9003000xx, which no other test inserts.
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class SongSearchPagingLiveTests : IDisposable
{
    private const int FirstId = 900300001;
    private const int SongCount = 60;
    private const int PageSize = 7;

    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(60));

    public void Dispose() => _timeout.Dispose();

    [LivePostgresFact]
    public async Task Pages_ShowEveryTiedSongOnce_InAFixedOrder()
    {
        var db = CreateService(await InsertTiedSongsAsync());
        var expected = Enumerable.Range(FirstId, SongCount).Reverse().ToArray();

        foreach (var sort in new[] { "PublishDate", "FavoritedTimes", "RatingScore", "TotalViews", "Name" })
        foreach (var compact in new[] { true, false })
        {
            var shown = new List<int>();
            for (var start = 0; start < SongCount; start += PageSize)
            {
                var page = await db.SearchSongsAsync(
                    SongSearchRequest.Create(
                        "tied-paging-song", null, null, null, null, null,
                        sort, "desc", start, PageSize,
                        compactCards: compact),
                    forceRefresh: false,
                    _timeout.Token);
                using var items = JsonDocument.Parse(page.ItemsJson);
                shown.AddRange(items.RootElement.EnumerateArray()
                    .Select(item => item.GetProperty("id").GetInt32()));
            }
            Assert.Equal(expected, shown);
        }
    }

    private async Task<string> InsertTiedSongsAsync()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(_timeout.Token);
        await using var command = new NpgsqlCommand($$"""
            DELETE FROM songs WHERE id BETWEEN 900300000 AND 900300999;
            INSERT INTO songs (id, name, song_type, publish_date, raw_json)
            SELECT id, 'tied-paging-song', 'Original', DATE '2020-01-01',
                   jsonb_build_object('id', id, 'albums', '[]'::jsonb)
            FROM generate_series({{FirstId}}, {{FirstId + SongCount - 1}}) AS id;
            """, connection);
        await command.ExecuteNonQueryAsync(_timeout.Token);
        return connectionString;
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
}
