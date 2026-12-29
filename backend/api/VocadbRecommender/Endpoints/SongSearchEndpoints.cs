using System.Diagnostics;
using System.Globalization;
using VocadbRecommender.Services;

/// <summary>Song rankings, song search and tag search.</summary>
internal static class SongSearchEndpoints
{
    private const int MaxSearchStart = 100_000;
    private const int MaxSearchResults = 200;
    private const int MaxSearchQueryLength = 200;
    private const int MaxSearchArtistIds = 100;
    private const int MaxSearchArtistGroups = 20;

    public static IEndpointRouteBuilder MapSongSearchEndpoints(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/api/songs/trending", GetTrendingAsync);
        endpoints.MapGet("/api/songs/search", SearchSongsAsync);
        endpoints.MapGet("/api/search/tags", SearchTagsAsync);
        return endpoints;
    }

    // GET /api/songs/trending?days=30&start=0&maxResults=24
    private static async Task<IResult> GetTrendingAsync(
        int? days,
        int? start,
        int? maxResults,
        string? mode,
        string? ranking,
        int? seed,
        bool? debug,
        long? minYoutubeViews,
        long? minNicoViews,
        string? excludeSongTypes,
        DbService db,
        HttpContext httpContext,
        CancellationToken cancellationToken)
    {
        if (minYoutubeViews is < 0 || minNicoViews is < 0)
            return Results.BadRequest(new { error = "view thresholds must be non-negative" });
        if (start is < 0 or > MaxSearchStart)
            return Results.BadRequest(new { error = "start must be between 0 and 100000" });
        if (maxResults is < 1 or > 100)
            return Results.BadRequest(new { error = "maxResults must be between 1 and 100" });
        if (excludeSongTypes is { Length: > 16_384 })
            return Results.BadRequest(new { error = "song type filters are too long" });

        var excludedTypes = ParseCsv(excludeSongTypes);
        if (excludedTypes.Count > 20)
            return Results.BadRequest(new { error = "song type filters are too large" });
        if (excludedTypes.Any(type => !SearchVocabulary.SongTypes.Contains(type)))
            return Results.BadRequest(new { error = "unknown song type" });

        var itemsJson = await db.GetTrendingSongsJsonAsync(
            days ?? 30,
            start ?? 0,
            maxResults ?? 24,
            mode,
            ranking,
            seed ?? 0,
            debug ?? false,
            minYoutubeViews,
            minNicoViews,
            excludedTypes,
            cancellationToken: cancellationToken);
        var json = $$"""
        {
          "items": {{itemsJson}},
          "totalCount": 0
        }
        """;

        EdgeCache.MarkPublic(httpContext);
        return Results.Content(json, "application/json");
    }

