using Npgsql;
using NpgsqlTypes;
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.Options;

namespace VocadbRecommender.Services;

/// <summary>YouTube and Niconico playlist caches and the YouTube playlist quota.</summary>
public partial class DbService
{
    public async Task<bool> ReserveYouTubePlaylistQuotaAsync(CancellationToken cancellationToken)
    {
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand(
            "SELECT granted FROM public.reserve_youtube_quota('playlists')", conn)
        { CommandTimeout = 5 };
        return await cmd.ExecuteScalarAsync(cancellationToken) is true;
    }

    public async Task<YouTubePlaylistCache?> GetYouTubePlaylistCacheAsync(string playlistId, CancellationToken cancellationToken)
    {
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand($@"
            SELECT title, video_ids::text, etag, truncated, fetched_at
            FROM youtube_playlist_cache
            WHERE playlist_id = $1", conn);
        cmd.Parameters.AddWithValue(playlistId);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken)) return null;
        var ids = JsonSerializer.Deserialize<string[]>(reader.GetString(1)) ?? [];
        var cache = new YouTubePlaylistCache(
            playlistId,
            reader.GetString(0),
            ids,
            reader.IsDBNull(2) ? null : reader.GetString(2),
            reader.GetFieldValue<DateTimeOffset>(4))
        {
            Truncated = reader.GetBoolean(3),
        };
        return cache;
    }

    public async Task UpsertYouTubePlaylistCacheAsync(YouTubePlaylistCache cache, CancellationToken cancellationToken)
    {
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand(@"
            INSERT INTO youtube_playlist_cache (playlist_id, title, video_ids, etag, truncated, fetched_at, updated_at)
            VALUES ($1, $2, $3::jsonb, $4, $5, $6, now())
            ON CONFLICT (playlist_id) DO UPDATE SET
                title = EXCLUDED.title,
                video_ids = EXCLUDED.video_ids,
                etag = EXCLUDED.etag,
                truncated = EXCLUDED.truncated,
                fetched_at = EXCLUDED.fetched_at,
                updated_at = now()", conn);
        cmd.Parameters.AddWithValue(cache.PlaylistId);
        cmd.Parameters.AddWithValue(cache.Title);
        cmd.Parameters.AddWithValue(JsonSerializer.Serialize(cache.VideoIds));
        cmd.Parameters.AddWithValue(cache.Etag is null ? DBNull.Value : cache.Etag);
        cmd.Parameters.AddWithValue(cache.Truncated);
        cmd.Parameters.AddWithValue(cache.FetchedAt);
        await cmd.ExecuteNonQueryAsync(cancellationToken);
    }

    public async Task<Dictionary<string, string>> GetSongsByYouTubeVideoIdsAsync(
        IReadOnlyCollection<string> videoIds,
        CancellationToken cancellationToken)
    {
        if (videoIds.Count == 0) return [];
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand(@"
            SELECT p.pv_id, ((s.raw_json - 'lyrics') || jsonb_strip_nulls(jsonb_build_object(
                'youtubeViews', s.youtube_views,
                'nicoViews', s.nico_views,
                'isSelfCover', s.is_self_cover,
                'chorusStartSeconds', (SELECT aa.chorus_start_seconds FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                'chorusEndSeconds', (SELECT aa.chorus_end_seconds FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                'chorusConfidence', (SELECT aa.chorus_confidence FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                'thumbUrl', COALESCE(s.raw_json->>'thumbUrl', s.raw_json->'pvs'->0->>'thumbUrl')
            )))::text
            FROM pvs p
            JOIN songs s ON s.id = p.song_id
            -- The lookup index is in the C collation. A video may belong to
            -- several songs; the lowest song ID is used.
            WHERE p.service COLLATE ""C"" = 'Youtube'
              AND p.disabled = FALSE
              AND p.pv_id COLLATE ""C"" = ANY($1)
            ORDER BY s.id", conn);
        cmd.Parameters.Add(new NpgsqlParameter { Value = videoIds.ToArray(), NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Text });
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            result.TryAdd(reader.GetString(0), reader.GetString(1));
        return result;
    }

    public async Task<NicoPlaylistCache?> GetNicoPlaylistCacheAsync(
        string sourceKind,
        string sourceId,
        CancellationToken cancellationToken)
    {
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand(@"
            SELECT title, video_ids::text, truncated, fetched_at
            FROM nico_playlist_cache
            WHERE source_kind = $1 AND source_id = $2", conn);
        cmd.Parameters.AddWithValue(sourceKind);
        cmd.Parameters.AddWithValue(sourceId);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken)) return null;
        return new NicoPlaylistCache(
            sourceKind,
            sourceId,
            reader.GetString(0),
            JsonSerializer.Deserialize<string[]>(reader.GetString(1)) ?? [],
            reader.GetFieldValue<DateTimeOffset>(3))
        {
            Truncated = reader.GetBoolean(2),
        };
    }

    public async Task UpsertNicoPlaylistCacheAsync(NicoPlaylistCache cache, CancellationToken cancellationToken)
    {
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand(@"
            INSERT INTO nico_playlist_cache (source_kind, source_id, title, video_ids, truncated, fetched_at, updated_at)
            VALUES ($1, $2, $3, $4::jsonb, $5, $6, now())
            ON CONFLICT (source_kind, source_id) DO UPDATE SET
                title = EXCLUDED.title,
                video_ids = EXCLUDED.video_ids,
                truncated = EXCLUDED.truncated,
                fetched_at = EXCLUDED.fetched_at,
                updated_at = now()", conn);
        cmd.Parameters.AddWithValue(cache.SourceKind);
        cmd.Parameters.AddWithValue(cache.SourceId);
        cmd.Parameters.AddWithValue(cache.Title);
        cmd.Parameters.AddWithValue(JsonSerializer.Serialize(cache.VideoIds));
        cmd.Parameters.AddWithValue(cache.Truncated);
        cmd.Parameters.AddWithValue(cache.FetchedAt);
        await cmd.ExecuteNonQueryAsync(cancellationToken);
    }

    public async Task<Dictionary<string, string>> GetSongsByNicoVideoIdsAsync(
        IReadOnlyCollection<string> videoIds,
        CancellationToken cancellationToken)
    {
        if (videoIds.Count == 0) return [];
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand(@"
            SELECT p.pv_id, ((s.raw_json - 'lyrics') || jsonb_strip_nulls(jsonb_build_object(
                'youtubeViews', s.youtube_views,
                'nicoViews', s.nico_views,
                'isSelfCover', s.is_self_cover,
                'chorusStartSeconds', (SELECT aa.chorus_start_seconds FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                'chorusEndSeconds', (SELECT aa.chorus_end_seconds FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                'chorusConfidence', (SELECT aa.chorus_confidence FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                'thumbUrl', COALESCE(s.raw_json->>'thumbUrl', s.raw_json->'pvs'->0->>'thumbUrl')
            )))::text
            FROM pvs p
            JOIN songs s ON s.id = p.song_id
            -- The lookup index is in the C collation. A video may belong to
            -- several songs; the lowest song ID is used.
            WHERE p.service COLLATE ""C"" = 'NicoNicoDouga'
              AND p.disabled = FALSE
              AND p.pv_id COLLATE ""C"" = ANY($1)
            ORDER BY s.id", conn);
        cmd.Parameters.Add(new NpgsqlParameter { Value = videoIds.ToArray(), NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Text });
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            result.TryAdd(reader.GetString(0), reader.GetString(1));
        return result;
    }
}
