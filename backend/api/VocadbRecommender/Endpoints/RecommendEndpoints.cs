using System.Diagnostics;
using System.Text.Json;
using VocadbRecommender.Services;

/// <summary>Songs to play next: ranked, related, sound-alike, multi-seed and Dig lists.</summary>
internal static class RecommendEndpoints
{
    public static IEndpointRouteBuilder MapRecommendEndpoints(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/api/recommend", GetRecommendationsAsync);
        endpoints.MapGet("/api/recommend/producer", GetSameProducerAsync);
        endpoints.MapGet("/api/recommend/similar", GetSimilarAsync);
        endpoints.MapGet("/api/recommend/metadata", GetRelatedAsync);
        endpoints.MapGet("/api/recommend/audio", GetAudioSimilarAsync);
        endpoints.MapPost("/api/recommend/multi", PostMultiSeedAsync);
        endpoints.MapPost("/api/recommend/dig", PostDigAsync);
        return endpoints;
    }

    private static async Task<IResult> GetRecommendationsAsync(
        int songId,
        int count,
        int? offset,
        double sessionProgress,
        RecommendService svc,
        DbService db,
        RecommendationResultCache results,
        HttpContext httpContext,
        bool? cards,
        CancellationToken cancellationToken)
    {
        if (PageError(count, offset) is { } pageError)
            return pageError;
        if (!double.IsFinite(sessionProgress) || sessionProgress is < 0 or > 1)
            return Results.BadRequest("sessionProgress must be between 0 and 1");

        int take = count;
        int skip = offset ?? 0;
        if (skip >= RecommendationWindow.MaxItems)
            return Results.Ok(new RecommendResponse([], null));

        var timing = Stopwatch.StartNew();
        var (result, hit) = await RecommendationWindow.GetAsync(
            svc, db, results, songId, sessionProgress, cancellationToken);
        ServerTiming.Append(httpContext, "recommend", timing.Elapsed, hit ? "hit" : "miss");
        EdgeCache.MarkPublic(httpContext);

        // offset 適用 (MMR is greedy, so every window is a prefix slice of the full ranking)
        var pagedItems = result.Items.Skip(skip).Take(take).ToList();
        if (cards == true)
        {
            var compactCards = await BuildTimedSongCardsAsync(
                db, results, pagedItems.Select(item => item.SongId), httpContext, cancellationToken);
            return Results.Ok(new { items = pagedItems, cards = compactCards, error = result.Error });
        }
        return Results.Ok(new RecommendResponse(pagedItems, result.Error));
    }

    // GET /api/recommend/producer?songId={id}&count={n}&offset={0}
    // 同一プロデューサーの楽曲をDBから取得
    private static async Task<IResult> GetSameProducerAsync(
        int songId,
        int count,
        int? offset,
        DbService db,
        RecommendationResultCache results,
        bool? cards,
        CancellationToken cancellationToken)
    {
        if (PageError(count, offset) is { } pageError)
            return pageError;

        int skip = offset ?? 0;
        var songs = await db.GetSongsByProducerAsync(
            songId,
            count + skip,
            cancellationToken);
        var paged = songs
            .Skip(skip)
            .Take(count)
            .Select(song => new
            {
                songId = song.SongId,
                name = song.Name,
                artistString = song.ArtistString,
            })
            .ToList();

        if (cards == true)
        {
            var compactCards = await BuildCompactSongCardsAsync(
                db,
                results,
                paged.Select(item => item.songId),
                cancellationToken);
            return Results.Ok(new { items = paged, cards = compactCards });
        }
        return Results.Ok(new { items = paged });
    }

    // GET /api/recommend/similar?songId={id}&count={n}&offset={0}
    // Qdrant ハイブリッドベクトルによる純粋な音響類似検索
    private static async Task<IResult> GetSimilarAsync(
        int songId,
        int count,
        int? offset,
        QdrantService qdrant,
        DbService db,
        RecommendationResultCache results,
        HttpContext httpContext,
        bool? cards,
        CancellationToken cancellationToken)
    {
        if (PageError(count, offset) is { } pageError)
            return pageError;

        int skip = offset ?? 0;
        var timing = Stopwatch.StartNew();
        var (similar, hit) = await HybridSimilarity.GetAsync(qdrant, db, results, songId, cancellationToken);
        ServerTiming.Append(httpContext, "similar", timing.Elapsed, hit ? "hit" : "miss");

        if (similar.Count == 0)
            return Results.Ok(new { items = Array.Empty<object>() });

        var items = similar.Skip(skip).Take(count).ToList();
        return await OkWithCardsAsync(
            items, item => item.songId, cards, db, results, httpContext, cancellationToken);
    }