    // GET /api/songs/search?query=...&artistIds=1,2&anyArtistIds=3,4&artistIdGroups=5,6|7,8&songTypes=Original&sort=YoutubeViews&order=desc&start=0&maxResults=24&voiceSynthOnly=true&discoveryOnly=true
    private static async Task<IResult> SearchSongsAsync(
        string? query,
        string? lyricsQuery,
        string? artistIds,
        string? anyArtistIds,
        string? artistIdGroups,
        string? exactVocalistIds,
        string? artistRole,
        string? songTypes,
        string sort,
        string order,
        int? start,
        int? maxResults,
        long? publishYearFrom,
        long? publishYearTo,
        long? lengthMinSeconds,
        long? lengthMaxSeconds,
        string? pvService,
        string? audioComputed,
        double? bpmFrom,
        double? bpmTo,
        string? instrumentKeys,
        string? instrumentMatchMode,
        long? minYoutubeViews,
        long? minNicoViews,
        long? maxYoutubeViews,
        long? maxNicoViews,
        int? minFavoritedTimes,
        int? maxFavoritedTimes,
        string? tagIds,
        string? tagMatchMode,
        int? creditArtistId,
        string? creditArtistRole,
        int? randomSeed,
        bool? onlyWithPVs,
        string? excludeSongTypes,
        bool? voiceSynthOnly,
        bool? discoveryOnly,
        bool? selfCover,
        bool? chorusOnly,
        bool? compact,
        bool? includeTotal,
        HttpContext http,
        DbService db,
        CancellationToken cancellationToken)
    {
        var requestStopwatch = Stopwatch.StartNew();
        const long maxPublishYear = 5_874_896;
        const long maxLengthSeconds = int.MaxValue;
        const int maxFilterStringLength = 16_384;
        if (query is { Length: > MaxSearchQueryLength })
            return Results.BadRequest(new { error = "query is too long" });
        if (lyricsQuery is { Length: > MaxSearchQueryLength })
            return Results.BadRequest(new { error = "lyricsQuery is too long" });
        if (artistIds is { Length: > maxFilterStringLength }
            || anyArtistIds is { Length: > maxFilterStringLength }
            || artistIdGroups is { Length: > maxFilterStringLength }
            || exactVocalistIds is { Length: > maxFilterStringLength }
            || songTypes is { Length: > maxFilterStringLength }
            || tagIds is { Length: > maxFilterStringLength }
            || instrumentKeys is { Length: > maxFilterStringLength }
            || excludeSongTypes is { Length: > maxFilterStringLength })
            return Results.BadRequest(new { error = "search filters are too long" });
        if (start is < 0 or > MaxSearchStart)
            return Results.BadRequest(new { error = "start must be between 0 and 100000" });
        if (maxResults is < 1 or > MaxSearchResults)
            return Results.BadRequest(new { error = "maxResults must be between 1 and 200" });
        if (publishYearFrom is < 1 or > maxPublishYear || publishYearTo is < 1 or > maxPublishYear)
            return Results.BadRequest(new { error = "publish year must be between 1 and 5874896" });
        if (lengthMinSeconds is < 0 or > maxLengthSeconds || lengthMaxSeconds is < 0 or > maxLengthSeconds)
            return Results.BadRequest(new { error = "length seconds must be between 0 and 2147483647" });
        if (publishYearFrom.HasValue && publishYearTo.HasValue && publishYearFrom > publishYearTo)
            return Results.BadRequest(new { error = "publish year range is invalid" });
        if (lengthMinSeconds.HasValue && lengthMaxSeconds.HasValue && lengthMinSeconds > lengthMaxSeconds)
            return Results.BadRequest(new { error = "length range is invalid" });
        if (bpmFrom.HasValue && !double.IsFinite(bpmFrom.Value)
            || bpmTo.HasValue && !double.IsFinite(bpmTo.Value)
            || bpmFrom is < 20 or > 400
            || bpmTo is < 20 or > 400)
            return Results.BadRequest(new { error = "BPM must be between 20 and 400" });
        if (bpmFrom.HasValue && bpmTo.HasValue && bpmFrom > bpmTo)
            return Results.BadRequest(new { error = "BPM range is invalid" });
        if (minYoutubeViews is < 0 || minNicoViews is < 0 || maxYoutubeViews is < 0 || maxNicoViews is < 0)
            return Results.BadRequest(new { error = "view thresholds must be non-negative" });
        if (minFavoritedTimes is < 0 || maxFavoritedTimes is < 0)
            return Results.BadRequest(new { error = "favorite thresholds must be non-negative" });
        if (minYoutubeViews.HasValue && maxYoutubeViews.HasValue && minYoutubeViews > maxYoutubeViews
            || minNicoViews.HasValue && maxNicoViews.HasValue && minNicoViews > maxNicoViews
            || minFavoritedTimes.HasValue && maxFavoritedTimes.HasValue && minFavoritedTimes > maxFavoritedTimes)
            return Results.BadRequest(new { error = "numeric range is invalid" });
        if (creditArtistId is <= 0)
            return Results.BadRequest(new { error = "credit artist id must be positive" });

        if (!TryParseIntegerList(artistIds, out var aIds))
            return Results.BadRequest(new { error = "artistIds must be comma-separated integers" });
        if (!TryParseIntegerList(anyArtistIds, out var anyAIds))
            return Results.BadRequest(new { error = "anyArtistIds must be comma-separated integers" });
        if (!TryParseIntegerGroups(artistIdGroups, out var aIdGroups))
            return Results.BadRequest(new { error = "artistIdGroups must contain pipe-separated integer lists" });
        if (!TryParseIntegerList(exactVocalistIds, out var exactVIds))
            return Results.BadRequest(new { error = "exactVocalistIds must be comma-separated integers" });
        if (!TryParseIntegerList(tagIds, out var parsedTagIds))
            return Results.BadRequest(new { error = "tagIds must be comma-separated integers" });
        if (aIds.Count > MaxSearchArtistIds || anyAIds.Count > MaxSearchArtistIds || exactVIds.Count > MaxSearchArtistIds)
            return Results.BadRequest(new { error = "artist id filters are too large" });
        if (aIdGroups.Count > MaxSearchArtistGroups || aIdGroups.Any(group => group.Count > MaxSearchArtistIds))
            return Results.BadRequest(new { error = "artist id groups are too large" });
        if (parsedTagIds.Count > 20 || parsedTagIds.Any(id => id <= 0))
            return Results.BadRequest(new { error = "tag filters are invalid or too large" });
        var normalizedTagMatchMode = string.Equals(tagMatchMode, "any", StringComparison.OrdinalIgnoreCase) ? "any" : "all";
        var parsedInstrumentKeys = ParseCsv(instrumentKeys);
        if (parsedInstrumentKeys.Count > 12)
            return Results.BadRequest(new { error = "too many instrument filters" });
        if (parsedInstrumentKeys.Any(key => !SearchVocabulary.InstrumentKeys.Contains(key)))
            return Results.BadRequest(new { error = "unknown instrument key" });
        var normalizedInstrumentMatchMode = string.Equals(instrumentMatchMode, "any", StringComparison.OrdinalIgnoreCase) ? "any" : "all";

        if (!string.IsNullOrWhiteSpace(artistRole) && !SearchVocabulary.ArtistRoles.Contains(artistRole))
            return Results.BadRequest(new { error = "unknown artist role" });
        if (!string.IsNullOrWhiteSpace(creditArtistRole) && !SearchVocabulary.ArtistRoles.Contains(creditArtistRole))
            return Results.BadRequest(new { error = "unknown credit artist role" });

        var sTypes = ParseCsv(songTypes);
        var excludedTypes = ParseCsv(excludeSongTypes);
        if (sTypes.Count > 20 || excludedTypes.Count > 20)
            return Results.BadRequest(new { error = "song type filters are too large" });
        if (sTypes.Any(type => !SearchVocabulary.SongTypes.Contains(type)) || excludedTypes.Any(type => !SearchVocabulary.SongTypes.Contains(type)))
            return Results.BadRequest(new { error = "unknown song type" });

        var execution = await db.SearchSongsAsync(
            SongSearchRequest.Create(
                query: query,
                artistIds: aIds,
                anyArtistIds: anyAIds,
                artistIdGroups: aIdGroups,
                artistRole: artistRole,
                songTypes: sTypes,
                sort: sort,
                order: order ?? "desc",
                start: start ?? 0,
                maxResults: maxResults ?? 24,
                publishYearFrom: (int?)publishYearFrom,
                publishYearTo: (int?)publishYearTo,
                lengthMinSeconds: (int?)lengthMinSeconds,
                lengthMaxSeconds: (int?)lengthMaxSeconds,
                pvService: pvService,
                audioComputed: audioComputed,
                bpmFrom: bpmFrom,
                bpmTo: bpmTo,
                instrumentKeys: parsedInstrumentKeys,
                instrumentMatchMode: normalizedInstrumentMatchMode,
                minYoutubeViews: minYoutubeViews,
                minNicoViews: minNicoViews,
                onlyWithPVs: onlyWithPVs ?? false,
                excludedSongTypes: excludedTypes,
                voiceSynthOnly: voiceSynthOnly ?? false,
                discoveryOnly: discoveryOnly ?? false,
                maxYoutubeViews: maxYoutubeViews,
                maxNicoViews: maxNicoViews,
                minFavoritedTimes: minFavoritedTimes,
                maxFavoritedTimes: maxFavoritedTimes,
                tagIds: parsedTagIds,
                tagMatchMode: normalizedTagMatchMode,
                creditArtistId: creditArtistId,
                creditArtistRole: creditArtistRole,
                randomSeed: randomSeed ?? 0,
                exactVocalistIds: exactVIds,
                lyricsQuery: lyricsQuery,
                selfCoverOnly: selfCover ?? false,
                chorusOnly: chorusOnly ?? false,
                compactCards: compact ?? false,
                includeTotal: includeTotal ?? true),
            forceRefresh: false,
            cancellationToken);
        requestStopwatch.Stop();
        static string Duration(long milliseconds) => milliseconds.ToString(CultureInfo.InvariantCulture);
        http.Response.Headers["Server-Timing"] =
            $"db-open;dur={Duration(execution.ConnectionMs)}, " +
            $"db-count;dur={Duration(execution.CountMs)}, " +
            $"db-data;dur={Duration(execution.DataMs)}, " +
            $"api-total;dur={Duration(requestStopwatch.ElapsedMilliseconds)}";
        http.Response.Headers["X-Diva-Search-Cache"] = execution.CacheHit ? "hit" : "miss";
        http.Response.Headers["Timing-Allow-Origin"] = "*";
        EdgeCache.MarkPublic(http);

        var totalCountJson = execution.TotalCount == SongSearchExecution.NotCounted
            ? "null"
            : execution.TotalCount.ToString(CultureInfo.InvariantCulture);
        // itemsJsonは文字列としてのJSON配列 "[{...}, {...}]" なので、
        // Content() を使ってそのまま application/json で返す
        var json = $$"""
        {
          "items": {{execution.ItemsJson}},
          "totalCount": {{totalCountJson}}
        }
        """;

        return Results.Content(json, "application/json");
    }

