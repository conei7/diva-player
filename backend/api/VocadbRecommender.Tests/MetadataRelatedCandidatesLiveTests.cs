using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;
using Qdrant.Client;
using Qdrant.Client.Grpc;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// Gathers the 関連曲 candidates from the CI PostgreSQL and Qdrant. Fixture songs use
/// IDs 9005000xx and a Qdrant collection made for each test.
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class MetadataRelatedCandidatesLiveTests : IDisposable
{
    private const int Seed = 900500001;
    private const int VectorAndTag = 900500002;
    private const int VectorOnly = 900500003;
    private const int SameProducer = 900500004;
    private const int CoverOfSeed = 900500005;
    private const int TagButNoPv = 900500006;
    private const int OtherSeed = 900500007;

    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(60));

    public void Dispose() => _timeout.Dispose();

    [LivePostgresFact]
    public async Task Candidates_KeepOnlyEligibleSongsWithRelatedEvidence_AndLaterPagesReuseThem()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, FixtureSql);
        var collection = $"diva_api_related_{Guid.NewGuid():N}";
        using var client = new QdrantClient(new Uri(LiveQdrantFactAttribute.RequiredEndpoint()));
        await client.CreateCollectionAsync(
            collection,
            new VectorParams { Size = 2, Distance = Distance.Cosine },
            cancellationToken: _timeout.Token);
        var collectionExists = true;
        try
        {
            await client.UpsertAsync(
                collection,
                [
                    Point(Seed, 1f, 0f),
                    Point(VectorAndTag, 0.95f, 0.05f),
                    Point(VectorOnly, 0.9f, 0.1f),
                    Point(TagButNoPv, 0.85f, 0.15f),
                    Point(OtherSeed, 0f, 1f),
                ],
                cancellationToken: _timeout.Token);
            var (db, options) = CreateDb(connectionString);
            var qdrant = new QdrantService(
                Options.Create(new RecommenderOptions
                {
                    QdrantEndpoint = LiveQdrantFactAttribute.RequiredEndpoint(),
                    CollectionMetadata = collection,
                }),
                _ => Task.FromResult("related-test"));
            var results = new RecommendationResultCache(
                new RecommendationObjectCache(options, NullLogger<RecommendationObjectCache>.Instance));

            var (first, firstHit) = await MetadataRelatedCandidates.GetAsync(qdrant, db, results, Seed, _timeout.Token);

            Assert.False(firstHit);
            var scores = first.Candidates.ToDictionary(candidate => candidate.SongId, candidate => candidate.Score);
            // A vector neighbour that shares a tag keeps its vector score. The same-producer
            // song comes from the database without one, and the cover is pinned to 1.
            // Left out: the vector neighbour without shared evidence and the song with no
            // playable PV.
            Assert.Equal([VectorAndTag, SameProducer, CoverOfSeed], scores.Keys.Order().ToArray());
            Assert.InRange(scores[VectorAndTag], 0.9, 1.0);
            Assert.Equal(-1.0, scores[SameProducer]);
            Assert.Equal(1.0, scores[CoverOfSeed]);
            Assert.Equal([CoverOfSeed], first.VersionRelatedIds);

            // Another seed is gathered on its own, and an unknown one has nothing.
            var (_, otherHit) = await MetadataRelatedCandidates.GetAsync(qdrant, db, results, OtherSeed, _timeout.Token);
            Assert.False(otherHit);
            var (unknown, _) = await MetadataRelatedCandidates.GetAsync(qdrant, db, results, 900500999, _timeout.Token);
            Assert.Empty(unknown.Candidates);
            Assert.Empty(unknown.VersionRelatedIds);

            // The next page reuses the gathering, even after the sources are gone.
            await client.DeleteCollectionAsync(collection, cancellationToken: _timeout.Token);
            collectionExists = false;
            var (second, secondHit) = await MetadataRelatedCandidates.GetAsync(qdrant, db, results, Seed, _timeout.Token);
            Assert.True(secondHit);
            Assert.Same(first, second);
        }
        finally
        {
            if (collectionExists)
            {
                using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                await client.DeleteCollectionAsync(collection, cancellationToken: cleanup.Token);
            }
        }
    }

    private static PointStruct Point(int id, float x, float y) =>
        new() { Id = (ulong)id, Vectors = new[] { x, y } };

    private async Task ExecuteAsync(string connectionString, string sql)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(_timeout.Token);
        await using var command = new NpgsqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync(_timeout.Token);
    }

    private static (DbService Db, IOptions<RecommenderOptions> Options) CreateDb(string connectionString)
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:Postgres"] = connectionString,
            })
            .Build();
        var options = Options.Create(new RecommenderOptions());
        var db = new DbService(
            configuration,
            new ApiDatabaseConnectionBudget(ApiBulkheadOptions.FromConfiguration(configuration)),
            new RecommendationObjectCache(options, NullLogger<RecommendationObjectCache>.Instance),
            new SearchResponseCache(options, NullLogger<SearchResponseCache>.Instance),
            options);
        return (db, options);
    }

    // The seed (001) is by producer 910500001 and has the genre tag 920500001.
    // 002 shares the tag, 003 shares nothing, 004 shares the producer, 005 covers
    // the seed, 006 shares the tag but has only a disabled PV, 007 is unrelated.
    private const string FixtureSql = @"
        DELETE FROM songs WHERE id BETWEEN 900500000 AND 900500999;
        DELETE FROM artists WHERE id BETWEEN 910500000 AND 910500999;
        DELETE FROM tags WHERE id BETWEEN 920500000 AND 920500999;

        INSERT INTO songs (id, name, song_type, original_version_id)
        VALUES
            (900500001, 'related-seed', 'Original', NULL),
            (900500002, 'related-vector-and-tag', 'Original', NULL),
            (900500003, 'related-vector-only', 'Original', NULL),
            (900500004, 'related-same-producer', 'Original', NULL),
            (900500005, 'related-cover', 'Cover', 900500001),
            (900500006, 'related-no-pv', 'Original', NULL),
            (900500007, 'related-other-seed', 'Original', NULL);

        INSERT INTO artists (id, name, artist_type)
        VALUES
            (910500001, 'related-producer', 'Producer'),
            (910500002, 'related-other-producer', 'Producer'),
            (910500003, 'related-vocaloid', 'Vocaloid');

        INSERT INTO song_artists (song_id, artist_id, is_vocalist, is_producer)
        SELECT id, 910500003, TRUE, FALSE
        FROM generate_series(900500001, 900500007) AS id;
        INSERT INTO song_artists (song_id, artist_id, is_vocalist, is_producer)
        VALUES
            (900500001, 910500001, FALSE, TRUE),
            (900500004, 910500001, FALSE, TRUE),
            (900500002, 910500002, FALSE, TRUE),
            (900500003, 910500002, FALSE, TRUE),
            (900500005, 910500002, FALSE, TRUE),
            (900500006, 910500002, FALSE, TRUE),
            (900500007, 910500002, FALSE, TRUE);

        INSERT INTO tags (id, name, category)
        VALUES (920500001, 'related-genre', 'Genre');
        INSERT INTO song_tags (song_id, tag_id, tag_count)
        VALUES
            (900500001, 920500001, 3),
            (900500002, 920500001, 3),
            (900500006, 920500001, 3);

        INSERT INTO pvs (song_id, service, pv_id, pv_type, disabled)
        SELECT id, 'Youtube', 'related-' || id, 'Original', id = 900500006
        FROM generate_series(900500001, 900500007) AS id;

        INSERT INTO song_discovery_quality (song_id, quality_score, discovery_eligible)
        SELECT id, 0.8, TRUE
        FROM generate_series(900500001, 900500007) AS id;";
}