    // GET /api/recommend/metadata?songId={id}&count={n}&offset={0}
    // メタデータベクトルのみによる類似検索 (関連曲タブ)
    private static async Task<IResult> GetRelatedAsync(
        int songId,
        int count,
        int? offset,
        QdrantService qdrant,
        DbService db,
        RecommendationResultCache resultCache,
        HttpContext httpContext,
        bool? cards,
        CancellationToken cancellationToken)
    {
        if (PageError(count, offset) is { } pageError)
            return pageError;

        int skip = offset ?? 0;
        var timing = Stopwatch.StartNew();
        var (candidates, hit) = await MetadataRelatedCandidates.GetAsync(
            qdrant,
            db,
            resultCache,
            songId,
            cancellationToken);
        ServerTiming.Append(httpContext, "metadata-candidates", timing.Elapsed, hit ? "hit" : "miss");
        EdgeCache.MarkPublic(httpContext);
        if (candidates.Candidates.Length == 0)
            return Results.Ok(new { items = Array.Empty<object>() });

        // Both reads come from the song cache that gathering the candidates filled.
        timing.Restart();
        var seed = await db.GetSongInfoAsync(songId, cancellationToken);
        if (seed is null)
            return Results.Ok(new { items = Array.Empty<object>() });
        var infos = await db.GetSongInfoBatchAsync(
            candidates.Candidates.Select(candidate => candidate.SongId),
            cancellationToken);
        var infoMap = infos.ToDictionary(i => i.Id);
        // The gathering is kept for a day: a song excluded meanwhile is left out here.
        var results = candidates.Candidates
            .Where(candidate => infoMap.TryGetValue(candidate.SongId, out var info) && DiscoveryEligibility.IsEligible(info))
            .ToList();
        var versionRelatedIds = candidates.VersionRelatedIds;

        var versionResults = results.Where(result => versionRelatedIds.Contains(result.SongId));
        var otherResults = results.Where(result => !versionRelatedIds.Contains(result.SongId));
        var resultLimit = count + skip;
        var rankedVersions = MetadataRelationshipRanking.RerankRelated(
            versionResults,
            seed,
            infos,
            Math.Min(versionRelatedIds.Length, resultLimit));
        var rankedOther = MetadataRelationshipRanking.RerankRelated(
            otherResults,
            seed,
            infos,
            Math.Max(0, resultLimit - rankedVersions.Count));
        // Explicit original/version matches lead the list; metadata matches fill only
        // the remaining slots. Both groups keep a stable order across offset pages.
        results = rankedVersions.Concat(rankedOther).ToList();

        results = results.Skip(skip).Take(count).ToList();

        var items = results
            .Where(r => infoMap.ContainsKey(r.SongId))
            .Select(r => new
            {
                songId = r.SongId,
                name   = infoMap[r.SongId].Name,
                artist = infoMap[r.SongId].ArtistString,
                score  = r.Score,
                producerIds = infoMap[r.SongId].ProducerIds,
                vocalistIds = infoMap[r.SongId].VocalistIds,
                youtubeViews = infoMap[r.SongId].YoutubeViews,
                nicoViews = infoMap[r.SongId].NicoViews,
                relatedEvidence = GetRelatedEvidence(seed, infoMap[r.SongId]),
            })
            .ToList();
        ServerTiming.Append(httpContext, "metadata-rank", timing.Elapsed);

        return await OkWithCardsAsync(
            items, item => item.songId, cards, db, resultCache, httpContext, cancellationToken);
    }

    // GET /api/recommend/audio?songId={id}&count={n}&offset={0}
    // 音響ベクトルのみによる類似検索 (deep dig タブ)
    private static async Task<IResult> GetAudioSimilarAsync(
        int songId,
        int count,
        int? offset,
        QdrantService qdrant,
        DbService db,
        RecommendationResultCache results,
        HttpContext httpContext,
        bool? cards,
        CancellationToken cancellationToken)
    {
        if (PageError(count, offset) is { } pageError)
            return pageError;

        int skip = offset ?? 0;
        var timing = Stopwatch.StartNew();
        var (eligible, hit) = await AudioSimilarity.GetAsync(qdrant, db, results, songId, cancellationToken);
        ServerTiming.Append(httpContext, "audio", timing.Elapsed, hit ? "hit" : "miss");
        EdgeCache.MarkPublic(httpContext);

        if (eligible.Count == 0)
            return Results.Ok(new { items = Array.Empty<object>() });

        var items = eligible.Skip(skip).Take(count).ToList();
        return await OkWithCardsAsync(
            items, item => item.songId, cards, db, results, httpContext, cancellationToken);
    }

