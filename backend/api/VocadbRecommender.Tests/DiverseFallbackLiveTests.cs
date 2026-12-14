using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// Runs the diverse fallback queries, which fill a recommendation when the
/// vector search finds too little, on the CI PostgreSQL. Fixture songs use IDs
/// 9008000xx, which no other test inserts. The seed was published on
/// 2020-06-01, is in state cluster 5 and has producer 910800001 and vocalist
/// 910800011.
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class DiverseFallbackLiveTests : IDisposable
{
    private const int Seed = 900800001;
    private const int Nearest = 900800011;
    private const int ThirtyDaysAway = 900800012;
    private const int OtherCluster = 900800013;
    private const int OtherType = 900800014;
    private const int SharedVocalist = 900800015;
    private const int HigherQuality = 900800016;
    private const int LowerQuality = 900800017;
    private const int SharedProducer = 900800021;
    private const int AddedLater = 900800031;

    // Nearest first. Before the date come, in order: a different vocalist,
    // the seed's song type, the seed's state cluster. After the date comes
    // the higher quality score.
    private static readonly int[] ExpectedOrder =
    [
        Nearest, HigherQuality, LowerQuality, ThirtyDaysAway, OtherCluster, OtherType, SharedVocalist,
    ];

    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(60));

    public void Dispose() => _timeout.Dispose();

    [LivePostgresFact]
    public async Task Fallback_KeepsEligiblePlayableSongsNearTheSeed_AndPrefersOtherVocalists()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, FixtureSql);
        var db = CreateService(connectionString);
        const string generation = "diverse-fallback-a";

        // Left out: the seed, a song by the seed's producer, a song whose only
        // PV is disabled, a song with no voice synth vocalist, an ineligible
        // song, a song with no quality row and one released 762 days earlier.
        // Fewer than 100 songs avoid the seed's vocalist, so the global result
        // comes from the exact query.
        Assert.Equal(ExpectedOrder, await GlobalAsync(db, generation, 100));
        // The quality reservoir holds those excluded songs too; the exact
        // query still removes them.
        Assert.Equal(ExpectedOrder, await QualityAsync(db, generation));
        // The restricted query ranks only the given songs, with the same rules.
        var restricted = await RestrictedAsync(
            db,
            generation,
            [SharedVocalist, SharedProducer, ThirtyDaysAway, 900800999]);
        Assert.Equal([ThirtyDaysAway, SharedVocalist], restricted);
        // The limit is part of the cache key. Two songs avoid the seed's
        // vocalist, so this result comes from the row-by-row query and must
        // match the exact order.
        var firstTwo = await GlobalAsync(db, generation, 2);
        Assert.Equal([Nearest, HigherQuality], firstTwo);
    }

    [LivePostgresFact]
    public async Task OnlyTheGlobalResultIsReusedWithinAPublication()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ExecuteAsync(connectionString, FixtureSql);
        var db = CreateService(connectionString);
        const string generation = "diverse-fallback-b";
        Assert.Equal(ExpectedOrder, await GlobalAsync(db, generation, 100));
        Assert.Equal(ExpectedOrder, await QualityAsync(db, generation));

        // The nearest song loses its PV, and a better song arrives.
        await ExecuteAsync(connectionString, $@"
            UPDATE pvs SET disabled = TRUE WHERE song_id = {Nearest};
            {AddedLaterSql}");
        int[] withoutNearest = [.. ExpectedOrder.Where(id => id != Nearest)];

        // The global result is kept for the publication.
        Assert.Equal(ExpectedOrder, await GlobalAsync(db, generation, 100));
        // The quality reservoir is kept too, so the new song is not in it, but
        // the exact query runs again and drops the song without a PV.
        Assert.Equal(withoutNearest, await QualityAsync(db, generation));
        // The restricted query keeps nothing.
        var restricted = await RestrictedAsync(
            db,
            generation,
            [Nearest, HigherQuality, AddedLater]);
        Assert.Equal([AddedLater, HigherQuality], restricted);

        // A new publication reads everything again.
        const string nextGeneration = "diverse-fallback-c";
        int[] afterPublication = [AddedLater, .. withoutNearest];
        Assert.Equal(afterPublication, await GlobalAsync(db, nextGeneration, 100));
        Assert.Equal(afterPublication, await QualityAsync(db, nextGeneration));
    }

    // DbService reads the generation from sync_state again 5 seconds after it
    // was set, and other tests write sync_state. Each read sets it first so
    // that the cache keys stay the same for the whole test.
    private async Task<int[]> GlobalAsync(DbService db, string generation, int limit)
    {
        await db.ObserveRecommendationPublicationGenerationAsync(generation, _timeout.Token);
        return Fixture(await db.GetDiverseFallbackCandidateIdsAsync(Seed, limit, _timeout.Token));
    }

    private async Task<int[]> QualityAsync(DbService db, string generation)
    {
        await db.ObserveRecommendationPublicationGenerationAsync(generation, _timeout.Token);
        return Fixture(await db.GetQualityDiverseFallbackCandidateIdsAsync(Seed, 100, _timeout.Token));
    }

    private async Task<int[]> RestrictedAsync(DbService db, string generation, int[] candidateIds)
    {
        await db.ObserveRecommendationPublicationGenerationAsync(generation, _timeout.Token);
        return await db.GetRestrictedDiverseFallbackCandidateIdsAsync(
            Seed,
            100,
            candidateIds,
            _timeout.Token);
    }

    private static int[] Fixture(int[] ids) =>
        [.. ids.Where(id => id is >= 900800000 and <= 900800999)];

    private async Task ExecuteAsync(string connectionString, string sql)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(_timeout.Token);
        await using var command = new NpgsqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync(_timeout.Token);
    }

    // Each service has its own object cache, so no other test shares it.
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

    // Released on the seed's day with the best quality: it would rank first.
    private const string AddedLaterSql = @"
        INSERT INTO songs (id, name, song_type, publish_date)
        VALUES (900800031, 'fallback-added-later', 'Original', DATE '2020-06-01');
        INSERT INTO song_artists (song_id, artist_id, is_vocalist, is_producer)
        VALUES (900800031, 910800012, TRUE, FALSE), (900800031, 910800002, FALSE, TRUE);
        INSERT INTO pvs (song_id, service, pv_id, pv_type, disabled)
        VALUES (900800031, 'Youtube', 'fallback-900800031', 'Original', FALSE);
        INSERT INTO song_features (song_id, state_cluster, audio_computed)
        VALUES (900800031, 5, TRUE);
        INSERT INTO song_discovery_quality (song_id, quality_score, discovery_eligible)
        VALUES (900800031, 0.95, TRUE);";

    private const string FixtureSql = @"
        DELETE FROM songs WHERE id BETWEEN 900800000 AND 900800999;
        DELETE FROM artists WHERE id BETWEEN 910800000 AND 910800999;

        INSERT INTO artists (id, name, artist_type)
        VALUES
            (910800001, 'fallback-seed-producer', 'Producer'),
            (910800002, 'fallback-other-producer', 'Producer'),
            (910800011, 'fallback-seed-vocaloid', 'Vocaloid'),
            (910800012, 'fallback-other-vocaloid', 'Vocaloid'),
            (910800013, 'fallback-human', 'Other');

        INSERT INTO songs (id, name, song_type, publish_date)
        VALUES
            (900800001, 'fallback-seed', 'Original', DATE '2020-06-01'),
            (900800011, 'fallback-nearest', 'Original', DATE '2020-06-11'),
            (900800012, 'fallback-thirty-days-away', 'Original', DATE '2020-07-01'),
            (900800013, 'fallback-other-cluster', 'Original', DATE '2020-06-02'),
            (900800014, 'fallback-other-type', 'Cover', DATE '2020-06-02'),
            (900800015, 'fallback-shared-vocalist', 'Original', DATE '2020-06-02'),
            (900800016, 'fallback-higher-quality', 'Original', DATE '2020-06-21'),
            (900800017, 'fallback-lower-quality', 'Original', DATE '2020-06-21'),
            (900800021, 'fallback-shared-producer', 'Original', DATE '2020-06-02'),
            (900800022, 'fallback-disabled-pv', 'Original', DATE '2020-06-02'),
            (900800023, 'fallback-human-vocalist', 'Original', DATE '2020-06-02'),
            (900800024, 'fallback-ineligible', 'Original', DATE '2020-06-02'),
            (900800025, 'fallback-no-quality-row', 'Original', DATE '2020-06-02'),
            (900800026, 'fallback-too-old', 'Original', DATE '2018-05-01');

        INSERT INTO song_artists (song_id, artist_id, is_vocalist, is_producer)
        VALUES
            (900800001, 910800011, TRUE, FALSE),
            (900800001, 910800001, FALSE, TRUE),
            (900800015, 910800011, TRUE, FALSE),
            (900800015, 910800002, FALSE, TRUE),
            (900800021, 910800012, TRUE, FALSE),
            (900800021, 910800001, FALSE, TRUE),
            (900800023, 910800013, TRUE, FALSE),
            (900800023, 910800002, FALSE, TRUE);
        INSERT INTO song_artists (song_id, artist_id, is_vocalist, is_producer)
        SELECT id, artist_id, artist_id = 910800012, artist_id = 910800002
        FROM unnest(ARRAY[
            900800011, 900800012, 900800013, 900800014, 900800016,
            900800017, 900800022, 900800024, 900800025, 900800026]) AS id
        CROSS JOIN unnest(ARRAY[910800012, 910800002]) AS artist_id;

        INSERT INTO pvs (song_id, service, pv_id, pv_type, disabled)
        SELECT id, 'Youtube', 'fallback-' || id, 'Original', id = 900800022
        FROM unnest(ARRAY[
            900800001, 900800011, 900800012, 900800013, 900800014, 900800015, 900800016,
            900800017, 900800021, 900800022, 900800023, 900800024, 900800025, 900800026]) AS id;

        INSERT INTO song_features (song_id, state_cluster, audio_computed)
        SELECT id, CASE WHEN id = 900800013 THEN 6 ELSE 5 END, TRUE
        FROM unnest(ARRAY[
            900800001, 900800011, 900800012, 900800013, 900800014, 900800015, 900800016,
            900800017, 900800021, 900800022, 900800023, 900800024, 900800025, 900800026]) AS id;

        INSERT INTO song_discovery_quality (song_id, quality_score, discovery_eligible)
        VALUES
            (900800001, 0.5, TRUE),
            (900800011, 0.5, TRUE),
            (900800012, 0.9, TRUE),
            (900800013, 0.9, TRUE),
            (900800014, 0.9, TRUE),
            (900800015, 0.9, TRUE),
            (900800016, 0.9, TRUE),
            (900800017, 0.4, TRUE),
            (900800021, 0.9, TRUE),
            (900800022, 0.9, TRUE),
            (900800023, 0.9, TRUE),
            (900800024, 0.9, FALSE),
            (900800026, 0.9, TRUE);";
}
