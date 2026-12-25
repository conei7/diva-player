using System.Text.Json;
using VocadbRecommender.Services;

internal static class SongReadEndpoints
{
    public static IEndpointRouteBuilder MapSongReadEndpoints(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/api/songs/batch", (
            string ids,
            DbService db,
            RecommendationResultCache results,
            HttpContext httpContext,
            CancellationToken cancellationToken) =>
            GetSongCardsByIdsAsync(ids, db, results, httpContext, cancellationToken));
        endpoints.MapGet("/api/songs/details", (
            string ids,
            DbService db,
            CancellationToken cancellationToken) =>
            GetSongsByIdsAsync(ids, db, compact: false, cancellationToken));
        endpoints.MapGet("/api/songs/discovery-eligibility", (
            string ids,
            DbService db,
            HttpContext httpContext,
            CancellationToken cancellationToken) =>
            GetDiscoveryEligibilityAsync(ids, db, httpContext, cancellationToken));
        endpoints.MapGet("/api/songs/views", GetExternalViewsAsync);
        endpoints.MapGet("/api/songs/{id}/history", GetViewHistoryAsync);
        endpoints.MapGet("/api/songs/search/close-spelling", GetCloseSpellingAsync);
        return endpoints;
    }

    /// <summary>
    /// Compact cards come from the shared card cache and are written as the stored
    /// JSON text, without parsing and re-serializing every card on the SBC.
    /// </summary>
    private static async Task<IResult> GetSongCardsByIdsAsync(
        string ids,
        DbService db,
        RecommendationResultCache results,
        HttpContext httpContext,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(ids))
            return Results.Ok(new { items = Array.Empty<object>() });

        var rawIds = ids.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (rawIds.Length > 100)
            return Results.BadRequest(new { error = "ids must contain at most 100 items" });

        var orderedIds = rawIds
            .Select(value => int.TryParse(value, out var id) ? id : 0)
            .Where(id => id > 0)
            .Distinct()
            .ToArray();
        if (orderedIds.Length == 0)
            return Results.Ok(new { items = Array.Empty<object>() });

        var timing = System.Diagnostics.Stopwatch.StartNew();
        var (cards, hits) = await results.GetSongCardJsonAsync(db, orderedIds, cancellationToken);
        ServerTiming.Append(httpContext, "cards", timing.Elapsed, $"{hits}/{orderedIds.Length} cached");
        EdgeCache.MarkPublic(httpContext);
        return Results.Text("{\"items\":[" + string.Join(',', cards) + "]}", "application/json");
    }

    /// <summary>What a text that found no song may have meant: a title, a name, or both.</summary>
    private static async Task<IResult> GetCloseSpellingAsync(
        string? query,
        DbService db,
        HttpContext httpContext,
        CancellationToken cancellationToken)
    {
        var text = query?.Trim() ?? string.Empty;
        if (text.Length is < 1 or > CloseSpelling.MaxLength || text.Contains('\0'))
            return Results.BadRequest(new { error = $"query must be 1 to {CloseSpelling.MaxLength} characters of text" });

        var timing = System.Diagnostics.Stopwatch.StartNew();
        var words = await db.FindCloseSpellingAsync(text, cancellationToken);
        ServerTiming.Append(httpContext, "spelling", timing.Elapsed);
        EdgeCache.MarkPublic(httpContext);
        return Results.Ok(new { words });
    }

    private static async Task<IResult> GetSongsByIdsAsync(
        string ids,
        DbService db,
        bool compact,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(ids))
            return Results.Ok(new { items = Array.Empty<object>() });

        var rawIds = ids.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (rawIds.Length > 100)
            return Results.BadRequest(new { error = "ids must contain at most 100 items" });

        var orderedIds = rawIds
            .Select(value => int.TryParse(value, out var id) ? id : 0)
            .Where(id => id > 0)
            .Distinct()
            .ToArray();
        if (orderedIds.Length == 0)
            return Results.Ok(new { items = Array.Empty<object>() });

        var songsById = compact
            ? await db.GetSongsCardJsonByIdsAsync(orderedIds, cancellationToken)
            : await db.GetSongsJsonByIdsAsync(orderedIds, cancellationToken);
        var items = orderedIds
            .Where(songsById.ContainsKey)
            .Select(id => JsonSerializer.Deserialize<JsonElement>(songsById[id]))
            .ToArray();
        return Results.Ok(new { items });
    }

    internal static async Task<IResult> GetDiscoveryEligibilityAsync(
        string ids,
        DbService db,
        HttpContext httpContext,
        CancellationToken cancellationToken)
    {
        httpContext.Response.Headers.CacheControl = "no-store";
        if (string.IsNullOrWhiteSpace(ids))
            return Results.Ok(new { items = Array.Empty<SongDiscoveryEligibilityItem>() });

        var rawIds = ids.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (rawIds.Length > 500)
            return Results.BadRequest(new { error = "ids must contain at most 500 items" });

        var orderedIds = rawIds
            .Select(value => int.TryParse(value, out var id) ? id : 0)
            .Where(id => id > 0)
            .Distinct()
            .ToArray();
        if (orderedIds.Length == 0)
            return Results.Ok(new { items = Array.Empty<SongDiscoveryEligibilityItem>() });

        var timing = System.Diagnostics.Stopwatch.StartNew();
        var eligibility = await db.GetDiscoveryEligibilityBySongIdsAsync(
            orderedIds,
            cancellationToken);
        ServerTiming.Append(httpContext, "db", timing.Elapsed);
        return Results.Ok(new
        {
            items = BuildDiscoveryEligibilityItems(orderedIds, eligibility),
        });
    }

    internal static SongDiscoveryEligibilityItem[] BuildDiscoveryEligibilityItems(
        IReadOnlyList<int> orderedIds,
        IReadOnlyDictionary<int, bool> eligibility) =>
        orderedIds
            .Select(id => new SongDiscoveryEligibilityItem(
                id,
                eligibility.GetValueOrDefault(id, false)))
            .ToArray();

    private static async Task<IResult> GetExternalViewsAsync(
        string ids,
        DbService db,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(ids))
            return Results.Ok(new Dictionary<int, object>());

        var rawIds = ids.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (rawIds.Length > 500)
            return Results.BadRequest(new { error = "ids must contain at most 500 items" });

        var idList = rawIds
            .Where(value => int.TryParse(value, out _))
            .Select(int.Parse)
            .Distinct()
            .ToList();
        if (idList.Count == 0)
            return Results.Ok(new Dictionary<int, object>());

        var viewCounts = await db.GetExternalViewCountsAsync(idList, cancellationToken);
        return Results.Ok(viewCounts.ToDictionary(entry => entry.Key, entry => new
        {
            youtubeViews = entry.Value.YoutubeViews,
            nicoViews = entry.Value.NicoViews,
        }));
    }

    private static async Task<IResult> GetViewHistoryAsync(
        int id,
        string? range,
        string? bucket,
        DbService db,
        CancellationToken cancellationToken)
    {
        if (!string.IsNullOrWhiteSpace(range))
        {
            var normalizedRange = range is "7d" or "30d" or "90d" or "all" ? range : "30d";
            var normalizedBucket = bucket is "day" or "week" or "month"
                ? bucket
                : normalizedRange switch
                {
                    "90d" => "week",
                    "all" => "month",
                    _ => "day",
                };
            return Results.Ok(await db.GetViewHistoryWindowAsync(
                id,
                normalizedRange,
                normalizedBucket,
                cancellationToken));
        }

        return Results.Ok(await db.GetViewHistoryAsync(id, cancellationToken));
    }
}

internal sealed record SongDiscoveryEligibilityItem(int SongId, bool DiscoveryEligible);