    private static async Task<IResult> PostMultiSeedAsync(
        MultiRecommendRequest request,
        RecommendService svc,
        DbService db,
        RecommendationResultCache results,
        CancellationToken cancellationToken)
    {
        if (request.Seeds is null || request.Seeds.Count is < 1 or > 8)
            return Results.BadRequest("seeds must contain between 1 and 8 items");
        if (request.Count is < 1 or > 100)
            return Results.BadRequest("count must be between 1 and 100");
        if (!double.IsFinite(request.SessionProgress) || request.SessionProgress is < 0 or > 1)
            return Results.BadRequest("sessionProgress must be between 0 and 1");
        if (request.Offset is < 0 or > 10_000)
            return Results.BadRequest("offset must be between 0 and 10000");
        if (request.ExcludeSongIds?.Count > 500)
            return Results.BadRequest("excludeSongIds must contain at most 500 items");

        var seeds = request.Seeds
            .Where(seed => seed.SongId > 0 && double.IsFinite(seed.Weight) && seed.Weight > 0)
            .Select(seed => new RecommendSeed(seed.SongId, seed.Weight))
            .ToList();
        var excluded = request.ExcludeSongIds?.Where(id => id > 0).ToHashSet() ?? [];
        // Each seed reuses the cached 500-item ranking that /api/recommend serves;
        // its first N items equal a ranking computed for N. Seeds are not noted
        // for warming so history seeds do not add background work.
        var result = await RecommendService.RecommendFromSeedsAsync(
            seeds,
            request.Count,
            async (seedSongId, perSeedCount, token) =>
            {
                var (window, _) = await RecommendationWindow.GetAsync(
                    svc, db, results, seedSongId, request.SessionProgress, token, noteSeed: false);
                return window with { Items = window.Items.Take(perSeedCount).ToList() };
            },
            cancellationToken,
            excluded,
            request.Offset);
        return Results.Ok(result);
    }

    private static async Task<IResult> PostDigAsync(
        DigRecommendRequest request,
        DigDiscoveryService dig,
        DbService db,
        CancellationToken cancellationToken)
    {
        if (request.Seeds is { Count: > 24 })
            return Results.BadRequest("seeds must contain at most 24 items");
        if (request.FavoriteProducerIds is { Count: > 20 })
            return Results.BadRequest("favoriteProducerIds must contain at most 20 items");
        if (PageError(request.Count, request.Offset) is { } pageError)
            return pageError;
        if (request.ExcludeSongIds?.Count > 500)
            return Results.BadRequest("excludeSongIds must contain at most 500 items");
        if (request.MinYoutubeViews < 0 || request.MinNicoViews < 0)
            return Results.BadRequest("view thresholds must be non-negative");
        if (request.ExcludedSongTypes?.Count > 20 || request.VocalistFilters?.Count > 50)
            return Results.BadRequest("global filters are too large");
        if (request.VocalistFilters?.Any(filter => filter.Id <= 0) == true)
            return Results.BadRequest("vocalist ids must be positive");
        if (request.VocalistMatchMode is not ("Any" or "All" or "Exact"))
            return Results.BadRequest("unknown vocalist match mode");

        var excluded = request.ExcludeSongIds?.Where(id => id > 0).ToHashSet() ?? [];
        var validSeeds = (request.Seeds ?? [])
            .Where(seed => seed.SongId > 0 && double.IsFinite(seed.Weight) && seed.Weight > 0)
            .GroupBy(seed => seed.SongId)
            .Select(group => new RecommendSeed(group.Key, Math.Min(1.0, group.Max(seed => seed.Weight))))
            .ToList();
        var excludedSongTypes = (request.ExcludedSongTypes ?? [])
            .Where(SearchVocabulary.SongTypes.Contains)
            .ToHashSet(StringComparer.Ordinal);
        var vocalistFilters = request.VocalistFilters ?? [];
        var vocalistGroups = request.VocalistMatchMode == "Any"
            ? (vocalistFilters.Count > 0 ? new[] { vocalistFilters.Select(filter => filter.Id).Distinct().ToArray() } : [])
            : vocalistFilters
                .GroupBy(filter => string.IsNullOrWhiteSpace(filter.VariantGroup) ? $"id:{filter.Id}" : $"group:{filter.VariantGroup}")
                .Select(group => group.Select(filter => filter.Id).Distinct().ToArray())
                .ToArray();
        var globalFilters = new DigGlobalFilterSettings(
            request.MinYoutubeViews,
            request.MinNicoViews,
            excludedSongTypes,
            vocalistGroups,
            request.VocalistMatchMode);
        // FavoriteProducerIds remains accepted for wire compatibility with older
        // clients, but Dig deliberately uses no producer/catalog candidate source.
        var discovery = await dig.DiscoverAsync(
            validSeeds,
            excluded,
            request.GenerationSeed,
            request.Count,
            request.Offset,
            cancellationToken,
            globalFilters);
        var orderedIds = discovery.SongIds;
        var songsById = await db.GetSongsJsonByIdsAsync(orderedIds, cancellationToken);
        var items = orderedIds
            .Where(songsById.ContainsKey)
            .Select(id => JsonSerializer.Deserialize<JsonElement>(songsById[id]))
            .ToArray();
        return Results.Ok(new { items, totalCount = discovery.TotalCount });
    }

