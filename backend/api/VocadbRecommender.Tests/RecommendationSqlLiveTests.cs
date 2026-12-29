using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// Runs DbService's recommendation queries against the migrated schema. CI
/// copies its PostgreSQL database into diva_test_api_live, so these tests see
/// the same tables, triggers and indexes as production, with fixture rows in
/// ID ranges nothing else uses.
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class RecommendationSqlLiveTests : IDisposable
{
    private const int SeedSongId = 900000101;

    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(30));

    public void Dispose() => _timeout.Dispose();

    [LivePostgresFact]
    public async Task SongInfoBatch_ReadsEveryRelationshipInAStableOrder()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ResetFixturesAsync(connectionString);
        var db = CreateService(connectionString);

        var infos = await db.GetSongInfoBatchAsync(
            [900000003, 900000001, 900000002, 900000001],
            _timeout.Token);

        Assert.Equal([900000001, 900000002, 900000003], infos.Select(info => info.Id).Order().ToArray());
        var full = infos.Single(info => info.Id == 900000001);
        Assert.Equal("contract-full", full.Name);
        Assert.Equal(7, full.StateCluster);
        Assert.Equal([910000002, 910000003], full.ProducerIds);
        Assert.Equal([910000001], full.VocalistIds);
        // Vocalist tags are not related tags.
        Assert.Equal([920000001, 920000003], full.RelatedTagIds);
        // The songs trigger keeps album order and duplicates and skips malformed IDs.
        Assert.Equal([7, 7, 8], full.AlbumIds);
        Assert.True(full.HasCoreVoiceSynthVocalist);
        Assert.True(full.HasPlayablePv);
        Assert.True(full.HasOriginalPv);
        Assert.True(full.DiscoveryEligible);
        Assert.Equal(0.8, full.QualityScore, 3);
        Assert.True(full.HasAudioFeatures);

        var empty = infos.Single(info => info.Id == 900000002);
        Assert.Equal("", empty.ArtistString);
        Assert.Equal(0, empty.LengthSeconds);
        Assert.Equal(8, empty.StateCluster);
        Assert.Empty(empty.ProducerIds);
        Assert.Empty(empty.VocalistIds);
        Assert.Empty(empty.RelatedTagIds);
        Assert.Empty(empty.AlbumIds);
        Assert.False(empty.HasCoreVoiceSynthVocalist);
        Assert.True(empty.HasPlayablePv);
        Assert.False(empty.HasOriginalPv);
        Assert.False(empty.DiscoveryEligible);
        Assert.Equal(0.2, empty.QualityScore, 3);
        Assert.False(empty.HasAudioFeatures);

        var missing = infos.Single(info => info.Id == 900000003);
        Assert.Equal(-1, missing.StateCluster);
        Assert.Equal([910000004], missing.VocalistIds);
        Assert.False(missing.HasCoreVoiceSynthVocalist);
        // Its only PV is disabled.
        Assert.False(missing.HasPlayablePv);
        Assert.False(missing.HasOriginalPv);
        // No quality row: not eligible, neutral quality.
        Assert.False(missing.DiscoveryEligible);
        Assert.Equal(0.5, missing.QualityScore, 3);
        Assert.False(missing.HasAudioFeatures);
    }

    [LivePostgresFact]
    public async Task MetadataRelationships_RankByScoreThenMatchesThenId_AndKeepOnlyEligibleSongs()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ResetFixturesAsync(connectionString);
        var db = CreateService(connectionString);

        var ranked = await db.GetMetadataRelationshipCandidateIdsAsync(
            SeedSongId, 100, _timeout.Token);

        // 102 and 103 share two tags with the seed and tie, so the song ID
        // decides. 107 and 110 share one tag; 110's tag count of 100 counts as
        // 20, so they tie too. 112 matches two tags but scores below them.
        // Left out: the seed itself, 104 (not eligible), 106 (no quality row)
        // and 109 (shares only a Vocalists tag).
        Assert.Equal([900000102, 900000103, 900000107, 900000110, 900000112, 900000105, 900000108], ranked);
    }

    [LivePostgresFact]
    public async Task MetadataRelationships_FillTheLimitWithEligibleSongs()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ResetFixturesAsync(connectionString);
        var db = CreateService(connectionString);

        // 104 and 106 tie with 102 and 103 before the eligibility check;
        // neither may take a slot.
        var top = await db.GetMetadataRelationshipCandidateIdsAsync(
            SeedSongId, 3, _timeout.Token);

        Assert.Equal([900000102, 900000103, 900000107], top);
    }

    [LivePostgresFact]
    public async Task VersionRelated_ListsTheOriginalFirst_ThenOtherVersions()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ResetFixturesAsync(connectionString);
        var db = CreateService(connectionString);

        // From a cover: its original, then versions of the cover, then the
        // original's other versions. The seed itself is left out.
        var fromCover = await db.GetVersionRelatedCandidateIdsAsync(
            900000202, 900000201, _timeout.Token);
        Assert.Equal([900000201, 900000204, 900000203], fromCover);
        // From the original: its versions in ID order.
        var fromOriginal = await db.GetVersionRelatedCandidateIdsAsync(
            900000201, null, _timeout.Token);
        Assert.Equal([900000202, 900000203], fromOriginal);
    }

    [LivePostgresFact]
    public async Task ProducerSongs_ListTheMostFavoritedEligibleSongsOnce()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ResetFixturesAsync(connectionString);
        var db = CreateService(connectionString);

        // 309 is by both producers and is listed once. 302 and 304 tie, so the
        // song ID decides; 303 has no favorites and comes last. Left out: the
        // seed 310, 305 (not eligible), 306 (no voice synth vocalist), 307 (its
        // only PV is disabled) and 308 (an Instrumental).
        var all = await db.GetSongsByProducersAsync(
            [910000301, 910000302], 900000310, 10, _timeout.Token);
        Assert.Equal([900000309, 900000302, 900000304, 900000301, 900000303], all);

        var top = await db.GetSongsByProducersAsync(
            [910000301, 910000302], 900000310, 3, _timeout.Token);
        Assert.Equal([900000309, 900000302, 900000304], top);
    }

    [LivePostgresFact]
    public async Task SameProducerSongs_KeepOneOrderForEveryPageSize()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        // Songs 9000004xx are by producer 910000401, inserted from the highest
        // ID down. All but 480 have the same number of favorites.
        await ResetFixturesAsync(connectionString, @"
            INSERT INTO artists (id, name, artist_type)
            VALUES (910000401, 'live-same-producer', 'Producer');
            INSERT INTO songs (id, name, artist_string, song_type, favorited_times)
            SELECT id, 'live-same-producer-' || id, '', 'Original', CASE WHEN id = 900000480 THEN 9 ELSE 3 END
            FROM generate_series(900000499, 900000400, -1) AS id;
            INSERT INTO song_artists (song_id, artist_id, is_vocalist, is_producer)
            SELECT id, 910000401, FALSE, TRUE FROM generate_series(900000400, 900000499) AS id
            UNION ALL
            SELECT id, 910000001, TRUE, FALSE FROM generate_series(900000400, 900000499) AS id;
            INSERT INTO pvs (song_id, service, pv_id, pv_type, disabled)
            SELECT id, 'Youtube', 'live-same-producer-' || id, 'Original', FALSE
            FROM generate_series(900000400, 900000499) AS id;
            INSERT INTO song_discovery_quality (song_id, discovery_eligible)
            SELECT id, TRUE FROM generate_series(900000400, 900000499) AS id;");
        var db = CreateService(connectionString);
        int[] expected = [900000480, .. Enumerable.Range(900000401, 99).Where(id => id != 900000480)];

        // The page asks for more songs each time and shows only the new ones.
        foreach (var limit in new[] { 12, 40, 80, 120 })
        {
            var songs = await db.GetSongsByProducerAsync(900000400, limit, _timeout.Token);
            Assert.Equal(expected.Take(limit), songs.Select(song => song.Item1));
        }
    }

    [LivePostgresFact]
    public async Task PlaylistVideos_MatchOnePlayableSongPerVideo()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        // 501 and 502 share both videos, and 502 was stored first. 503's video
        // differs from theirs only in letter case. 504's videos are disabled.
        await ResetFixturesAsync(connectionString, @"
            INSERT INTO songs (id, name, song_type, raw_json)
            SELECT id, 'live-playlist-' || id, 'Original', jsonb_build_object('id', id)
            FROM generate_series(900000504, 900000501, -1) AS id;
            INSERT INTO pvs (song_id, service, pv_id, pv_type, disabled)
            VALUES
                (900000502, 'Youtube', 'live-Shared', 'Original', FALSE),
                (900000502, 'NicoNicoDouga', 'sm900000501', 'Original', FALSE),
                (900000501, 'Youtube', 'live-Shared', 'Reprint', FALSE),
                (900000501, 'NicoNicoDouga', 'sm900000501', 'Reprint', FALSE),
                (900000503, 'Youtube', 'live-sHARED', 'Original', FALSE),
                (900000504, 'Youtube', 'live-Disabled', 'Original', TRUE),
                (900000504, 'NicoNicoDouga', 'sm900000504', 'Original', TRUE);");
        var db = CreateService(connectionString);
        static Dictionary<string, int> SongIds(Dictionary<string, string> songs) => songs.ToDictionary(
            song => song.Key,
            song => JsonDocument.Parse(song.Value).RootElement.GetProperty("id").GetInt32());

        Assert.Equal(
            new Dictionary<string, int> { ["live-Shared"] = 900000501, ["live-sHARED"] = 900000503 },
            SongIds(await db.GetSongsByYouTubeVideoIdsAsync(
                ["live-Shared", "live-sHARED", "live-Disabled", "live-missing"], _timeout.Token)));
        Assert.Equal(
            new Dictionary<string, int> { ["sm900000501"] = 900000501 },
            SongIds(await db.GetSongsByNicoVideoIdsAsync(["sm900000501", "sm900000504"], _timeout.Token)));
    }

    [LivePostgresFact]
    public async Task DiscoveryEligibility_FailsClosedForSongsWithoutAQualityRow()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await ResetFixturesAsync(connectionString);
        var db = CreateService(connectionString);

        var eligibility = await db.GetDiscoveryEligibilityBySongIdsAsync(
            [900000001, 900000002, 900000003, 899999999, 0, -1, 900000001],
            _timeout.Token);

        Assert.Equal(
            new Dictionary<int, bool>
            {
                [900000001] = true,
                [900000002] = false,
                [900000003] = false,
                [899999999] = false,
            },
            eligibility);

        // One lookup reads at most 500 songs.
        var bounded = await db.GetDiscoveryEligibilityBySongIdsAsync(
            Enumerable.Range(899999001, 600),
            _timeout.Token);
        Assert.Equal(500, bounded.Count);
        Assert.Equal(899999001, bounded.Keys.Min());
        Assert.Equal(899999500, bounded.Keys.Max());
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

    private async Task ResetFixturesAsync(string connectionString, string additionalSql = "")
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(_timeout.Token);
        await using var command = new NpgsqlCommand(FixtureSql + additionalSql, connection);
        await command.ExecuteNonQueryAsync(_timeout.Token);
    }

    // Songs 9000000xx mirror backend/database/tests/recommendation_song_info_contract.sql.
    // Songs 9000001xx share tags with the seed 900000101: T1 (920000101, Genre),
    // T2 (920000102, no category) and TV (920000103, Vocalists).
    // Songs 9000002xx are an original (201), its covers (202, 203) and a
    // version of a cover (204).
    // Songs 9000003xx are by producers 910000301 and 910000302 (309 by both).
    private const string FixtureSql = @"
        DELETE FROM songs WHERE id BETWEEN 900000000 AND 900999999;
        DELETE FROM artists WHERE id BETWEEN 910000000 AND 910999999;
        DELETE FROM tags WHERE id BETWEEN 920000000 AND 920999999;

        INSERT INTO songs (id, name, artist_string, length_seconds, song_type, favorited_times, raw_json)
        VALUES
            (900000001, 'contract-full', 'contract artists', 180, 'Original', 10,
                '{""albums"":[{""id"":""7""},{""id"":""bad""},{""id"":""7""},{""id"":8}]}'::jsonb),
            (900000002, 'contract-empty', NULL, NULL, 'Original', NULL,
                '{""albums"":{""id"":""9""}}'::jsonb),
            (900000003, 'contract-disabled', 'human', 240, 'Original', 0, NULL);

        INSERT INTO artists (id, name, artist_type)
        VALUES
            (910000001, 'contract-vocaloid', 'Vocaloid'),
            (910000002, 'contract-producer-b', 'Producer'),
            (910000003, 'contract-producer-a', 'Producer'),
            (910000004, 'contract-human', 'Other');

        INSERT INTO song_artists (song_id, artist_id, is_vocalist, is_producer)
        VALUES
            (900000001, 910000003, FALSE, TRUE),
            (900000001, 910000001, TRUE, FALSE),
            (900000001, 910000002, FALSE, TRUE),
            (900000003, 910000004, TRUE, FALSE);

        INSERT INTO tags (id, name, category)
        VALUES
            (920000001, 'contract-null-category', NULL),
            (920000002, 'contract-vocalist-category', 'Vocalists'),
            (920000003, 'contract-genre-category', 'Genre'),
            (920000101, 'live-relationship-genre', 'Genre'),
            (920000102, 'live-relationship-uncategorized', NULL),
            (920000103, 'live-relationship-vocalist', 'Vocalists');

        INSERT INTO song_tags (song_id, tag_id, tag_count)
        VALUES
            (900000001, 920000003, 1),
            (900000001, 920000002, 1),
            (900000001, 920000001, 1);

        INSERT INTO pvs (song_id, service, pv_id, pv_type, disabled)
        VALUES
            (900000001, 'Youtube', 'contract-original', 'Original', FALSE),
            (900000001, 'Youtube', 'contract-disabled-reprint', 'Reprint', TRUE),
            (900000002, 'Youtube', 'contract-reprint', 'Reprint', FALSE),
            (900000003, 'Youtube', 'contract-disabled-original', 'Original', TRUE);

        INSERT INTO song_features (song_id, state_cluster, audio_computed)
        VALUES
            (900000001, 7, TRUE),
            (900000002, 8, FALSE);

        INSERT INTO song_discovery_quality (song_id, quality_score, discovery_eligible)
        VALUES
            (900000001, 0.8, TRUE),
            (900000002, 0.2, FALSE);

        INSERT INTO songs (id, name, song_type)
        SELECT id, 'live-relationship-' || id, 'Original'
        FROM unnest(ARRAY[
            900000101, 900000102, 900000103, 900000104, 900000105, 900000106,
            900000107, 900000108, 900000109, 900000110, 900000112]) AS id;

        INSERT INTO song_tags (song_id, tag_id, tag_count)
        VALUES
            (900000101, 920000101, 1), (900000101, 920000102, 1), (900000101, 920000103, 1),
            (900000102, 920000101, 20), (900000102, 920000102, 5),
            (900000103, 920000101, 20), (900000103, 920000102, 5),
            (900000104, 920000101, 20), (900000104, 920000102, 5),
            (900000105, 920000101, 1),
            (900000106, 920000101, 20), (900000106, 920000102, 5),
            (900000107, 920000101, 20),
            (900000108, 920000101, 1),
            (900000109, 920000103, 50),
            (900000110, 920000101, 100),
            (900000112, 920000101, 1), (900000112, 920000102, 1);

        INSERT INTO song_discovery_quality (song_id, discovery_eligible)
        SELECT id, id <> 900000104
        FROM unnest(ARRAY[
            900000101, 900000102, 900000103, 900000104, 900000105,
            900000107, 900000108, 900000109, 900000110, 900000112]) AS id;

        INSERT INTO songs (id, name, song_type, original_version_id)
        VALUES
            (900000201, 'live-version-original', 'Original', NULL),
            (900000202, 'live-version-cover-a', 'Cover', 900000201),
            (900000203, 'live-version-cover-b', 'Cover', 900000201),
            (900000204, 'live-version-of-cover-a', 'Remix', 900000202);

        INSERT INTO artists (id, name, artist_type)
        VALUES
            (910000301, 'live-producer-a', 'Producer'),
            (910000302, 'live-producer-b', 'Producer');

        INSERT INTO songs (id, name, song_type, favorited_times)
        VALUES
            (900000301, 'live-producer-few', 'Original', 5),
            (900000302, 'live-producer-tie-a', 'Original', 50),
            (900000303, 'live-producer-none', 'Original', NULL),
            (900000304, 'live-producer-tie-b', 'Cover', 50),
            (900000305, 'live-producer-ineligible', 'Original', 100),
            (900000306, 'live-producer-human', 'Original', 90),
            (900000307, 'live-producer-no-pv', 'Original', 80),
            (900000308, 'live-producer-instrumental', 'Instrumental', 70),
            (900000309, 'live-producer-both', 'Original', 60),
            (900000310, 'live-producer-seed', 'Original', 1000);

        INSERT INTO song_artists (song_id, artist_id, is_vocalist, is_producer)
        SELECT id, 910000301, FALSE, TRUE
        FROM unnest(ARRAY[
            900000301, 900000302, 900000303, 900000305, 900000306,
            900000307, 900000308, 900000309, 900000310]) AS id
        UNION ALL
        SELECT id, 910000302, FALSE, TRUE
        FROM unnest(ARRAY[900000304, 900000309]) AS id
        UNION ALL
        SELECT id, CASE WHEN id = 900000306 THEN 910000004 ELSE 910000001 END, TRUE, FALSE
        FROM generate_series(900000301, 900000310) AS id;

        INSERT INTO pvs (song_id, service, pv_id, pv_type, disabled)
        SELECT id, 'Youtube', 'live-producer-' || id, 'Original', id = 900000307
        FROM generate_series(900000301, 900000310) AS id;

        INSERT INTO song_discovery_quality (song_id, discovery_eligible)
        SELECT id, id <> 900000305
        FROM generate_series(900000301, 900000310) AS id;";
}
