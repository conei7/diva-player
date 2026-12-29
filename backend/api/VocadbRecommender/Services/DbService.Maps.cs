using Npgsql;
using NpgsqlTypes;
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.Options;

namespace VocadbRecommender.Services;

public sealed record KnowledgeMapSong(
    int SongId,
    string Name,
    string ArtistString,
    long YoutubeViews,
    long NicoViews,
    string? ThumbUrl);

public sealed record KnowledgeMapAtlasData(string Platform, DateTimeOffset GeneratedAt, long[] Songs);

public sealed record KnowledgeMapCatalog(
    DateTimeOffset GeneratedAt,
    long EligibleSongCount,
    long YoutubeSongCount,
    long YoutubeViews,
    long NicoSongCount,
    long NicoViews,
    IReadOnlyList<KnowledgeMapSong> YoutubeTopSongs,
    IReadOnlyList<KnowledgeMapSong> NicoTopSongs);

public sealed record SoundMapVersionInfo(
    string MapVersion,
    string SourceDigest,
    string Method,
    string ParametersJson,
    DateTimeOffset GeneratedAt,
    DateTimeOffset? PublishedAt,
    long CoordinateCount);

public sealed record SoundMapSong(
    int SongId,
    string Name,
    string ArtistString,
    double X,
    double Y,
    string? ThumbUrl);

