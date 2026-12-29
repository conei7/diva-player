using Npgsql;
using NpgsqlTypes;
using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Options;

namespace VocadbRecommender.Services;

public sealed record SongSearchExecution(
    string ItemsJson,
    int TotalCount,
    long ConnectionMs,
    long CountMs,
    long DataMs,
    long TotalMs,
    bool CacheHit)
{
    /// <summary>TotalCount when the caller asked for items only and the count was skipped.</summary>
    public const int NotCounted = -1;
}

public sealed record SearchTagItem(int Id, string Name, string? Category, int SongCount);

internal sealed record CachedSearchCount(int Value);

/// <summary>Song and tag search.</summary>
public partial class DbService
{
    public Task<SongSearchExecution> SearchSongsAsync(
        SongSearchRequest request,
        bool forceRefresh,
        CancellationToken cancellationToken) =>
        _searchCache.GetOrCreateAsync(
            request.CacheKey,
            cacheLoadCancellationToken =>
                ExecuteSongSearchAsync(request, cacheLoadCancellationToken),
            forceRefresh,
            cancellationToken);

    internal static readonly TimeSpan SearchCountLifetime = TimeSpan.FromMinutes(5);

    internal static string SearchCountCacheKey(string whereClause, IReadOnlyList<object> paramValues)
    {
        var builder = new StringBuilder(whereClause);
        foreach (var value in paramValues)
        {
            builder.Append('\u001f').Append(value?.GetType().Name ?? "null").Append(':');
            if (value is System.Collections.IEnumerable items and not string)
            {
                foreach (var item in items)
                    builder.Append(Convert.ToString(item, CultureInfo.InvariantCulture)).Append('\u001e');
            }
            else
            {
                builder.Append(Convert.ToString(value, CultureInfo.InvariantCulture));
            }
        }
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(builder.ToString()));
        return "search-count:" + Convert.ToHexString(hash);
    }

    private async Task<SongSearchExecution> ExecuteSongSearchAsync(
        SongSearchRequest request,
        CancellationToken cacheLoadCancellationToken)
    {
        var totalStopwatch = Stopwatch.StartNew();
        var excludedSongTypes = request.ExcludedSongTypes;

        var connectionStopwatch = Stopwatch.StartNew();
        await using var conn = await OpenAsync(cacheLoadCancellationToken);
        connectionStopwatch.Stop();
        
        // --- 1. WHERE 句の構築 ---
        var conditions = new List<string>();
        var paramValues = new List<object>();
        int paramIndex = 1;

        if (!string.IsNullOrWhiteSpace(request.Query))
        {
            // Most of a one- or two-character search is ILIKE lower-casing three columns of
            // every song. Text without upper and lower case matches the same songs with LIKE.
            var like = HasOnlyCaselessCharacters(request.Query) ? "LIKE" : "ILIKE";
            conditions.Add($"(name {like} ${paramIndex} OR name_en {like} ${paramIndex} OR artist_string {like} ${paramIndex})");
            paramValues.Add(ContainsPattern(request.Query));
            paramIndex++;
        }

        if (request.SongTypes != null && request.SongTypes.Length > 0)
        {
            // Inclusion already rules out every other type. Apply exclusions to
            // the allowed values once instead of decompressing raw_json again
            // for every matching row in both the count and the page query.
            var allowedTypes = IncludedSongTypesAfterExclusions(request.SongTypes, excludedSongTypes);
            excludedSongTypes = null;
            var typeParams = new List<string>();
            foreach (var st in allowedTypes)
            {
                typeParams.Add($"${paramIndex}");
                paramValues.Add(st);
                paramIndex++;
            }
            conditions.Add(typeParams.Count == 0
                ? "FALSE"
                : $"COALESCE(NULLIF(raw_json->>'songType', ''), song_type, 'Unspecified') IN ({string.Join(", ", typeParams)})");
        }

        if (excludedSongTypes != null && excludedSongTypes.Length > 0)
        {
            var typeParams = new List<string>();
            foreach (var st in excludedSongTypes)
            {
                typeParams.Add($"${paramIndex}");
                paramValues.Add(st);
                paramIndex++;
            }
            conditions.Add($"COALESCE(NULLIF(raw_json->>'songType', ''), song_type, 'Unspecified') NOT IN ({string.Join(", ", typeParams)})");
        }

        if (request.ArtistIds != null && request.ArtistIds.Length > 0)
        {
            foreach (var aId in request.ArtistIds)
            {
                conditions.Add($"EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = songs.id AND sa.artist_id = ${paramIndex})");
                paramValues.Add(aId);
                paramIndex++;
            }
        }

        if (!string.IsNullOrWhiteSpace(request.LyricsQuery))
        {
            conditions.Add($@"EXISTS (
                SELECT 1 FROM song_lyrics sl
                WHERE sl.song_id = songs.id
                  AND (sl.search_text ILIKE ${paramIndex} OR ${paramIndex + 1} <% sl.search_text)
            )");
            paramValues.Add(ContainsPattern(request.LyricsQuery));
            paramValues.Add(request.LyricsQuery);
            paramIndex += 2;
        }

        if (request.SelfCoverOnly)
        {
            conditions.Add("songs.is_self_cover = TRUE");
        }

        if (request.ChorusOnly)
        {
            conditions.Add(@"EXISTS (
                SELECT 1 FROM song_audio_analysis chorus_analysis
                WHERE chorus_analysis.song_id = songs.id
                  AND chorus_analysis.chorus_start_seconds IS NOT NULL
                  AND chorus_analysis.chorus_confidence >= 0.18
            )");
        }

        if (!string.IsNullOrWhiteSpace(request.ArtistRole))
        {
            conditions.Add($"EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = songs.id AND sa.roles @> ARRAY[${paramIndex}]::text[])");
            paramValues.Add(request.ArtistRole);
            paramIndex++;
        }

        if (request.AnyArtistIds != null && request.AnyArtistIds.Length > 0)
        {
            conditions.Add($"EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = songs.id AND sa.artist_id = ANY(${paramIndex}))");
            paramValues.Add(request.AnyArtistIds.Distinct().ToArray());
            paramIndex++;
        }

        if (request.ArtistIdGroups != null)
        {
            foreach (var artistIdGroup in request.ArtistIdGroups.Where(group => group.Length > 0))
            {
                conditions.Add($"EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = songs.id AND sa.artist_id = ANY(${paramIndex}))");
                paramValues.Add(artistIdGroup.Distinct().ToArray());
                paramIndex++;
            }
        }

        if (request.ExactVocalistIds != null && request.ExactVocalistIds.Length > 0)
        {
            conditions.Add($"NOT EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = songs.id AND sa.is_vocalist AND (sa.artist_id IS NULL OR NOT (sa.artist_id = ANY(${paramIndex}))))");
            paramValues.Add(request.ExactVocalistIds.Distinct().ToArray());
            paramIndex++;
        }

        if (request.PublishYearFrom.HasValue)
        {
            conditions.Add($"publish_date >= make_date(${paramIndex}, 1, 1)");
            paramValues.Add(request.PublishYearFrom.Value);
            paramIndex++;
        }

        if (request.PublishYearTo.HasValue)
        {
            conditions.Add($"publish_date < make_date(${paramIndex} + 1, 1, 1)");
            paramValues.Add(request.PublishYearTo.Value);
            paramIndex++;
        }

        if (request.LengthMinSeconds.HasValue)
        {
            conditions.Add($"length_seconds >= ${paramIndex}");
            paramValues.Add(request.LengthMinSeconds.Value);
            paramIndex++;
        }

        if (request.LengthMaxSeconds.HasValue)
        {
            conditions.Add($"length_seconds <= ${paramIndex}");
            paramValues.Add(request.LengthMaxSeconds.Value);
            paramIndex++;
        }

        if (request.MinYoutubeViews is > 0)
        {
            conditions.Add($"youtube_views >= ${paramIndex}");
            paramValues.Add(request.MinYoutubeViews.Value);
            paramIndex++;
        }

        if (request.MinNicoViews is > 0)
        {
            conditions.Add($"nico_views >= ${paramIndex}");
            paramValues.Add(request.MinNicoViews.Value);
            paramIndex++;
        }

        if (request.MaxYoutubeViews.HasValue)
        {
            conditions.Add($"youtube_views <= ${paramIndex}");
            paramValues.Add(request.MaxYoutubeViews.Value);
            paramIndex++;
        }

        if (request.MaxNicoViews.HasValue)
        {
            conditions.Add($"nico_views <= ${paramIndex}");
            paramValues.Add(request.MaxNicoViews.Value);
            paramIndex++;
        }

        if (request.MinFavoritedTimes.HasValue)
        {
            conditions.Add($"favorited_times >= ${paramIndex}");
            paramValues.Add(request.MinFavoritedTimes.Value);
            paramIndex++;
        }

        if (request.MaxFavoritedTimes.HasValue)
        {
            conditions.Add($"favorited_times <= ${paramIndex}");
            paramValues.Add(request.MaxFavoritedTimes.Value);
            paramIndex++;
        }

        if (request.TagIds is { Length: > 0 })
        {
            if (request.TagMatchMode == "any")
            {
                conditions.Add($"EXISTS (SELECT 1 FROM song_tags st WHERE st.song_id = songs.id AND st.tag_id = ANY(${paramIndex}))");
                paramValues.Add(request.TagIds.Distinct().ToArray());
                paramIndex++;
            }
            else
            {
                foreach (var tagId in request.TagIds.Distinct())
                {
                    conditions.Add($"EXISTS (SELECT 1 FROM song_tags st WHERE st.song_id = songs.id AND st.tag_id = ${paramIndex})");
                    paramValues.Add(tagId);
                    paramIndex++;
                }
            }
        }

        if (request.CreditArtistId.HasValue)
        {
            var roleCondition = string.IsNullOrWhiteSpace(request.CreditArtistRole)
                ? string.Empty
                : $" AND sa.roles @> ARRAY[${paramIndex + 1}]::text[]";
            conditions.Add($"EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = songs.id AND sa.artist_id = ${paramIndex}{roleCondition})");
            paramValues.Add(request.CreditArtistId.Value);
            paramIndex++;
            if (!string.IsNullOrWhiteSpace(request.CreditArtistRole))
            {
                paramValues.Add(request.CreditArtistRole);
                paramIndex++;
            }
        }

        if (request.OnlyWithPVs)
        {
            conditions.Add("EXISTS (SELECT 1 FROM pvs p WHERE p.song_id = songs.id AND p.disabled = FALSE)");
        }

        if (request.VoiceSynthOnly)
        {
            conditions.Add($"EXISTS (SELECT 1 FROM song_artists sa JOIN artists a ON a.id = sa.artist_id WHERE sa.song_id = songs.id AND sa.is_vocalist = TRUE AND a.artist_type IN ({VoiceSynthArtistTypesSql}))");
        }

        if (request.DiscoveryOnly)
        {
            conditions.Add("EXISTS (SELECT 1 FROM song_discovery_quality dq WHERE dq.song_id = songs.id AND dq.discovery_eligible = TRUE)");
        }

        if (!string.IsNullOrWhiteSpace(request.PvService) && request.PvService != "any")
        {
            if (request.PvService == "youtube")
            {
                conditions.Add("EXISTS (SELECT 1 FROM pvs p WHERE p.song_id = songs.id AND p.disabled = FALSE AND p.service = 'Youtube')");
            }
            else if (request.PvService == "niconico")
            {
                conditions.Add("EXISTS (SELECT 1 FROM pvs p WHERE p.song_id = songs.id AND p.disabled = FALSE AND p.service = 'NicoNicoDouga')");
            }
            else if (request.PvService == "both")
            {
                conditions.Add("EXISTS (SELECT 1 FROM pvs p WHERE p.song_id = songs.id AND p.disabled = FALSE AND p.service = 'Youtube')");
                conditions.Add("EXISTS (SELECT 1 FROM pvs p WHERE p.song_id = songs.id AND p.disabled = FALSE AND p.service = 'NicoNicoDouga')");
            }
        }

        if (!string.IsNullOrWhiteSpace(request.AudioComputed) && request.AudioComputed != "any")
        {
            if (request.AudioComputed == "yes")
            {
                conditions.Add("EXISTS (SELECT 1 FROM song_features sf WHERE sf.song_id = songs.id AND sf.audio_computed IS TRUE)");
            }
            else if (request.AudioComputed == "no")
            {
                conditions.Add("NOT EXISTS (SELECT 1 FROM song_features sf WHERE sf.song_id = songs.id AND sf.audio_computed IS TRUE)");
            }
        }

        if (request.BpmFrom.HasValue || request.BpmTo.HasValue)
        {
            var primaryRange = new List<string>();
            var alternativeRange = new List<string>();
            if (request.BpmFrom.HasValue)
            {
                primaryRange.Add($"aa.bpm >= ${paramIndex}");
                alternativeRange.Add($"aa.bpm_alternative >= ${paramIndex}");
                paramValues.Add(request.BpmFrom.Value);
                paramIndex++;
            }
            if (request.BpmTo.HasValue)
            {
                primaryRange.Add($"aa.bpm <= ${paramIndex}");
                alternativeRange.Add($"aa.bpm_alternative <= ${paramIndex}");
                paramValues.Add(request.BpmTo.Value);
                paramIndex++;
            }
            var tempoRange = $"(({string.Join(" AND ", primaryRange)}) OR ({string.Join(" AND ", alternativeRange)}))";
            conditions.Add($"EXISTS (SELECT 1 FROM song_audio_analysis aa WHERE aa.song_id = songs.id AND aa.bpm_confidence >= 0.35 AND {tempoRange})");
        }

        if (request.InstrumentKeys is { Length: > 0 })
        {
            if (request.InstrumentMatchMode == "any")
            {
                conditions.Add($"EXISTS (SELECT 1 FROM song_audio_instruments sai WHERE sai.song_id = songs.id AND sai.instrument_key = ANY(${paramIndex}) AND sai.score >= 0.08)");
                paramValues.Add(request.InstrumentKeys.Distinct().ToArray());
                paramIndex++;
            }
            else
            {
                foreach (var instrumentKey in request.InstrumentKeys.Distinct())
                {
                    conditions.Add($"EXISTS (SELECT 1 FROM song_audio_instruments sai WHERE sai.song_id = songs.id AND sai.instrument_key = ${paramIndex} AND sai.score >= 0.08)");
                    paramValues.Add(instrumentKey);
                    paramIndex++;
                }
            }
        }

        string whereClause = conditions.Count > 0 ? "WHERE " + string.Join(" AND ", conditions) : "";
        bool hasFilter = conditions.Count > 0;

        // --- 2. ORDER BY 句の構築 ---
        var viewWeightProfile = request.Sort == "TotalViews"
            ? await LoadViewWeightProfileAsync(conn, cacheLoadCancellationToken)
            : null;
        string orderBy = request.Sort switch
        {
            "YoutubeViews" => "youtube_views",
            "NicoViews" => "nico_views",
            "TotalViews" => WeightedViewsSql("youtube_views", "nico_views", viewWeightProfile),
            "FavoritedTimes" => "favorited_times",
            "RatingScore" => "rating_score",
            "PublishDate" => "publish_date",
            "AdditionDate" => "id",
            "Name" => "name",
            "Random" => $"hashint4(id # {request.RandomSeed})",
            _ => "favorited_times"
        };
        string orderDir = (request.Order.ToLower() == "asc") ? "ASC" : "DESC";
        // 同じ値の曲の順番がページごとに変わると、続きの読み込みで曲が重複・欠落する。
        // idで順番を固定する（先頭の列は検索用indexの定義のままなので、indexの順に読める）。
        string orderByClause = $"ORDER BY {orderBy} {orderDir} NULLS LAST, id DESC";

        // --- 3. Total Count (フィルターなしは推定値で高速化) ---
        var countStopwatch = Stopwatch.StartNew();
        int totalCount;
        if (!request.IncludeTotal)
        {
            // Home shelves read only the items. On the discovery catalogue the COUNT is
            // most of a cold request (0.8-1.3 s on the SBC), so it is skipped for them.
            totalCount = SongSearchExecution.NotCounted;
        }
        else if (!hasFilter)
        {
            await using var estCmd = new NpgsqlCommand(
                "SELECT COALESCE(reltuples, 0)::int FROM pg_class WHERE relname = 'songs'", conn);
            totalCount = Convert.ToInt32(await estCmd.ExecuteScalarAsync(cacheLoadCancellationToken) ?? 0);
            if (totalCount == 0) totalCount = 1; // 推定値0の場合は1にして処理続行
        }
        else
        {
            // Every page of the same filter repeats this COUNT, and on the full
            // catalogue it costs most of the request. The total only drives
            // paging, so a few minutes of staleness is acceptable.
            var countCacheKey = SearchCountCacheKey(whereClause, paramValues);
            if (_objectCache.TryGetValue(countCacheKey, out CachedSearchCount? cachedCount) && cachedCount is not null)
            {
                totalCount = cachedCount.Value;
            }
            else
            {
                string countSql = $"SELECT COUNT(*) FROM songs {whereClause}";
                await using var countCmd = new NpgsqlCommand(countSql, conn);
                foreach (var v in paramValues) countCmd.Parameters.AddWithValue(v);
                totalCount = Convert.ToInt32(await countCmd.ExecuteScalarAsync(cacheLoadCancellationToken) ?? 0);
                _objectCache.Set(countCacheKey, new CachedSearchCount(totalCount), SearchCountLifetime, sizeof(int));
            }
            if (totalCount == 0)
            {
                countStopwatch.Stop();
                return new SongSearchExecution(
                    "[]",
                    0,
                    connectionStopwatch.ElapsedMilliseconds,
                    countStopwatch.ElapsedMilliseconds,
                    0,
                    totalStopwatch.ElapsedMilliseconds,
                    false);
            }
        }
        countStopwatch.Stop();

        // --- 4. データ取得 (行単位で読み取り、C#側でJSON配列構築) ---
        var dataStopwatch = Stopwatch.StartNew();
        string dataSql = request.CompactCards
            ? $@"SELECT id FROM songs {whereClause} {orderByClause} OFFSET ${paramIndex} LIMIT ${paramIndex + 1}"
            : $@"
            SELECT (raw_json - 'lyrics') || jsonb_strip_nulls(jsonb_build_object(
                'youtubeViews', youtube_views,
                'nicoViews', nico_views,
                'isSelfCover', is_self_cover,
                'hasLyrics', EXISTS (SELECT 1 FROM song_lyrics sl WHERE sl.song_id = songs.id),
                'audioComputed', EXISTS (
                    SELECT 1 FROM song_features sf
                    WHERE sf.song_id = songs.id AND sf.audio_computed IS TRUE
                ),
                'bpm', (SELECT aa.bpm FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                'bpmAlternative', (SELECT aa.bpm_alternative FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                'bpmConfidence', (SELECT aa.bpm_confidence FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                'musicalKey', (SELECT aa.musical_key FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                'keyMode', (SELECT aa.key_mode FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                'keyConfidence', (SELECT aa.key_confidence FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                'chorusStartSeconds', (SELECT aa.chorus_start_seconds FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                'chorusEndSeconds', (SELECT aa.chorus_end_seconds FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                'chorusConfidence', (SELECT aa.chorus_confidence FROM song_audio_analysis aa WHERE aa.song_id = songs.id),
                'audioInstruments', COALESCE((
                    SELECT jsonb_agg(
                        jsonb_build_object('key', sai.instrument_key, 'score', sai.score)
                        ORDER BY sai.rank
                    )
                    FROM song_audio_instruments sai
                    WHERE sai.song_id = songs.id AND sai.score >= 0.08
                ), '[]'::jsonb),
                'thumbUrl', COALESCE(raw_json->>'thumbUrl', raw_json->'pvs'->0->>'thumbUrl')
            ))
            FROM songs
            {whereClause}
            {orderByClause}
            OFFSET ${paramIndex} LIMIT ${paramIndex + 1}";

        await using var dataCmd = new NpgsqlCommand(dataSql, conn);
        foreach (var v in paramValues) dataCmd.Parameters.AddWithValue(v);
        dataCmd.Parameters.AddWithValue(request.Start);
        dataCmd.Parameters.AddWithValue(request.MaxResults);

        string itemsJson;
        if (request.CompactCards)
        {
            var orderedIds = new List<int>();
            await using (var reader = await dataCmd.ExecuteReaderAsync(cacheLoadCancellationToken))
            {
                while (await reader.ReadAsync(cacheLoadCancellationToken))
                    orderedIds.Add(reader.GetInt32(0));
            }
            var cardsById = await GetSongsCardJsonByIdsAsync(conn, orderedIds, cacheLoadCancellationToken);
            var compactItems = orderedIds
                .Where(cardsById.ContainsKey)
                .Select(id => cardsById[id])
                .ToArray();
            itemsJson = compactItems.Length > 0 ? "[" + string.Join(",", compactItems) + "]" : "[]";
        }
        else
        {
            var items = new List<string>();
            await using var reader = await dataCmd.ExecuteReaderAsync(cacheLoadCancellationToken);
            while (await reader.ReadAsync(cacheLoadCancellationToken))
                items.Add(reader.GetString(0));
            itemsJson = items.Count > 0 ? "[" + string.Join(",", items) + "]" : "[]";
        }
        dataStopwatch.Stop();
        return new SongSearchExecution(
            itemsJson,
            totalCount,
            connectionStopwatch.ElapsedMilliseconds,
            countStopwatch.ElapsedMilliseconds,
            dataStopwatch.ElapsedMilliseconds,
            totalStopwatch.ElapsedMilliseconds,
            false);
    }

    /// <summary>A LIKE pattern for text that contains <paramref name="text"/> as it was typed.</summary>
    internal static string ContainsPattern(string text) =>
        "%" + text.Replace(@"\", @"\\").Replace("%", @"\%").Replace("_", @"\_") + "%";

    /// <summary>
    /// Whether every character is listed here as one without upper and lower case.
    /// Anything not listed, such as full-width letters and Roman numerals, needs ILIKE.
    /// </summary>
    internal static bool HasOnlyCaselessCharacters(string text) =>
        text.All(character => character is
            ' '
            or (>= '0' and <= '9')
            or '\u3005' // 々
            or (>= '\u3041' and <= '\u309F') // hiragana
            or (>= '\u30A0' and <= '\u30FF') // katakana and ー
            or (>= '\uFF66' and <= '\uFF9F') // half-width katakana
            or (>= '\u3400' and <= '\u4DBF') // kanji
            or (>= '\u4E00' and <= '\u9FFF')
            or (>= '\uF900' and <= '\uFAFF')
            or (>= '\uAC00' and <= '\uD7A3')); // hangul

    internal static IReadOnlyList<string> IncludedSongTypesAfterExclusions(
        IReadOnlyList<string> included, IReadOnlyList<string>? excluded) =>
        excluded is { Count: > 0 }
            ? included.Except(excluded, StringComparer.Ordinal).ToArray()
            : included;

    public async Task<IReadOnlyList<SearchTagItem>> SearchTagsAsync(
        string query,
        int maxResults,
        CancellationToken cancellationToken)
    {
        await using var conn = await OpenAsync(cancellationToken);
        await using var cmd = new NpgsqlCommand(@"
            SELECT t.id, t.name, t.category, COUNT(st.song_id)::int AS song_count
            FROM tags t
            JOIN song_tags st ON st.tag_id = t.id
            WHERE t.name ILIKE $1
            GROUP BY t.id, t.name, t.category
            ORDER BY similarity(lower(t.name), lower($2)) DESC, song_count DESC, t.name
            LIMIT $3", conn);
        cmd.Parameters.AddWithValue(ContainsPattern(query));
        cmd.Parameters.AddWithValue(query);
        cmd.Parameters.AddWithValue(maxResults);
        var items = new List<SearchTagItem>();
        await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            items.Add(new SearchTagItem(reader.GetInt32(0), reader.GetString(1), reader.IsDBNull(2) ? null : reader.GetString(2), reader.GetInt32(3)));
        return items;
    }
}
