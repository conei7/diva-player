using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// The closest spelling read from real tables. Fixture songs use IDs 9004000xx,
/// which no other test inserts.
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class CloseSpellingLiveTests : IDisposable
{
    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(60));

    public void Dispose() => _timeout.Dispose();

    [LivePostgresFact]
    public async Task FindsTitlesNamesAndBothTogether()
    {
        var db = CreateService(await InsertSongsAsync());

        Assert.Equal(["ツヅリテストガール"], await db.FindCloseSpellingAsync("ツヅリテストガル", _timeout.Token));
        Assert.Equal(["tsuzuritestp"], await db.FindCloseSpellingAsync("tsuzuritesttp", _timeout.Token));
        Assert.Equal(
            ["ツヅリロシカ", "ツヅリハチ"],
            await db.FindCloseSpellingAsync("ツヅリハチ ツヅリローシカ", _timeout.Token));
        Assert.Empty(await db.FindCloseSpellingAsync("どこにもない言葉の並び", _timeout.Token));
        Assert.Empty(await db.FindCloseSpellingAsync("%", _timeout.Token));
    }

    private async Task<string> InsertSongsAsync()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(_timeout.Token);
        await using var command = new NpgsqlCommand("""
            DELETE FROM songs WHERE id BETWEEN 900400000 AND 900400999;
            DELETE FROM artists WHERE id BETWEEN 900400000 AND 900400999;
            INSERT INTO artists (id, name, artist_type) VALUES
                (900400001, 'tsuzuritestp', 'Producer'), (900400002, 'tsuzuritesttp', 'Illustrator');
            INSERT INTO songs (id, name, artist_string, song_type, youtube_views, raw_json) VALUES
                (900400001, 'ツヅリテストガール', 'tsuzuritestp feat. 初音ミク', 'Original', 1000, '{}'),
                (900400002, 'ツヅリテストカル', 'someone', 'Original', 10, '{}'),
                (900400003, 'ツヅリロシカ', 'ツヅリハチ feat. 初音ミク', 'Original', 1000, '{}'),
                (900400004, 'ツヅリノツヅリローシカ', 'someone', 'Original', 9000000, '{}');
            INSERT INTO song_artists (song_id, artist_id, is_producer) VALUES (900400001, 900400001, TRUE);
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
