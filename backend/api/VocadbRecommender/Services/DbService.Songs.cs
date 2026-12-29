using Npgsql;
using NpgsqlTypes;
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.Options;

namespace VocadbRecommender.Services;

public readonly record struct ExternalViewCounts(long YoutubeViews, long NicoViews);

public record SongInfo(
    int     Id,
    string  Name,
    string  ArtistString,
    int     LengthSeconds,
    string  SongType,
    int     FavoritedTimes,
    int     StateCluster,
    int[]   ProducerIds,
    int[]   VocalistIds,
    long    YoutubeViews,
    long    NicoViews,
    DateTime? PublishDate,
    int[]   RelatedTagIds,
    int[]   AlbumIds,
    bool    HasCoreVoiceSynthVocalist,
    bool    HasPlayablePv,
    bool    DiscoveryEligible,
    double  QualityScore,
    bool    HasAudioFeatures,
    bool    HasOriginalPv,
    int?    OriginalVersionId = null
);

/// <summary>Song payloads, song info and discovery eligibility by ID.</summary>
public partial class DbService
{
    /// <summary>
    /// Returns the full cached VocaDB payload for a ranked ID list. This keeps
    /// generated playlists from issuing one external request per candidate.
    /// </summary>
    public async Task<Dictionary<int, string>> GetSongsJsonByIdsAsync(
        IEnumerable<int> songIds,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var ids = songIds.Where(id => id > 0).Distinct().ToArray();
        if (ids.Length == 0) return [];

        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand(@"
            SELECT id,
                   ((COALESCE(raw_json, '{}'::jsonb) - 'lyrics') || jsonb_strip_nulls(jsonb_build_object(
                       'youtubeViews', youtube_views,
                       'nicoViews', nico_views,
                       'isSelfCover', is_self_cover,
                       'hasLyrics', EXISTS (SELECT 1 FROM song_lyrics sl WHERE sl.song_id = songs.id),
                       'audioComputed', EXISTS (
                           SELECT 1 FROM song_features sf
                           WHERE sf.song_id = songs.id AND sf.audio_computed IS TRUE
                       ),
                       'chorusStartSeconds', (SELECT aa.chorus_start_seconds FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                       'chorusEndSeconds', (SELECT aa.chorus_end_seconds FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                       'chorusConfidence', (SELECT aa.chorus_confidence FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                       'bpm', (SELECT aa.bpm FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                       'bpmAlternative', (SELECT aa.bpm_alternative FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                       'bpmConfidence', (SELECT aa.bpm_confidence FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                       'musicalKey', (SELECT aa.musical_key FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                       'keyMode', (SELECT aa.key_mode FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                       'keyConfidence', (SELECT aa.key_confidence FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                       'audioInstruments', COALESCE((
                           SELECT jsonb_agg(jsonb_build_object('key', sai.instrument_key, 'score', sai.score) ORDER BY sai.rank)
                           FROM song_audio_instruments sai WHERE sai.song_id = songs.id AND sai.score >= 0.08
                       ), '[]'::jsonb),
                       'thumbUrl', COALESCE(raw_json->>'thumbUrl', raw_json->'pvs'->0->>'thumbUrl')
                   )))::text
            FROM songs
            WHERE id = ANY($1)", conn);
        cmd.Parameters.Add(new NpgsqlParameter { Value = ids, NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Integer });

        var result = new Dictionary<int, string>();
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            result[reader.GetInt32(0)] = reader.GetString(1);
        return result;
    }

    /// <summary>One card query reads at most this many songs.</summary>
    internal const int MaxCardIdsPerQuery = 100;

    /// <summary>
    /// Returns the compact playback/card payload needed after recommendation
    /// ranking. Large VocaDB-only fields are omitted and tags/artists are reduced
    /// to the fields consumed by the browser. Every requested song is read, in
    /// queries of <see cref="MaxCardIdsPerQuery"/> on one connection: Home's
    /// feed asks for up to three windows of cards at once. Public endpoints
    /// bound their own requests.
    /// </summary>
    public async Task<Dictionary<int, string>> GetSongsCardJsonByIdsAsync(
        IEnumerable<int> songIds,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var ids = songIds.Where(id => id > 0).Distinct().ToArray();
        if (ids.Length == 0) return [];

        await using var conn = await OpenAsync(cancellationToken);
        if (ids.Length <= MaxCardIdsPerQuery)
            return await GetSongsCardJsonByIdsAsync(conn, ids, cancellationToken);

        var cards = new Dictionary<int, string>(ids.Length);
        foreach (var chunk in ids.Chunk(MaxCardIdsPerQuery))
        {
            foreach (var (id, json) in await GetSongsCardJsonByIdsAsync(conn, chunk, cancellationToken))
                cards[id] = json;
        }
        return cards;
    }

    private static async Task<Dictionary<int, string>> GetSongsCardJsonByIdsAsync(
        NpgsqlConnection conn,
        IEnumerable<int> songIds,
        CancellationToken cancellationToken)
    {
        var ids = songIds.Where(id => id > 0).Distinct().Take(MaxCardIdsPerQuery).ToArray();
        if (ids.Length == 0) return [];
        await using var cmd = new NpgsqlCommand(@"
            SELECT s.id,
                   jsonb_strip_nulls(jsonb_build_object(
                       'id', s.id,
                       'name', COALESCE(s.raw_json->'name', to_jsonb(s.name)),
                       'defaultName', COALESCE(s.raw_json->'defaultName', to_jsonb(s.name)),
                       'defaultNameLanguage', COALESCE(s.raw_json->'defaultNameLanguage', '""Default""'::jsonb),
                       'artistString', to_jsonb(COALESCE(s.artist_string, '')),
                       'createDate', COALESCE(s.raw_json->'createDate', '""""'::jsonb),
                       'publishDate', COALESCE(s.raw_json->'publishDate', to_jsonb(s.publish_date)),
                       'favoritedTimes', COALESCE(to_jsonb(s.favorited_times), '0'::jsonb),
                       'lengthSeconds', COALESCE(to_jsonb(s.length_seconds), '0'::jsonb),
                       'ratingScore', COALESCE(s.raw_json->'ratingScore', '0'::jsonb),
                       'songType', COALESCE(s.raw_json->'songType', to_jsonb(COALESCE(s.song_type, 'Unspecified'))),
                       'status', COALESCE(s.raw_json->'status', '""Finished""'::jsonb),
                       'version', COALESCE(s.raw_json->'version', '0'::jsonb),
                       'originalVersionId', s.raw_json->'originalVersionId',
                       'pvServices', COALESCE(s.raw_json->'pvServices', '""""'::jsonb),
                       'youtubeViews', s.youtube_views,
                       'nicoViews', s.nico_views,
                       'isSelfCover', s.is_self_cover,
                       'hasLyrics', EXISTS (SELECT 1 FROM song_lyrics sl WHERE sl.song_id = s.id),
                       'audioComputed', EXISTS (
                           SELECT 1 FROM song_features sf
                           WHERE sf.song_id = s.id AND sf.audio_computed IS TRUE
                       ),
                       'chorusStartSeconds', (SELECT aa.chorus_start_seconds FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                       'chorusEndSeconds', (SELECT aa.chorus_end_seconds FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                       'chorusConfidence', (SELECT aa.chorus_confidence FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                       'bpm', (SELECT aa.bpm FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                       'bpmAlternative', (SELECT aa.bpm_alternative FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                       'bpmConfidence', (SELECT aa.bpm_confidence FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                       'musicalKey', (SELECT aa.musical_key FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                       'keyMode', (SELECT aa.key_mode FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                       'keyConfidence', (SELECT aa.key_confidence FROM song_audio_analysis aa WHERE aa.song_id = s.id),
                       'audioInstruments', COALESCE((
                           SELECT jsonb_agg(jsonb_build_object('key', sai.instrument_key, 'score', sai.score) ORDER BY sai.rank)
                           FROM song_audio_instruments sai WHERE sai.song_id = s.id AND sai.score >= 0.08
                       ), '[]'::jsonb),
                       'thumbUrl', COALESCE(s.raw_json->'thumbUrl', s.raw_json->'pvs'->0->'thumbUrl'),
                       'artists', COALESCE((
                           SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                               'id', credit->'id',
                               'name', credit->'name',
                               'roles', credit->'roles',
                               'effectiveRoles', credit->'effectiveRoles',
                               'categories', credit->'categories',
                               'isCustomName', credit->'isCustomName',
                               'isSupport', credit->'isSupport',
                               'artist', CASE
                                   WHEN jsonb_typeof(credit->'artist') = 'object' THEN
                                       jsonb_strip_nulls(jsonb_build_object(
                                           'id', credit->'artist'->'id',
                                           'name', credit->'artist'->'name',
                                           'artistType', credit->'artist'->'artistType'
                                       ))
                                   ELSE NULL
                               END
                           )))
                           FROM jsonb_array_elements(
                               CASE WHEN jsonb_typeof(s.raw_json->'artists') = 'array'
                                   THEN s.raw_json->'artists' ELSE '[]'::jsonb END
                           ) credit
                       ), '[]'::jsonb),
                       'pvs', COALESCE((
                           SELECT jsonb_agg(pv - 'description')
                           FROM jsonb_array_elements(
                               CASE WHEN jsonb_typeof(s.raw_json->'pvs') = 'array'
                                   THEN s.raw_json->'pvs' ELSE '[]'::jsonb END
                           ) pv
                       ), '[]'::jsonb),
                       'tags', COALESCE((
                           SELECT jsonb_agg(jsonb_build_object(
                               'tag', jsonb_build_object('name', tag_entry->'tag'->'name')
                           ))
                           FROM jsonb_array_elements(
                               CASE WHEN jsonb_typeof(s.raw_json->'tags') = 'array'
                                   THEN s.raw_json->'tags' ELSE '[]'::jsonb END
                           ) tag_entry
                           WHERE tag_entry->'tag'->>'name' IS NOT NULL
                       ), '[]'::jsonb)
                   ))::text
            FROM songs s
            WHERE s.id = ANY($1)", conn);
        cmd.Parameters.Add(new NpgsqlParameter { Value = ids, NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Integer });

        var result = new Dictionary<int, string>();
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            result[reader.GetInt32(0)] = reader.GetString(1);
        return result;
    }

    // ---- 楽曲情報 -------------------------------------------------

    /// <summary>
    /// Rechecks browser-local history and playlist IDs against the authoritative
    /// discovery policy. Missing quality rows deliberately fail closed.
    /// </summary>
    public async Task<Dictionary<int, bool>> GetDiscoveryEligibilityBySongIdsAsync(
        IEnumerable<int> songIds,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var ids = songIds
            .Where(id => id > 0)
            .Distinct()
            .Take(500)
            .ToArray();
        if (ids.Length == 0) return [];

        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand(@"
            SELECT requested.song_id,
                   COALESCE(quality.discovery_eligible, FALSE) AS discovery_eligible
            FROM unnest($1::integer[]) WITH ORDINALITY AS requested(song_id, ordinal)
            LEFT JOIN song_discovery_quality quality
              ON quality.song_id = requested.song_id
            ORDER BY requested.ordinal", conn);
        cmd.Parameters.Add(new NpgsqlParameter
        {
            Value = ids,
            NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Integer,
        });

        var result = new Dictionary<int, bool>(ids.Length);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            result[reader.GetInt32(0)] = reader.GetBoolean(1);
        return result;
    }

    /// <summary>
    /// The songs of a list kept for up to a day that may still be shown: a song excluded by hand
    /// after the list was made is left out. One lookup, about 7 ms for 500 songs on the SBC.
    /// </summary>
    internal async Task<List<T>> KeepDiscoveryEligibleAsync<T>(
        IReadOnlyList<T> items,
        Func<T, int> songId,
        CancellationToken cancellationToken)
    {
        var eligibility = await GetDiscoveryEligibilityBySongIdsAsync(items.Select(songId), cancellationToken);
        return items.Where(item => eligibility.GetValueOrDefault(songId(item))).ToList();
    }

    public async Task<Dictionary<int, ExternalViewCounts>> GetExternalViewCountsAsync(
        IEnumerable<int> songIds,
        CancellationToken cancellationToken)
    {
        var ids = songIds.Distinct().ToArray();
        if (ids.Length == 0) return [];

        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand(@"
            SELECT id, youtube_views, nico_views
            FROM songs
            WHERE id = ANY($1)", conn);
        cmd.Parameters.AddWithValue(ids);

        var result = new Dictionary<int, ExternalViewCounts>(ids.Length);
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            result[reader.GetInt32(0)] = new ExternalViewCounts(
                reader.IsDBNull(1) ? 0 : reader.GetInt64(1),
                reader.IsDBNull(2) ? 0 : reader.GetInt64(2));
        }
        return result;
    }

    public async Task<SongInfo?> GetSongInfoAsync(
        int songId,
        CancellationToken cancellationToken)
    {
        var infos = await GetSongInfoBatchAsync([songId], cancellationToken);
        return infos.FirstOrDefault();
    }

    public async Task<SongInfo[]> GetSongInfoBatchAsync(
        IEnumerable<int> songIds,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var ids = songIds.Distinct().ToArray();
        if (ids.Length == 0) return [];
        var publicationGeneration =
            await GetRecommendationPublicationGenerationAsync(cancellationToken);

        var result = new List<SongInfo>(ids.Length);
        var missingIds = new List<int>(ids.Length);
        foreach (var id in ids)
        {
            var cacheKey = RecommendationCacheKey(publicationGeneration, $"song:{id}");
            if (_objectCache.TryGetValue(cacheKey, out SongInfo? cached) && cached is not null)
                result.Add(cached);
            else
                missingIds.Add(id);
        }

        if (missingIds.Count == 0)
            return [.. result];

        // OFFSET 0 keeps each EXISTS a per-row index probe. Without it the planner
        // may pick the hashed form for a large batch and read every vocalist
        // credit (about a million rows), which took a 2,000-song batch from
        // 0.23 s to 1.0 s on production.
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand($@"
            SELECT s.id, s.name, s.artist_string, s.length_seconds,
                   s.song_type, s.favorited_times,
                   sf.state_cluster,
                   ARRAY(
                       SELECT artist_id FROM song_artists
                       WHERE song_id = s.id AND is_producer = TRUE
                       ORDER BY artist_id
                   ) AS producer_ids,
                   ARRAY(
                       SELECT artist_id FROM song_artists
                       WHERE song_id = s.id AND is_vocalist = TRUE
                       ORDER BY artist_id
                   ) AS vocalist_ids,
                   s.youtube_views, s.nico_views, s.publish_date,
                   ARRAY(
                       SELECT st.tag_id
                       FROM song_tags st
                       JOIN tags t ON t.id = st.tag_id
                       WHERE st.song_id = s.id
                         AND COALESCE(t.category, '') <> 'Vocalists'
                       ORDER BY st.tag_id
                   ) AS related_tag_ids,
                   ARRAY(
                       SELECT album_link.album_id
                       FROM song_album_links album_link
                       WHERE album_link.song_id = s.id
                       ORDER BY album_link.ordinal
                   ) AS album_ids,
                   EXISTS (
                       SELECT 1 FROM song_artists sa
                       JOIN artists a ON a.id = sa.artist_id
                       WHERE sa.song_id = s.id
                         AND sa.is_vocalist = TRUE
                         AND a.artist_type IN ({VoiceSynthArtistTypesSql})
                       OFFSET 0
                   ) AS has_core_voice_synth,
                   EXISTS (
                       SELECT 1 FROM pvs p
                       WHERE p.song_id = s.id AND p.disabled = FALSE
                       OFFSET 0
                   ) AS has_playable_pv,
                   COALESCE(q.discovery_eligible, FALSE) AS discovery_eligible
                   ,COALESCE(q.quality_score, 0.5)::double precision AS quality_score
                           ,sf.audio_computed IS TRUE AS has_audio_features
                           ,EXISTS (
                               SELECT 1 FROM pvs original_pv
                               WHERE original_pv.song_id = s.id
                                 AND original_pv.disabled = FALSE
                                 AND original_pv.pv_type = 'Original'
                               OFFSET 0
                           ) AS has_original_pv,
                           s.original_version_id
            FROM songs s
            LEFT JOIN song_features sf ON sf.song_id = s.id
            LEFT JOIN song_discovery_quality q ON q.song_id = s.id
            WHERE s.id = ANY($1)", conn);
        cmd.Parameters.AddWithValue(missingIds.ToArray());

        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            var info = new SongInfo(
                Id:             reader.GetInt32(0),
                Name:           reader.GetString(1),
                ArtistString:   reader.IsDBNull(2) ? "" : reader.GetString(2),
                LengthSeconds:  reader.IsDBNull(3) ? 0 : reader.GetInt32(3),
                SongType:       reader.IsDBNull(4) ? "" : reader.GetString(4),
                FavoritedTimes: reader.IsDBNull(5) ? 0 : reader.GetInt32(5),
                StateCluster:   reader.IsDBNull(6) ? -1 : reader.GetInt32(6),
                ProducerIds:    reader.IsDBNull(7) ? [] : (int[])reader.GetValue(7),
                VocalistIds:    reader.IsDBNull(8) ? [] : (int[])reader.GetValue(8),
                YoutubeViews:   reader.IsDBNull(9) ? 0 : reader.GetInt64(9),
                NicoViews:      reader.IsDBNull(10) ? 0 : reader.GetInt64(10),
                PublishDate:    reader.IsDBNull(11) ? null : reader.GetDateTime(11),
                RelatedTagIds:  reader.IsDBNull(12) ? [] : (int[])reader.GetValue(12),
                AlbumIds:       reader.IsDBNull(13) ? [] : (int[])reader.GetValue(13),
                HasCoreVoiceSynthVocalist: !reader.IsDBNull(14) && reader.GetBoolean(14),
                HasPlayablePv:  !reader.IsDBNull(15) && reader.GetBoolean(15),
                DiscoveryEligible: !reader.IsDBNull(16) && reader.GetBoolean(16),
                QualityScore: reader.IsDBNull(17) ? 0.5 : reader.GetDouble(17),
                HasAudioFeatures: !reader.IsDBNull(18) && reader.GetBoolean(18),
                HasOriginalPv: !reader.IsDBNull(19) && reader.GetBoolean(19),
                OriginalVersionId: reader.IsDBNull(20) ? null : reader.GetInt32(20)
            );

            _objectCache.Set(
                RecommendationCacheKey(publicationGeneration, $"song:{info.Id}"),
                info,
                TimeSpan.FromMinutes(30),
                EstimateSongInfoBytes(info));
            result.Add(info);
        }

        return [.. result];
    }
}
