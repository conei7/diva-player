using System.Runtime.CompilerServices;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class RestrictedDiverseFallbackTests
{
    [Fact]
    public async Task FullDiverseRestrictedResult_SkipsGlobalQuery()
    {
        const int requiredCount = 20;
        var restricted = Enumerable.Range(1, requiredCount).ToArray();
        var calls = new List<string>();

        var result = await RecommendService.GetDiverseFallbackCandidateIdsRestrictedFirstAsync(
            requiredCount,
            DiverseInfos(restricted),
            _ =>
            {
                calls.Add("restricted");
                return Task.FromResult(restricted);
            },
            NoQualityReservoir,
            NoSongInfos,
            _ =>
            {
                calls.Add("global");
                return Task.FromResult(new[] { 999 });
            },
            CancellationToken.None);

        Assert.Equal(restricted, result.CandidateIds);
        Assert.Equal(
            RecommendService.DiverseFallbackCandidateSource.RestrictedExisting,
            result.Source);
        Assert.Equal(["restricted"], calls);
    }

    [Fact]
    public async Task ShortRestrictedResult_IsDiscardedAndUsesGlobalQuery()
    {
        const int requiredCount = 20;
        var restricted = Enumerable.Range(1, requiredCount - 1).ToArray();
        var global = new[] { 501, 502, 503 };
        var calls = new List<string>();

        var result = await RecommendService.GetDiverseFallbackCandidateIdsRestrictedFirstAsync(
            requiredCount,
            DiverseInfos(Enumerable.Range(1, requiredCount)),
            _ =>
            {
                calls.Add("restricted");
                return Task.FromResult(restricted);
            },
            NoQualityReservoir,
            NoSongInfos,
            _ =>
            {
                calls.Add("global");
                return Task.FromResult(global);
            },
            CancellationToken.None);

        Assert.Equal(global, result.CandidateIds);
        Assert.Equal(RecommendService.DiverseFallbackCandidateSource.ExactGlobal, result.Source);
        Assert.Equal(["restricted", "global"], calls);
    }

    [Fact]
    public async Task ConcentratedFullRestrictedResult_UsesGlobalQuery()
    {
        const int requiredCount = 20;
        var restricted = Enumerable.Range(1, requiredCount).ToArray();
        var concentratedInfos = restricted
            .Select(id => Song(id, producerId: 1_000 + id, vocalistId: 1))
            .ToArray();
        var global = new[] { 701, 702 };
        var globalCalls = 0;

        var result = await RecommendService.GetDiverseFallbackCandidateIdsRestrictedFirstAsync(
            requiredCount,
            concentratedInfos,
            _ => Task.FromResult(restricted),
            NoQualityReservoir,
            NoSongInfos,
            _ =>
            {
                globalCalls++;
                return Task.FromResult(global);
            },
            CancellationToken.None);

        Assert.Equal(global, result.CandidateIds);
        Assert.Equal(RecommendService.DiverseFallbackCandidateSource.ExactGlobal, result.Source);
        Assert.Equal(1, globalCalls);
    }

    [Fact]
    public async Task MissingRestrictedSongInfo_UsesGlobalQuery()
    {
        const int requiredCount = 20;
        var restricted = Enumerable.Range(1, requiredCount).ToArray();
        var global = new[] { 801, 802 };

        var result = await RecommendService.GetDiverseFallbackCandidateIdsRestrictedFirstAsync(
            requiredCount,
            DiverseInfos(restricted.Take(requiredCount - 1)),
            _ => Task.FromResult(restricted),
            NoQualityReservoir,
            NoSongInfos,
            _ => Task.FromResult(global),
            CancellationToken.None);

        Assert.Equal(global, result.CandidateIds);
        Assert.Equal(RecommendService.DiverseFallbackCandidateSource.ExactGlobal, result.Source);
    }

    [Fact]
    public async Task ShortRestrictedResult_UsesQualityReservoirBeforeExactGlobal()
    {
        const int requiredCount = 100;
        var restricted = Enumerable.Range(1, requiredCount - 1).ToArray();
        var reservoir = Enumerable.Range(101, 200).ToArray();
        var reservoirInfos = DiverseInfos(reservoir);
        var calls = new List<string>();

        var result = await RecommendService.GetDiverseFallbackCandidateIdsRestrictedFirstAsync(
            requiredCount,
            DiverseInfos(restricted),
            _ =>
            {
                calls.Add("restricted");
                return Task.FromResult(restricted);
            },
            _ =>
            {
                calls.Add("reservoir");
                return Task.FromResult(reservoir);
            },
            (ids, _) =>
            {
                calls.Add("hydrate");
                Assert.Equal(reservoir, ids);
                return Task.FromResult(reservoirInfos);
            },
            _ =>
            {
                calls.Add("global");
                return Task.FromResult(new[] { 999 });
            },
            CancellationToken.None);

        Assert.Equal(requiredCount, result.CandidateIds.Length);
        Assert.Equal(
            RecommendService.DiverseFallbackCandidateSource.QualityReservoir,
            result.Source);
        Assert.Equal(["restricted", "reservoir", "hydrate"], calls);
    }

    [Fact]
    public async Task UnusableQualityReservoir_UsesExactGlobalOnce()
    {
        const int requiredCount = 100;
        var restricted = Enumerable.Range(1, requiredCount - 1).ToArray();
        var reservoir = Enumerable.Range(101, requiredCount - 1)
            .Append(101)
            .ToArray();
        var reservoirInfos = DiverseInfos(reservoir.Distinct().Take(requiredCount - 2));
        var global = new[] { 701, 702 };
        var globalCalls = 0;

        var result = await RecommendService.GetDiverseFallbackCandidateIdsRestrictedFirstAsync(
            requiredCount,
            DiverseInfos(restricted),
            _ => Task.FromResult(restricted),
            _ => Task.FromResult(reservoir),
            (_, _) => Task.FromResult(reservoirInfos),
            _ =>
            {
                globalCalls++;
                return Task.FromResult(global);
            },
            CancellationToken.None);

        Assert.Equal(global, result.CandidateIds);
        Assert.Equal(RecommendService.DiverseFallbackCandidateSource.ExactGlobal, result.Source);
        Assert.Equal(1, globalCalls);
    }

    [Fact]
    public void QualityReservoirSelection_IsDistinctEligibleAndCapsEachRelationshipAtTwentyPercent()
    {
        const int requiredCount = 100;
        var ordered = Enumerable.Range(1, 250)
            .Prepend(1)
            .Append(-1)
            .ToArray();
        var infos = Enumerable.Range(1, 250)
            .Where(id => id != 249)
            .Select(id => Song(
                    id,
                    producerId: 1_000 + id,
                    vocalistId: id <= 60 ? 1 : 2_000 + id)
                with
                {
                    VocalistIds = id == 1 ? [1, 1] : [id <= 60 ? 1 : 2_000 + id],
                    DiscoveryEligible = id != 248,
                })
            .ToArray();

        var selected = RecommendService.SelectQualityDiverseFallbackCandidateIds(
            ordered,
            infos,
            requiredCount);
        var selectedInfos = infos.Where(info => selected.Contains(info.Id)).ToArray();
        var maxProducerCount = selectedInfos
            .SelectMany(info => info.ProducerIds.Distinct())
            .GroupBy(id => id)
            .Max(group => group.Count());
        var maxVocalistCount = selectedInfos
            .SelectMany(info => info.VocalistIds.Distinct())
            .GroupBy(id => id)
            .Max(group => group.Count());

        Assert.Equal(requiredCount, selected.Length);
        Assert.Equal(requiredCount, selected.Distinct().Count());
        Assert.DoesNotContain(248, selected);
        Assert.DoesNotContain(249, selected);
        Assert.True(maxProducerCount <= 20);
        Assert.True(maxVocalistCount <= 20);
        Assert.False(MetadataRelationshipRanking.NeedsDiverseFallback(selectedInfos));
    }

    [Fact]
    public async Task CancellationAfterReservoirLoad_PreventsHydrationAndGlobalQuery()
    {
        using var cancellation = new CancellationTokenSource();
        var hydrateCalls = 0;
        var globalCalls = 0;

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            RecommendService.GetDiverseFallbackCandidateIdsRestrictedFirstAsync(
                100,
                [],
                _ => Task.FromResult(Array.Empty<int>()),
                _ =>
                {
                    cancellation.Cancel();
                    return Task.FromResult(Enumerable.Range(1, 200).ToArray());
                },
                (_, _) =>
                {
                    hydrateCalls++;
                    return Task.FromResult(Array.Empty<SongInfo>());
                },
                _ =>
                {
                    globalCalls++;
                    return Task.FromResult(Array.Empty<int>());
                },
                cancellation.Token));

        Assert.Equal(0, hydrateCalls);
        Assert.Equal(0, globalCalls);
    }

    [Fact]
    public void QualityReservoirSourceCacheKey_IsGenerationAndSeedScoped()
    {
        var first = DbService.QualityDiverseFallbackSourceCacheKey("generation-a", 3022);

        Assert.Equal(first, DbService.QualityDiverseFallbackSourceCacheKey("generation-a", 3022));
        Assert.NotEqual(first, DbService.QualityDiverseFallbackSourceCacheKey("generation-b", 3022));
        Assert.NotEqual(first, DbService.QualityDiverseFallbackSourceCacheKey("generation-a", 368));
        Assert.Contains("quality-diverse-fallback-source:v1:3022:source-2000", first);
    }

    // /api/recommend/metadata reranks count + offset items for every page.
    [Theory]
    [InlineData(5, 20, 40)]
    [InlineData(100, 120, 140)]
    public void RerankRelated_LongerRanking_PreservesRequestedPrefix(
        int requestedCount,
        int longerCount,
        int candidateCount)
    {
        var seed = Song(999, producerId: 9_999, vocalistId: 8_999);
        var infos = DiverseInfos(Enumerable.Range(1, candidateCount));
        var candidates = infos
            .Select((info, index) => (SongId: info.Id, Score: 1.0 - index * 0.001))
            .ToList();

        var requested = MetadataRelationshipRanking.RerankRelated(
            candidates,
            seed,
            infos,
            requestedCount);
        var longer = MetadataRelationshipRanking.RerankRelated(
            candidates,
            seed,
            infos,
            longerCount);

        Assert.Equal(requestedCount, requested.Count);
        Assert.Equal(longerCount, longer.Count);
        Assert.Equal(requested.Select(item => item.SongId), longer.Take(requestedCount).Select(item => item.SongId));
        Assert.Equal(
            requested.Select(item => BitConverter.DoubleToInt64Bits(item.Score)),
            longer.Take(requestedCount).Select(item => BitConverter.DoubleToInt64Bits(item.Score)));
    }

    [Fact]
    public async Task PreCanceledResolver_DoesNotStartEitherQuery()
    {
        using var cancellation = new CancellationTokenSource();
        cancellation.Cancel();
        var calls = 0;

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            RecommendService.GetDiverseFallbackCandidateIdsRestrictedFirstAsync(
                20,
                [],
                _ =>
                {
                    calls++;
                    return Task.FromResult(Array.Empty<int>());
                },
                _ =>
                {
                    calls++;
                    return Task.FromResult(Array.Empty<int>());
                },
                (_, _) =>
                {
                    calls++;
                    return Task.FromResult(Array.Empty<SongInfo>());
                },
                _ =>
                {
                    calls++;
                    return Task.FromResult(Array.Empty<int>());
                },
                cancellation.Token));

        Assert.Equal(0, calls);
    }

    [Fact]
    public void QualityReservoir_IsNotCachedAfterCancellation_AndQueriesPassTheToken()
    {
        // DiverseFallbackLiveTests runs these queries on PostgreSQL and checks
        // which songs they return and what each one reuses. A cancellation
        // between two lines cannot be timed from there, so this reads where
        // the code checks the token.
        var source = DbServiceSource.Read();
        var qualityMethod = DbServiceSource.Member(
            source,
            "public async Task<int[]> GetQualityDiverseFallbackCandidateIdsAsync(");
        var queryCore = DbServiceSource.Member(
            source,
            "private async Task<int[]> QueryDiverseFallbackCandidateIdsAsync(");

        var qualitySourceLoad = qualityMethod.IndexOf(
            "QueryQualityDiverseFallbackSourceCandidateIdsAsync(",
            StringComparison.Ordinal);
        var qualityCachePublish = qualityMethod.IndexOf(
            "_objectCache.Set(",
            qualitySourceLoad,
            StringComparison.Ordinal);
        Assert.True(qualitySourceLoad >= 0);
        Assert.True(qualityCachePublish > qualitySourceLoad);
        Assert.Contains(
            "cancellationToken.ThrowIfCancellationRequested();",
            qualityMethod[qualitySourceLoad..qualityCachePublish]);
        Assert.Contains("OpenAsync(cancellationToken)", queryCore);
        Assert.Contains("ExecuteReaderAsync(cancellationToken)", queryCore);
        Assert.Contains("ReadAsync(cancellationToken)", queryCore);
    }

    [Fact]
    public void HybridUsesRestrictedBeforeGlobalFallback_AndRelatedMetadataRejectsGlobalFallback()
    {
        var recommendSource = ReadRepositoryFile(
            "backend", "api", "VocadbRecommender", "Services", "RecommendService.cs");
        var endpointSource = ReadRepositoryFile(
            "backend", "api", "VocadbRecommender", "Endpoints", "RecommendEndpoints.cs");
        var hybridPath = ExtractBetween(
            recommendSource,
            "public async Task<RecommendResponse> RecommendAsync(",
            "internal static async Task<DiverseFallbackCandidateSelection>");
        // The endpoint ranks what MetadataRelatedCandidates gathers. Which songs that keeps
        // is covered by MetadataRelatedCandidatesLiveTests.
        var metadataPath = ExtractBetween(
            endpointSource,
            "// GET /api/recommend/metadata",
            "// GET /api/recommend/audio")
            + ReadRepositoryFile(
                "backend", "api", "VocadbRecommender", "Services", "MetadataRelatedCandidates.cs");

        AssertRestrictedBeforeGlobal(hybridPath);
        Assert.Contains("MetadataRelatedCandidates.GetAsync", metadataPath);
        Assert.Contains("rankedVersions.Concat(rankedOther)", metadataPath);
        Assert.DoesNotContain("GetDiverseFallbackCandidateIdsRestrictedFirstAsync", metadataPath);
        Assert.DoesNotContain("GetQualityDiverseFallbackCandidateIdsAsync", metadataPath);
        Assert.DoesNotContain("GetDiverseFallbackCandidateIdsAsync", metadataPath);
    }

    private static void AssertRestrictedBeforeGlobal(string source)
    {
        var resolver = source.IndexOf(
            "GetDiverseFallbackCandidateIdsRestrictedFirstAsync(",
            StringComparison.Ordinal);
        var restricted = source.IndexOf(
            "GetRestrictedDiverseFallbackCandidateIdsAsync(",
            resolver,
            StringComparison.Ordinal);
        var quality = source.IndexOf(
            "GetQualityDiverseFallbackCandidateIdsAsync(",
            restricted,
            StringComparison.Ordinal);
        var global = source.IndexOf(
            "GetDiverseFallbackCandidateIdsAsync(",
            quality,
            StringComparison.Ordinal);

        Assert.True(resolver >= 0);
        Assert.True(restricted > resolver);
        Assert.True(quality > restricted);
        Assert.True(global > quality);
        Assert.Contains("candidateScores.Keys.ToArray()", source);
    }

    private static Task<int[]> NoQualityReservoir(CancellationToken _) =>
        Task.FromResult(Array.Empty<int>());

    private static Task<SongInfo[]> NoSongInfos(
        IReadOnlyCollection<int> _,
        CancellationToken __) =>
        Task.FromResult(Array.Empty<SongInfo>());

    private static SongInfo[] DiverseInfos(IEnumerable<int> ids) => ids
        .Select(id => Song(
            id,
            producerId: 1_000 + id,
            vocalistId: 2_000 + id % 10))
        .ToArray();

    private static SongInfo Song(int id, int producerId, int vocalistId) => new(
        Id: id,
        Name: $"Song {id}",
        ArtistString: $"Artist {producerId}",
        LengthSeconds: 180,
        SongType: "Original",
        FavoritedTimes: 10,
        StateCluster: 1,
        ProducerIds: [producerId],
        VocalistIds: [vocalistId],
        YoutubeViews: 10_000,
        NicoViews: 0,
        PublishDate: new DateTime(2024, 1, 1),
        RelatedTagIds: [1, 2],
        AlbumIds: [],
        HasCoreVoiceSynthVocalist: true,
        HasPlayablePv: true,
        DiscoveryEligible: true,
        QualityScore: 1,
        HasAudioFeatures: true,
        HasOriginalPv: true);

    private static string ExtractBetween(string source, string startMarker, string endMarker)
    {
        var start = source.IndexOf(startMarker, StringComparison.Ordinal);
        Assert.True(start >= 0, $"Missing start marker: {startMarker}");
        var end = source.IndexOf(endMarker, start, StringComparison.Ordinal);
        Assert.True(end > start, $"Missing end marker: {endMarker}");
        return source[start..end];
    }

    private static string ReadRepositoryFile(
        string firstRelativeSegment,
        params string[] remainingRelativeSegments)
    {
        var relativeSegments = new[] { firstRelativeSegment }
            .Concat(remainingRelativeSegments)
            .ToArray();
        return ReadRepositoryFile(relativeSegments);
    }

    private static string ReadRepositoryFile(
        string[] relativeSegments,
        [CallerFilePath] string testSourcePath = "")
    {
        var testsDirectory = Path.GetDirectoryName(testSourcePath)
            ?? throw new InvalidOperationException("Unable to locate test source directory.");
        var repositoryRoot = Path.GetFullPath(Path.Combine(testsDirectory, "..", "..", ".."));
        return File.ReadAllText(Path.Combine([repositoryRoot, .. relativeSegments]))
            .Replace("\r\n", "\n", StringComparison.Ordinal);
    }
}
