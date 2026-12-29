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
        string? query,
        List<int>? artistIds,
        List<int>? anyArtistIds,
        List<List<int>>? artistIdGroups,
        string? artistRole,
        List<string>? songTypes,
        string sort,
        string order,
        int start,
        int maxResults,
        int? publishYearFrom = null,
        int? publishYearTo = null,
        int? lengthMinSeconds = null,
        int? lengthMaxSeconds = null,
        string? pvService = null,
        string? audioComputed = null,
        double? bpmFrom = null,
        double? bpmTo = null,
        List<string>? instrumentKeys = null,
        string instrumentMatchMode = "all",
        long? minYoutubeViews = null,
        long? minNicoViews = null,
        bool onlyWithPVs = false,
        List<string>? excludedSongTypes = null,
        bool voiceSynthOnly = false,
        bool discoveryOnly = false,
        long? maxYoutubeViews = null,
        long? maxNicoViews = null,
        int? minFavoritedTimes = null,
        int? maxFavoritedTimes = null,
        List<int>? tagIds = null,
        string tagMatchMode = "all",
        int? creditArtistId = null,
        string? creditArtistRole = null,
        int randomSeed = 0,
        List<int>? exactVocalistIds = null,
        string? lyricsQuery = null,
        bool selfCoverOnly = false,
        bool chorusOnly = false,
        bool compactCards = false,
        bool includeTotal = true,
        bool forceRefresh = false,
        CancellationToken cancellationToken = default)
    {
        var request = SongSearchRequest.Create(
            query,
            artistIds,
            anyArtistIds,
            artistIdGroups,
            artistRole,
            songTypes,
            sort,
            order,
            start,
            maxResults,
            publishYearFrom,
            publishYearTo,
            lengthMinSeconds,
            lengthMaxSeconds,
            pvService,
            audioComputed,
            bpmFrom,
            bpmTo,
            instrumentKeys,
            instrumentMatchMode,
            minYoutubeViews,
            minNicoViews,
            onlyWithPVs,
            excludedSongTypes,
            voiceSynthOnly,
            discoveryOnly,
            maxYoutubeViews,
            maxNicoViews,
            minFavoritedTimes,
            maxFavoritedTimes,
            tagIds,
            tagMatchMode,
            creditArtistId,
            creditArtistRole,
            randomSeed,
            exactVocalistIds,
            lyricsQuery,
            selfCoverOnly,
            chorusOnly,
            compactCards,
            includeTotal);
        return SearchSongsAsync(request, forceRefresh, cancellationToken);
    }

    internal Task<SongSearchExecution> SearchSongsAsync(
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
        var query = request.Query;
        IReadOnlyList<int>? artistIds = request.ArtistIds;
        IReadOnlyList<int>? anyArtistIds = request.AnyArtistIds;
        IReadOnlyList<IReadOnlyList<int>>? artistIdGroups = request.ArtistIdGroups;
        var artistRole = request.ArtistRole;
        IReadOnlyList<string>? songTypes = request.SongTypes;
        var sort = request.Sort;
        var order = request.Order;
        var start = request.Start;
        var maxResults = request.MaxResults;
        var publishYearFrom = request.PublishYearFrom;
        var publishYearTo = request.PublishYearTo;
        var lengthMinSeconds = request.LengthMinSeconds;
        var lengthMaxSeconds = request.LengthMaxSeconds;
        var pvService = request.PvService;
        var audioComputed = request.AudioComputed;
        var bpmFrom = request.BpmFrom;
        var bpmTo = request.BpmTo;
        IReadOnlyList<string>? instrumentKeys = request.InstrumentKeys;
        var instrumentMatchMode = request.InstrumentMatchMode;
        var minYoutubeViews = request.MinYoutubeViews;
        var minNicoViews = request.MinNicoViews;
        var onlyWithPVs = request.OnlyWithPVs;
        IReadOnlyList<string>? excludedSongTypes = request.ExcludedSongTypes;
        var voiceSynthOnly = request.VoiceSynthOnly;
        var discoveryOnly = request.DiscoveryOnly;
        var maxYoutubeViews = request.MaxYoutubeViews;
        var maxNicoViews = request.MaxNicoViews;
        var minFavoritedTimes = request.MinFavoritedTimes;
        var maxFavoritedTimes = request.MaxFavoritedTimes;
        IReadOnlyList<int>? tagIds = request.TagIds;
        var tagMatchMode = request.TagMatchMode;
        var creditArtistId = request.CreditArtistId;
        var creditArtistRole = request.CreditArtistRole;
        var randomSeed = request.RandomSeed;
        IReadOnlyList<int>? exactVocalistIds = request.ExactVocalistIds;
        var normalizedLyricsQuery = request.LyricsQuery;
        var selfCoverOnly = request.SelfCoverOnly;
        var chorusOnly = request.ChorusOnly;

        var connectionStopwatch = Stopwatch.StartNew();
        await using var conn = await OpenAsync(cacheLoadCancellationToken);
        connectionStopwatch.Stop();
        
        // --- 1. WHERE 句の構築 ---
        var conditions = new List<string>();
        var paramValues = new List<object>();
        int paramIndex = 1;

        if (!string.IsNullOrWhiteSpace(query))
        {
            // Most of a one- or two-character search is ILIKE lower-casing three columns of
            // every song. Text without upper and lower case matches the same songs with LIKE.
            var like = HasOnlyCaselessCharacters(query) ? "LIKE" : "ILIKE";
            conditions.Add($"(name {like} ${paramIndex} OR name_en {like} ${paramIndex} OR artist_string {like} ${paramIndex})");
            paramValues.Add(ContainsPattern(query));
            paramIndex++;
        }

        if (songTypes != null && songTypes.Count > 0)
        {
            // Inclusion already rules out every other type. Apply exclusions to
            // the allowed values once instead of decompressing raw_json again
            // for every matching row in both the count and the page query.
            var allowedTypes = IncludedSongTypesAfterExclusions(songTypes, excludedSongTypes);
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

        if (excludedSongTypes != null && excludedSongTypes.Count > 0)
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

        if (artistIds != null && artistIds.Count > 0)
        {
            foreach (var aId in artistIds)
            {
                conditions.Add($"EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = songs.id AND sa.artist_id = ${paramIndex})");
                paramValues.Add(aId);
                paramIndex++;
            }
        }

        if (!string.IsNullOrWhiteSpace(normalizedLyricsQuery))
        {
            conditions.Add($@"EXISTS (
                SELECT 1 FROM song_lyrics sl
                WHERE sl.song_id = songs.id
                  AND (sl.search_text ILIKE ${paramIndex} OR ${paramIndex + 1} <% sl.search_text)
            )");
            paramValues.Add(ContainsPattern(normalizedLyricsQuery));
            paramValues.Add(normalizedLyricsQuery);
            paramIndex += 2;
        }

        if (selfCoverOnly)
        {
            conditions.Add("songs.is_self_cover = TRUE");
        }

        if (chorusOnly)
        {
            conditions.Add(@"EXISTS (
                SELECT 1 FROM song_audio_analysis chorus_analysis
                WHERE chorus_analysis.song_id = songs.id
                  AND chorus_analysis.chorus_start_seconds IS NOT NULL
                  AND chorus_analysis.chorus_confidence >= 0.18
            )");
        }

        if (!string.IsNullOrWhiteSpace(artistRole))
        {
            conditions.Add($"EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = songs.id AND sa.roles @> ARRAY[${paramIndex}]::text[])");
            paramValues.Add(artistRole);
            paramIndex++;
        }

        if (anyArtistIds != null && anyArtistIds.Count > 0)
        {
            conditions.Add($"EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = songs.id AND sa.artist_id = ANY(${paramIndex}))");
            paramValues.Add(anyArtistIds.Distinct().ToArray());
            paramIndex++;
        }

        if (artistIdGroups != null)
        {
            foreach (var artistIdGroup in artistIdGroups.Where(group => group.Count > 0))
            {
                conditions.Add($"EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = songs.id AND sa.artist_id = ANY(${paramIndex}))");
                paramValues.Add(artistIdGroup.Distinct().ToArray());
                paramIndex++;
            }
        }

        if (exactVocalistIds != null && exactVocalistIds.Count > 0)
        {
            conditions.Add($"NOT EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = songs.id AND sa.is_vocalist AND (sa.artist_id IS NULL OR NOT (sa.artist_id = ANY(${paramIndex}))))");
            paramValues.Add(exactVocalistIds.Distinct().ToArray());
            paramIndex++;
        }

        if (publishYearFrom.HasValue)
        {
            conditions.Add($"publish_date >= make_date(${paramIndex}, 1, 1)");
            paramValues.Add(publishYearFrom.Value);
            paramIndex++;
        }

        if (publishYearTo.HasValue)
        {
            conditions.Add($"publish_date < make_date(${paramIndex} + 1, 1, 1)");
            paramValues.Add(publishYearTo.Value);
            paramIndex++;
        }

        if (lengthMinSeconds.HasValue)
        {
            conditions.Add($"length_seconds >= ${paramIndex}");
            paramValues.Add(lengthMinSeconds.Value);
            paramIndex++;
        }

        if (lengthMaxSeconds.HasValue)
        {
            conditions.Add($"length_seconds <= ${paramIndex}");
            paramValues.Add(lengthMaxSeconds.Value);
            paramIndex++;
        }

        if (minYoutubeViews is > 0)
        {
            conditions.Add($"youtube_views >= ${paramIndex}");
            paramValues.Add(minYoutubeViews.Value);
            paramIndex++;
        }

        if (minNicoViews is > 0)
        {
            conditions.Add($"nico_views >= ${paramIndex}");
            paramValues.Add(minNicoViews.Value);
            paramIndex++;
        }

        if (maxYoutubeViews.HasValue)
        {
            conditions.Add($"youtube_views <= ${paramIndex}");
            paramValues.Add(maxYoutubeViews.Value);
            paramIndex++;
        }

        if (maxNicoViews.HasValue)
        {
            conditions.Add($"nico_views <= ${paramIndex}");
            paramValues.Add(maxNicoViews.Value);
            paramIndex++;
        }

        if (minFavoritedTimes.HasValue)
        {
            conditions.Add($"favorited_times >= ${paramIndex}");
            paramValues.Add(minFavoritedTimes.Value);
            paramIndex++;
        }

        if (maxFavoritedTimes.HasValue)
        {
            conditions.Add($"favorited_times <= ${paramIndex}");
            paramValues.Add(maxFavoritedTimes.Value);
            paramIndex++;
        }

        if (tagIds is { Count: > 0 })
        {
            if (tagMatchMode == "any")
            {
                conditions.Add($"EXISTS (SELECT 1 FROM song_tags st WHERE st.song_id = songs.id AND st.tag_id = ANY(${paramIndex}))");
                paramValues.Add(tagIds.Distinct().ToArray());
                paramIndex++;
            }
            else
            {
                foreach (var tagId in tagIds.Distinct())
                {
                    conditions.Add($"EXISTS (SELECT 1 FROM song_tags st WHERE st.song_id = songs.id AND st.tag_id = ${paramIndex})");
                    paramValues.Add(tagId);
                    paramIndex++;
                }
            }
        }

        if (creditArtistId.HasValue)
        {
            var roleCondition = string.IsNullOrWhiteSpace(creditArtistRole)
                ? string.Empty
                : $" AND sa.roles @> ARRAY[${paramIndex + 1}]::text[]";
            conditions.Add($"EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = songs.id AND sa.artist_id = ${paramIndex}{roleCondition})");
            paramValues.Add(creditArtistId.Value);
            paramIndex++;
            if (!string.IsNullOrWhiteSpace(creditArtistRole))
            {
                paramValues.Add(creditArtistRole);
                paramIndex++;
            }
        }

        if (onlyWithPVs)
        {
            conditions.Add("EXISTS (SELECT 1 FROM pvs p WHERE p.song_id = songs.id AND p.disabled = FALSE)");
        }

        if (voiceSynthOnly)
        {
            conditions.Add($"EXISTS (SELECT 1 FROM song_artists sa JOIN artists a ON a.id = sa.artist_id WHERE sa.song_id = songs.id AND sa.is_vocalist = TRUE AND a.artist_type IN ({VoiceSynthArtistTypesSql}))");
        }

        if (discoveryOnly)
        {
            conditions.Add("EXISTS (SELECT 1 FROM song_discovery_quality dq WHERE dq.song_id = songs.id AND dq.discovery_eligible = TRUE)");
        }

        if (!string.IsNullOrWhiteSpace(pvService) && pvService != "any")
        {
            if (pvService == "youtube")
            {
                conditions.Add("EXISTS (SELECT 1 FROM pvs p WHERE p.song_id = songs.id AND p.disabled = FALSE AND p.service = 'Youtube')");
            }
            else if (pvService == "niconico")
            {
                conditions.Add("EXISTS (SELECT 1 FROM pvs p WHERE p.song_id = songs.id AND p.disabled = FALSE AND p.service = 'NicoNicoDouga')");
            }
            else if (pvService == "both")
            {
                conditions.Add("EXISTS (SELECT 1 FROM pvs p WHERE p.song_id = songs.id AND p.disabled = FALSE AND p.service = 'Youtube')");
                conditions.Add("EXISTS (SELECT 1 FROM pvs p WHERE p.song_id = songs.id AND p.disabled = FALSE AND p.service = 'NicoNicoDouga')");
            }
        }

        if (!string.IsNullOrWhiteSpace(audioComputed) && audioComputed != "any")
        {
            if (audioComputed == "yes")
            {
                conditions.Add("EXISTS (SELECT 1 FROM song_features sf WHERE sf.song_id = songs.id AND sf.audio_computed IS TRUE)");
            }
            else if (audioComputed == "no")
            {
                conditions.Add("NOT EXISTS (SELECT 1 FROM song_features sf WHERE sf.song_id = songs.id AND sf.audio_computed IS TRUE)");
            }
        }

        if (bpmFrom.HasValue || bpmTo.HasValue)
        {
            var primaryRange = new List<string>();
            var alternativeRange = new List<string>();
            if (bpmFrom.HasValue)
            {
                primaryRange.Add($"aa.bpm >= ${paramIndex}");
                alternativeRange.Add($"aa.bpm_alternative >= ${paramIndex}");
                paramValues.Add((float)bpmFrom.Value);
                paramIndex++;
            }
            if (bpmTo.HasValue)
            {
                primaryRange.Add($"aa.bpm <= ${paramIndex}");
                alternativeRange.Add($"aa.bpm_alternative <= ${paramIndex}");
                paramValues.Add((float)bpmTo.Value);
                paramIndex++;
            }
            var tempoRange = $"(({string.Join(" AND ", primaryRange)}) OR ({string.Join(" AND ", alternativeRange)}))";
            conditions.Add($"EXISTS (SELECT 1 FROM song_audio_analysis aa WHERE aa.song_id = songs.id AND aa.bpm_confidence >= 0.35 AND {tempoRange})");
        }

        if (instrumentKeys is { Count: > 0 })
        {
            if (instrumentMatchMode == "any")
            {
                conditions.Add($"EXISTS (SELECT 1 FROM song_audio_instruments sai WHERE sai.song_id = songs.id AND sai.instrument_key = ANY(${paramIndex}) AND sai.score >= 0.08)");
                paramValues.Add(instrumentKeys.Distinct().ToArray());
                paramIndex++;
            }
            else
            {
                foreach (var instrumentKey in instrumentKeys.Distinct())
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
        var viewWeightProfile = sort == "TotalViews"
            ? await LoadViewWeightProfileAsync(conn, cacheLoadCancellationToken)
            : null;
        string orderBy = sort switch
        {
            "YoutubeViews" => "youtube_views",
            "NicoViews" => "nico_views",
            "TotalViews" => WeightedViewsSql("youtube_views", "nico_views", viewWeightProfile),
            "FavoritedTimes" => "favorited_times",
            "RatingScore" => "rating_score",
            "PublishDate" => "publish_date",
            "AdditionDate" => "id",
            "Name" => "name",
            "Random" => $"hashint4(id # {randomSeed})",
            _ => "favorited_times"
        };
        string orderDir = (order.ToLower() == "asc") ? "ASC" : "DESC";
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
        dataCmd.Parameters.AddWithValue(start);
        dataCmd.Parameters.AddWithValue(maxResults);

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