    private static async Task<IResult> SearchTagsAsync(
        string? query,
        int? maxResults,
        DbService db,
        CancellationToken cancellationToken)
    {
        var normalized = query?.Trim() ?? string.Empty;
        if (normalized.Length is < 1 or > 100) return Results.BadRequest(new { error = "query length must be between 1 and 100" });
        var take = Math.Clamp(maxResults ?? 12, 1, 30);
        return Results.Ok(new { items = await db.SearchTagsAsync(normalized, take, cancellationToken) });
    }

    private static List<string> ParseCsv(string? value) => string.IsNullOrWhiteSpace(value)
        ? []
        : value.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();

    private static bool TryParseIntegerList(string? value, out List<int> result)
    {
        result = [];
        if (string.IsNullOrWhiteSpace(value)) return true;
        foreach (var item in ParseCsv(value))
        {
            if (!int.TryParse(item, out var parsed)) return false;
            result.Add(parsed);
        }
        return true;
    }

    private static bool TryParseIntegerGroups(string? value, out List<List<int>> result)
    {
        result = [];
        if (string.IsNullOrWhiteSpace(value)) return true;
        foreach (var group in value.Split('|', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            if (!TryParseIntegerList(group, out var parsed) || parsed.Count == 0) return false;
            result.Add(parsed);
        }
        return true;
    }
}
