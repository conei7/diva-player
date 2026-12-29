using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// Which songs, lyrics and tags a typed text finds. Fixture songs use IDs
/// 9001000xx, which no other test inserts.
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class SongSearchTextLiveTests : IDisposable
{
    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(60));

    public void Dispose() => _timeout.Dispose();

    [LivePostgresFact]
    public async Task CaselessWords_FindTheSameSongsAndCountAsIlike()
    {
        var connectionString = await InsertSongsAsync();
        var db = CreateService(connectionString);

        foreach (var (word, fixtureIds) in new (string, int[])[]
        {
            ("ロキ", [900100002, 900100001]),
            ("ﾛｷ", [900100003]),
            ("桜", [900100005, 900100004]),
            ("39", [900100006, 900100005]),
            ("々", [900100007]),
            ("가", [900100008]),
            ("桜 39", [900100005]),
            // Letters with upper and lower case still match both.
            ("loki", [900100002, 900100001]),
            ("ｌｏｋｉ", [900100003]),
        })
        {
            var found = await db.SearchSongsAsync(
                SongSearchRequest.Create(
                    word, null, null, null, null, null,
                    "AdditionDate", "desc", 0, 100, compactCards: true),
                forceRefresh: false,
                _timeout.Token);
            var ids = Ids(found.ItemsJson);

            Assert.Equal(fixtureIds, ids.Where(id => id is >= 900100000 and <= 900100999));
            var ilikeIds = await IlikeIdsAsync(connectionString, word);
            Assert.Equal(ilikeIds.Count, found.TotalCount);
            Assert.Equal(ilikeIds.Take(100), ids);
        }
    }

    [LivePostgresFact]
    public async Task PercentUnderscoreAndBackslash_AreSearchedAsTyped()
    {
        var db = CreateService(await InsertSongsAsync());

        foreach (var (word, expected) in new (string, int[])[]
        {
            ("signtest100%", [900100011]),
            ("signtest_a", [900100013]),
            (@"signtest\", [900100015]),
            (@"signtest\b", [900100015]),
        })
        {
            var songs = await db.SearchSongsAsync(
                SongSearchRequest.Create(
                    word, null, null, null, null, null,
                    "AdditionDate", "desc", 0, 100, compactCards: true),
                forceRefresh: false,
                _timeout.Token);
            Assert.Equal(expected, Ids(songs.ItemsJson));
            Assert.Equal(expected.Length, songs.TotalCount);

            var tags = await db.SearchTagsAsync(word, 100, _timeout.Token);
            Assert.Equal(expected, tags.Select(tag => tag.Id));
        }

        // The lyrics search also accepts similar text. Nothing is similar to a lone "%".
        var lyrics = await db.SearchSongsAsync(
            SongSearchRequest.Create(
                null, null, null, null, null, null,
                "AdditionDate", "desc", 0, 100, lyricsQuery: "%", compactCards: true),
            forceRefresh: false,
            _timeout.Token);
        Assert.Equal([900100011], Ids(lyrics.ItemsJson).Where(id => id is >= 900100000 and <= 900100999));
    }

    private static List<int> Ids(string itemsJson)
    {
        using var items = JsonDocument.Parse(itemsJson);
        return items.RootElement.EnumerateArray().Select(item => item.GetProperty("id").GetInt32()).ToList();
    }

    private async Task<List<int>> IlikeIdsAsync(string connectionString, string word)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(_timeout.Token);
        await using var command = new NpgsqlCommand("""
            SELECT id FROM songs
            WHERE name ILIKE $1 OR name_en ILIKE $1 OR artist_string ILIKE $1
            ORDER BY id DESC
            """, connection);
        command.Parameters.AddWithValue($"%{word}%");
        var ids = new List<int>();
        await using var reader = await command.ExecuteReaderAsync(_timeout.Token);
        while (await reader.ReadAsync(_timeout.Token)) ids.Add(reader.GetInt32(0));
        return ids;
    }

    private async Task<string> InsertSongsAsync()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(_timeout.Token);
        await using var command = new NpgsqlCommand("""
            DELETE FROM songs WHERE id BETWEEN 900100000 AND 900100999;
            DELETE FROM tags WHERE id BETWEEN 900100000 AND 900100999;
            INSERT INTO songs (id, name, name_en, artist_string, song_type, raw_json)
            SELECT id, name, name_en, artist_string, 'Original',
                   jsonb_build_object('id', id, 'albums', '[]'::jsonb)
            FROM (VALUES
                (900100001, 'ロキ', 'LOKI', NULL),
                (900100002, 'Loki', NULL, 'ロキP'),
                (900100003, 'ﾛｷ ＬＯＫＩ', NULL, NULL),
                (900100004, '夜桜', NULL, NULL),
                (900100005, '桜 39', NULL, NULL),
                (900100006, 'みく', '39 Thanks', NULL),
                (900100007, '佐々木', NULL, NULL),
                (900100008, '노래 가', NULL, NULL),
                (900100011, 'SignTest100%', NULL, NULL),
                (900100012, 'SignTest1000', NULL, NULL),
                (900100013, 'SignTest_a', NULL, NULL),
                (900100014, 'SignTestxa', NULL, NULL),
                (900100015, 'SignTest\b', NULL, NULL),
                (900100016, 'SignTestb', NULL, NULL)
            ) AS fixture(id, name, name_en, artist_string);
            INSERT INTO tags (id, name)
            SELECT id, name FROM songs WHERE id BETWEEN 900100011 AND 900100016;
            INSERT INTO song_tags (song_id, tag_id)
            SELECT id, id FROM songs WHERE id BETWEEN 900100011 AND 900100016;
            INSERT INTO song_lyrics (lyric_id, song_id, value, search_text) VALUES
                (900100011, 900100011, '100%', '100%'),
                (900100012, 900100012, '1000', '1000');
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
