using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// The closest spelling read from real tables. Fixture songs use IDs 9002000xx,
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
        var db = LivePostgres.CreateService(await InsertSongsAsync());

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
        await LivePostgres.ExecuteAsync(connectionString, """
            DELETE FROM songs WHERE id BETWEEN 900200000 AND 900200999;
            DELETE FROM artists WHERE id BETWEEN 900200000 AND 900200999;
            INSERT INTO artists (id, name, artist_type) VALUES
                (900200001, 'tsuzuritestp', 'Producer'), (900200002, 'tsuzuritesttp', 'Illustrator');
            INSERT INTO songs (id, name, artist_string, song_type, youtube_views, raw_json) VALUES
                (900200001, 'ツヅリテストガール', 'tsuzuritestp feat. 初音ミク', 'Original', 1000, '{}'),
                (900200002, 'ツヅリテストカル', 'someone', 'Original', 10, '{}'),
                (900200003, 'ツヅリロシカ', 'ツヅリハチ feat. 初音ミク', 'Original', 1000, '{}'),
                (900200004, 'ツヅリノツヅリローシカ', 'someone', 'Original', 9000000, '{}');
            INSERT INTO song_artists (song_id, artist_id, is_producer) VALUES (900200001, 900200001, TRUE);
            """, _timeout.Token);
        return connectionString;
    }
}
