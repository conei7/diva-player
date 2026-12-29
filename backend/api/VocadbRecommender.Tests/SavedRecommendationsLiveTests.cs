using System.Globalization;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>Serves lists saved before a song was excluded. Fixture songs use IDs 9006000xx.</summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class SavedRecommendationsLiveTests : IDisposable
{
    private const int Seed = 900600001;
    private const int Kept = 900600002;
    private const int Excluded = 900600003;
    private const int LastKept = 900600004;

    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(60));

    public void Dispose() => _timeout.Dispose();

    [LivePostgresFact]
    public async Task SavedLists_LeaveOutASongExcludedAfterTheyWereMade()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, @"
            DELETE FROM songs WHERE id BETWEEN 900600000 AND 900600999;
            INSERT INTO songs (id, name, song_type)
            SELECT id, 'saved-' || id, 'Original' FROM generate_series(900600001, 900600004) AS id;
            INSERT INTO song_discovery_quality (song_id, discovery_eligible)
            SELECT id, TRUE FROM generate_series(900600001, 900600004) AS id;");
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:Postgres"] = connectionString,
            })
            .Build();
        var options = Options.Create(new RecommenderOptions());
        using var objectCache = new RecommendationObjectCache(options, NullLogger<RecommendationObjectCache>.Instance);
        using var searchCache = new SearchResponseCache(options, NullLogger<SearchResponseCache>.Instance);
        var db = new DbService(
            configuration,
            new ApiDatabaseConnectionBudget(ApiBulkheadOptions.FromConfiguration(configuration)),
            objectCache,
            searchCache,
            options);
        var results = new RecommendationResultCache(objectCache);
        var generation = await db.GetRecommendationPublicationGenerationAsync(_timeout.Token);
        int[] songs = [LastKept, Excluded, Kept];
        await SaveAsync(results, $"recommend:v1:{generation}:{Seed}:0", new RecommendResponse(
            songs.Select(id => new RecommendItem(id, "", "", 1, "similar", [], [], 0, 0)).ToList(), null));
        var similar = songs.Select(id => new AudioSimilarItem(id, "", "", 1, [], [], 0, 0)).ToArray();
        await SaveAsync(results, $"recommend-audio:v1:{generation}:{Seed}", similar);
        await SaveAsync(results, $"recommend-similar:v1:{generation}:{Seed}", similar);

        // Every list is in memory, so the recommender and Qdrant are never asked.
        async Task<int[][]> ServeAsync()
        {
            var (window, windowHit) = await RecommendationWindow.GetAsync(null!, db, results, Seed, 0, _timeout.Token);
            var (audio, audioHit) = await AudioSimilarity.GetAsync(null!, db, results, Seed, _timeout.Token);
            var (hybrid, hybridHit) = await HybridSimilarity.GetAsync(null!, db, results, Seed, _timeout.Token);
            Assert.True(windowHit && audioHit && hybridHit);
            return
            [
                window.Items.Select(item => item.SongId).ToArray(),
                audio.Select(item => item.songId).ToArray(),
                hybrid.Select(item => item.songId).ToArray(),
            ];
        }

        Assert.All(await ServeAsync(), ids => Assert.Equal(songs, ids));
        await ExecuteAsync(connectionString, string.Create(
            CultureInfo.InvariantCulture,
            $"UPDATE song_discovery_quality SET discovery_eligible = FALSE WHERE song_id = {Excluded}"));
        Assert.All(await ServeAsync(), ids => Assert.Equal([LastKept, Kept], ids));
    }

    private async Task SaveAsync<T>(RecommendationResultCache results, string key, T value) where T : class =>
        await results.GetOrCreateAsync(
            key, _ => Task.FromResult(value), _ => TimeSpan.FromHours(1), _ => 1024, _timeout.Token);

    private async Task ExecuteAsync(string connectionString, string sql)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(_timeout.Token);
        await using var command = new NpgsqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync(_timeout.Token);
    }
}
