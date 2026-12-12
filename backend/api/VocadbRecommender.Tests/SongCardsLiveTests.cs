using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// Song cards for more songs than one card query reads. Home's feed asks for
/// up to three recommendation windows of cards at once. Fixture songs use IDs
/// 9006000xx, which no other test inserts.
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class SongCardsLiveTests : IDisposable
{
    private const int FirstId = 900600001;
    private const int SongCount = 250;
    private const int UnknownId = 900600999;

    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(30));

    public void Dispose() => _timeout.Dispose();

    [LivePostgresFact]
    public async Task Cards_AreReadForEveryRequestedSong()
    {
        Assert.True(SongCount > DbService.MaxCardIdsPerQuery * 2);
        var db = CreateService(await InsertSongsAsync());
        int[] ids = [.. Enumerable.Range(FirstId, SongCount).Reverse(), UnknownId, FirstId];

        var cards = await db.GetSongsCardJsonByIdsAsync(ids, _timeout.Token);

        Assert.Equal(Enumerable.Range(FirstId, SongCount), cards.Keys.Order());
        Assert.All(cards, pair => Assert.Equal(pair.Key, IdOf(pair.Value)));
        using var last = JsonDocument.Parse(cards[FirstId + SongCount - 1]);
        Assert.Equal($"card-{FirstId + SongCount - 1}", last.RootElement.GetProperty("name").GetString());
    }

    [LivePostgresFact]
    public async Task CachedCards_KeepTheRequestedOrder_AndTheSecondCallIsServedFromMemory()
    {
        var db = CreateService(await InsertSongsAsync());
        var options = Options.Create(new RecommenderOptions());
        var results = new RecommendationResultCache(
            new RecommendationObjectCache(options, NullLogger<RecommendationObjectCache>.Instance));
        int[] ordered = [.. Enumerable.Range(FirstId, SongCount).Reverse()];

        var (first, firstHits) = await results.GetSongCardJsonAsync(db, ordered, _timeout.Token);
        var (second, secondHits) = await results.GetSongCardJsonAsync(db, ordered, _timeout.Token);

        Assert.Equal(0, firstHits);
        Assert.Equal(ordered, first.Select(IdOf));
        Assert.Equal(SongCount, secondHits);
        Assert.Equal(first, second);
    }

    private static int IdOf(string cardJson)
    {
        using var card = JsonDocument.Parse(cardJson);
        return card.RootElement.GetProperty("id").GetInt32();
    }

    private async Task<string> InsertSongsAsync()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(_timeout.Token);
        await using var command = new NpgsqlCommand($"""
            DELETE FROM songs WHERE id BETWEEN 900600000 AND 900600999;
            INSERT INTO songs (id, name, song_type)
            SELECT id, 'card-' || id, 'Original'
            FROM generate_series({FirstId}, {FirstId + SongCount - 1}) AS id;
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
