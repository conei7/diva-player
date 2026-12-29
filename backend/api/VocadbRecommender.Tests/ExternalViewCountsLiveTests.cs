using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// Reads the YouTube and Niconico view counts that the pipeline writes onto
/// songs. Fixture songs use IDs 9004000xx, which no other test inserts.
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class ExternalViewCountsLiveTests : IDisposable
{
    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(30));

    public void Dispose() => _timeout.Dispose();

    [LivePostgresFact]
    public async Task ViewCounts_AreReadPerSongAndMissingSongsAreLeftOut()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, """
            DELETE FROM songs WHERE id BETWEEN 900400000 AND 900400999;
            INSERT INTO songs (id, name, song_type, youtube_views, nico_views)
            VALUES (900400001, 'views-both', 'Original', 5000000000, 340);
            INSERT INTO songs (id, name, song_type)
            VALUES (900400002, 'views-default', 'Original');
            """);
        var db = CreateService(connectionString);

        var counts = await db.GetExternalViewCountsAsync(
            [900400001, 900400002, 900400003, 900400001],
            _timeout.Token);

        Assert.Equal(
            new Dictionary<int, ExternalViewCounts>
            {
                // Larger than an int: the columns are BIGINT.
                [900400001] = new(5_000_000_000, 340),
                [900400002] = new(0, 0),
            },
            counts);
    }

    [LivePostgresFact]
    public async Task NoSongIds_ReturnsAnEmptyResult()
    {
        var db = CreateService(LivePostgresFactAttribute.RequiredConnectionString());

        var counts = await db.GetExternalViewCountsAsync([], _timeout.Token);

        Assert.Empty(counts);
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
}