/// <summary>The knowledge map and the sound map.</summary>
public partial class DbService
{
    // Only public IDs and view counts: labels/cards are fetched for visible songs separately.
    public async Task<KnowledgeMapAtlasData> GetKnowledgeMapAtlasAsync(string platform, CancellationToken cancellationToken)
    {
        if (platform is not ("youtube" or "nico")) throw new ArgumentException("Invalid platform", nameof(platform));
        var key = "knowledge_atlas_v1_" + platform;
        if (_objectCache.TryGetValue(key, out KnowledgeMapAtlasData? cached) && cached is not null) return cached;
        await _knowledgeMapCatalogLock.WaitAsync(cancellationToken);
        try
        {
            if (_objectCache.TryGetValue(key, out cached) && cached is not null) return cached;
            var column = platform == "youtube" ? "youtube_views" : "nico_views";
            await using var connection = await OpenAsync(cancellationToken);
            await using var command = new NpgsqlCommand($@"
                SELECT s.id, s.{column}
                FROM songs s
                JOIN song_discovery_quality quality ON quality.song_id = s.id
                WHERE quality.discovery_eligible = TRUE AND s.{column} > 0
                ORDER BY s.{column} DESC, s.id", connection) { CommandTimeout = 30 };
            var values = new List<long>();
            await using var reader = await command.ExecuteReaderAsync(cancellationToken);
            while (await reader.ReadAsync(cancellationToken))
            {
                values.Add(reader.GetInt32(0));
                values.Add(reader.GetInt64(1));
            }
            var result = new KnowledgeMapAtlasData(platform, DateTimeOffset.UtcNow, values.ToArray());
            _objectCache.Set(key, result, TimeSpan.FromMinutes(15), 512L + result.Songs.LongLength * sizeof(long));
            return result;
        }
        finally { _knowledgeMapCatalogLock.Release(); }
    }

    public async Task<KnowledgeMapCatalog> GetKnowledgeMapCatalogAsync(CancellationToken cancellationToken)
    {
        const string cacheKey = "knowledge_map_catalog_v1";
        if (_objectCache.TryGetValue(cacheKey, out KnowledgeMapCatalog? cached) && cached is not null)
            return cached;

        await _knowledgeMapCatalogLock.WaitAsync(cancellationToken);
        try
        {
            if (_objectCache.TryGetValue(cacheKey, out cached) && cached is not null)
                return cached;

            async Task<(long EligibleSongCount, long YoutubeSongCount, long YoutubeViews, long NicoSongCount, long NicoViews)> LoadAggregateAsync()
            {
                await using var conn = await OpenAsync(cancellationToken);
                await using var command = new NpgsqlCommand(@"
                    SELECT COUNT(*)::bigint,
                           COUNT(*) FILTER (WHERE s.youtube_views > 0)::bigint,
                           COALESCE(SUM(GREATEST(0, s.youtube_views)), 0)::bigint,
                           COUNT(*) FILTER (WHERE s.nico_views > 0)::bigint,
                           COALESCE(SUM(GREATEST(0, s.nico_views)), 0)::bigint
                    FROM songs s
                    JOIN song_discovery_quality quality ON quality.song_id = s.id
                    WHERE quality.discovery_eligible = TRUE", conn)
                {
                    CommandTimeout = 15,
                };
                await using var reader = await command.ExecuteReaderAsync(cancellationToken);
                if (!await reader.ReadAsync(cancellationToken))
                    throw new InvalidOperationException("Knowledge map catalog query returned no result.");
                return (
                    reader.GetInt64(0),
                    reader.GetInt64(1),
                    reader.GetInt64(2),
                    reader.GetInt64(3),
                    reader.GetInt64(4));
            }

            async Task<IReadOnlyList<KnowledgeMapSong>> LoadTopSongsAsync(string viewColumn)
            {
                await using var conn = await OpenAsync(cancellationToken);
                await using var command = new NpgsqlCommand($@"
                    WITH top_songs AS MATERIALIZED (
                        SELECT s.id,
                               s.name,
                               COALESCE(s.artist_string, '') AS artist_string,
                               GREATEST(0, s.youtube_views) AS youtube_views,
                               GREATEST(0, s.nico_views) AS nico_views
                        FROM songs s
                        WHERE s.{viewColumn} > 0
                          AND EXISTS (
                              SELECT 1
                              FROM song_discovery_quality quality
                              WHERE quality.song_id = s.id
                                AND quality.discovery_eligible = TRUE
                          )
                        ORDER BY s.{viewColumn} DESC, s.id
                        LIMIT 120
                    )
                    SELECT top_songs.id,
                           top_songs.name,
                           top_songs.artist_string,
                           top_songs.youtube_views,
                           top_songs.nico_views,
                           songs.raw_json->>'thumbUrl'
                    FROM top_songs
                    JOIN songs ON songs.id = top_songs.id
                    ORDER BY top_songs.{viewColumn} DESC, top_songs.id", conn)
                {
                    CommandTimeout = 15,
                };
                var songs = new List<KnowledgeMapSong>();
                await using var reader = await command.ExecuteReaderAsync(cancellationToken);
                while (await reader.ReadAsync(cancellationToken))
                {
                    songs.Add(new KnowledgeMapSong(
                        reader.GetInt32(0),
                        reader.GetString(1),
                        reader.GetString(2),
                        reader.GetInt64(3),
                        reader.GetInt64(4),
                        reader.IsDBNull(5) ? null : reader.GetString(5)));
                }
                return songs;
            }

            var aggregateTask = LoadAggregateAsync();
            var youtubeTopSongsTask = LoadTopSongsAsync("youtube_views");
            var nicoTopSongsTask = LoadTopSongsAsync("nico_views");
            await Task.WhenAll(aggregateTask, youtubeTopSongsTask, nicoTopSongsTask);
            var aggregate = await aggregateTask;
            var catalog = new KnowledgeMapCatalog(
                DateTimeOffset.UtcNow,
                aggregate.EligibleSongCount,
                aggregate.YoutubeSongCount,
                aggregate.YoutubeViews,
                aggregate.NicoSongCount,
                aggregate.NicoViews,
                await youtubeTopSongsTask,
                await nicoTopSongsTask);
            _objectCache.Set(
                cacheKey,
                catalog,
                TimeSpan.FromMinutes(15),
                EstimateKnowledgeMapCatalogBytes(catalog));
            return catalog;
        }
        finally
        {
            _knowledgeMapCatalogLock.Release();
        }
    }

    public async Task<IReadOnlyList<KnowledgeMapSong>> GetKnowledgeMapSongsAsync(
        int[] songIds,
        CancellationToken cancellationToken)
    {
        if (songIds.Length == 0) return [];

        await using var conn = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(@"
            SELECT s.id,
                   s.name,
                   COALESCE(s.artist_string, ''),
                   GREATEST(0, s.youtube_views),
                   GREATEST(0, s.nico_views),
                   s.raw_json->>'thumbUrl'
            FROM songs s
            JOIN song_discovery_quality quality ON quality.song_id = s.id
            WHERE s.id = ANY($1)
              AND quality.discovery_eligible = TRUE", conn)
        {
            CommandTimeout = 15,
        };
        command.Parameters.Add(new NpgsqlParameter<int[]> { TypedValue = songIds });

        var songs = new List<KnowledgeMapSong>();
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            songs.Add(new KnowledgeMapSong(
                reader.GetInt32(0),
                reader.GetString(1),
                reader.GetString(2),
                reader.GetInt64(3),
                reader.GetInt64(4),
                reader.IsDBNull(5) ? null : reader.GetString(5)));
        }
        return songs;
    }

    public async Task<SoundMapVersionInfo?> GetSoundMapVersionAsync(
        string? requestedMapVersion,
        CancellationToken cancellationToken)
    {
        await using var conn = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(@"
            SELECT v.map_version,
                   v.source_digest,
                   v.method,
                   v.parameters::text,
                   v.generated_at,
                   v.published_at,
                   COUNT(c.song_id)::bigint AS coordinate_count
            FROM sound_map_versions v
            LEFT JOIN sound_map_coordinates c ON c.map_version = v.map_version
            WHERE v.status = 'ready'
              AND ($1 IS NULL OR v.map_version = $1)
            GROUP BY v.map_version, v.source_digest, v.method, v.parameters,
                     v.generated_at, v.published_at
            ORDER BY v.published_at DESC NULLS LAST, v.generated_at DESC
            LIMIT 1", conn)
        {
            CommandTimeout = 15,
        };
        command.Parameters.Add(new NpgsqlParameter
        {
            NpgsqlDbType = NpgsqlDbType.Text,
            Value = requestedMapVersion ?? (object)DBNull.Value,
        });
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken)) return null;
        return new SoundMapVersionInfo(
            reader.GetString(0),
            reader.GetString(1),
            reader.GetString(2),
            reader.GetString(3),
            reader.GetFieldValue<DateTimeOffset>(4),
            reader.IsDBNull(5) ? null : reader.GetFieldValue<DateTimeOffset>(5),
            reader.GetInt64(6));
    }

    public async Task<IReadOnlyList<SoundMapSong>> GetSoundMapSongsAsync(
        string mapVersion,
        IReadOnlyCollection<int> songIds,
        CancellationToken cancellationToken)
    {
        if (songIds.Count == 0) return [];

        await using var conn = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(@"
            SELECT c.song_id,
                   s.name,
                   COALESCE(s.artist_string, ''),
                   c.x,
                   c.y,
                   s.raw_json->>'thumbUrl'
            FROM sound_map_coordinates c
            JOIN songs s ON s.id = c.song_id
            JOIN song_discovery_quality quality ON quality.song_id = c.song_id
            WHERE c.map_version = $1
              AND c.song_id = ANY($2)
              AND quality.discovery_eligible = TRUE", conn)
        {
            CommandTimeout = 15,
        };
        command.Parameters.AddWithValue(mapVersion);
        command.Parameters.Add(new NpgsqlParameter<int[]> { TypedValue = songIds.ToArray() });

        var songs = new List<SoundMapSong>(songIds.Count);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            songs.Add(new SoundMapSong(
                reader.GetInt32(0),
                reader.GetString(1),
                reader.GetString(2),
                reader.GetDouble(3),
                reader.GetDouble(4),
                reader.IsDBNull(5) ? null : reader.GetString(5)));
        }
        return songs;
    }
}