    /// <summary>The 400 response for a page out of range, or null. The count is checked first.</summary>
    private static IResult? PageError(int count, int? offset)
    {
        if (count is < 1 or > 100)
            return Results.BadRequest("count must be between 1 and 100");
        if (offset is < 0 or > 10_000)
            return Results.BadRequest("offset must be between 0 and 10000");
        return null;
    }

    /// <summary>The items of a page, with their song cards when the request asks for them.</summary>
    private static async Task<IResult> OkWithCardsAsync<T>(
        List<T> items,
        Func<T, int> songId,
        bool? cards,
        DbService db,
        RecommendationResultCache results,
        HttpContext httpContext,
        CancellationToken cancellationToken)
    {
        if (cards != true)
            return Results.Ok(new { items });

        var compactCards = await BuildTimedSongCardsAsync(
            db, results, items.Select(songId), httpContext, cancellationToken);
        return Results.Ok(new { items, cards = compactCards });
    }

    private static async Task<JsonElement[]> BuildTimedSongCardsAsync(
        DbService db,
        RecommendationResultCache results,
        IEnumerable<int> songIds,
        HttpContext httpContext,
        CancellationToken cancellationToken)
    {
        var timing = Stopwatch.StartNew();
        var compactCards = await BuildCompactSongCardsAsync(db, results, songIds, cancellationToken);
        ServerTiming.Append(httpContext, "cards", timing.Elapsed);
        return compactCards;
    }

    private static async Task<JsonElement[]> BuildCompactSongCardsAsync(
        DbService db,
        RecommendationResultCache results,
        IEnumerable<int> songIds,
        CancellationToken cancellationToken)
    {
        var orderedIds = songIds.Where(id => id > 0).Distinct().ToArray();
        if (orderedIds.Length == 0) return [];
        var (cards, _) = await results.GetSongCardJsonAsync(db, orderedIds, cancellationToken);
        return cards.Select(json => JsonSerializer.Deserialize<JsonElement>(json)).ToArray();
    }

    private static string[] GetRelatedEvidence(SongInfo seed, SongInfo candidate)
    {
        var evidence = new List<string>(4);
        if (MetadataRelationshipRanking.IsVersionRelated(seed, candidate))
            evidence.Add("originalVersion");
        if (seed.AlbumIds.Intersect(candidate.AlbumIds).Any())
            evidence.Add("album");
        if (seed.ProducerIds.Intersect(candidate.ProducerIds).Any())
            evidence.Add("producer");
        if (seed.RelatedTagIds.Intersect(candidate.RelatedTagIds).Any())
            evidence.Add("tag");
        return evidence.ToArray();
    }
}

public record MultiRecommendRequest(
    List<MultiRecommendSeed>? Seeds,
    int Count = 60,
    double SessionProgress = 0,
    List<int>? ExcludeSongIds = null,
    int Offset = 0
);

public record MultiRecommendSeed(int SongId, double Weight);

public record DigRecommendRequest(
    List<MultiRecommendSeed>? Seeds,
    List<int>? FavoriteProducerIds = null,
    int Count = 100,
    int Offset = 0,
    int GenerationSeed = 0,
    List<int>? ExcludeSongIds = null,
    long MinYoutubeViews = 0,
    long MinNicoViews = 0,
    List<string>? ExcludedSongTypes = null,
    List<DigVocalistFilter>? VocalistFilters = null,
    string VocalistMatchMode = "Any"
);

public record DigVocalistFilter(int Id, string? VariantGroup = null);
