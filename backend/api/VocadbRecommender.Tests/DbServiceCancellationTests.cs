using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class DbServiceCancellationTests
{
    [Fact]
    public void DiscoveryQualityHealthQueryTimeout_FitsWithinOperationalProbeBudget()
    {
        var queryTimeout = TimeSpan.FromSeconds(
            DbService.DiscoveryQualityHealthQueryTimeoutSeconds);

        Assert.Equal(TimeSpan.FromSeconds(8), queryTimeout);
        Assert.True(queryTimeout < ApiOperationalHealthProbeService.ProbeTimeout);
    }

    [Theory]
    [InlineData(nameof(DbService.CheckHealthAsync))]
    [InlineData(nameof(DbService.CheckDiscoveryQualityAsync))]
    [InlineData(nameof(DbService.CheckAudioFeatureHealthAsync))]
    [InlineData(nameof(DbService.GetKnowledgeMapCatalogAsync))]
    [InlineData(nameof(DbService.GetKnowledgeMapSongsAsync))]
    [InlineData(nameof(DbService.GetYouTubePlaylistCacheAsync))]
    [InlineData(nameof(DbService.UpsertYouTubePlaylistCacheAsync))]
    [InlineData(nameof(DbService.GetSongsByYouTubeVideoIdsAsync))]
    [InlineData(nameof(DbService.GetNicoPlaylistCacheAsync))]
    [InlineData(nameof(DbService.UpsertNicoPlaylistCacheAsync))]
    [InlineData(nameof(DbService.GetSongsByNicoVideoIdsAsync))]
    [InlineData(nameof(DbService.SearchSongsAsync))]
    [InlineData(nameof(DbService.SearchTagsAsync))]
    [InlineData(nameof(DbService.GetSongsJsonByIdsAsync))]
    [InlineData(nameof(DbService.GetSongsCardJsonByIdsAsync))]
    [InlineData(nameof(DbService.GetDiscoveryEligibilityBySongIdsAsync))]
    [InlineData(nameof(DbService.GetExternalViewCountsAsync))]
    [InlineData(nameof(DbService.GetSongInfoAsync))]
    [InlineData(nameof(DbService.GetSongInfoBatchAsync))]
    [InlineData(nameof(DbService.GetMetadataRelationshipCandidateIdsAsync))]
    [InlineData(nameof(DbService.GetDiverseFallbackCandidateIdsAsync))]
    [InlineData(nameof(DbService.GetRestrictedDiverseFallbackCandidateIdsAsync))]
    [InlineData(nameof(DbService.GetQualityDiverseFallbackCandidateIdsAsync))]
    [InlineData(nameof(DbService.GetViewHistoryAsync))]
    [InlineData(nameof(DbService.GetViewHistoryWindowAsync))]
    [InlineData(nameof(DbService.GetTrendingSongsJsonAsync))]
    [InlineData(nameof(DbService.GetSongsByProducersAsync))]
    [InlineData(nameof(DbService.GetSongsByProducerAsync))]
    public void RequestAwareMethods_ExposeCancellationToken(string methodName)
    {
        var method = typeof(DbService).GetMethods()
            .Single(candidate => candidate.Name == methodName);

        Assert.Equal(typeof(CancellationToken), method.GetParameters()[^1].ParameterType);
    }

    [Fact]
    public async Task PreCanceledRequest_IsNotConvertedToHealthFailure()
    {
        using var objectCache = CreateObjectCache();
        using var searchCache = CreateSearchCache();
        var service = CreateService(objectCache, searchCache);
        using var cancellation = new CancellationTokenSource();
        cancellation.Cancel();

        Func<Task>[] healthChecks =
        [
            () => service.CheckHealthAsync(cancellation.Token),
            () => service.CheckDiscoveryQualityAsync(cancellation.Token),
            () => service.CheckAudioFeatureHealthAsync(cancellation.Token),
        ];

        foreach (var healthCheck in healthChecks)
            await Assert.ThrowsAnyAsync<OperationCanceledException>(healthCheck);
    }

    [Fact]
    public async Task PreCanceledRequest_StopsCachedWaitsAndDirectSongReads()
    {
        using var objectCache = CreateObjectCache();
        using var searchCache = CreateSearchCache();
        var service = CreateService(objectCache, searchCache);
        using var cancellation = new CancellationTokenSource();
        cancellation.Cancel();

        Func<Task>[] operations =
        [
            () => service.SearchSongsAsync(
                null,
                null,
                null,
                null,
                null,
                null,
                "AdditionDate",
                "desc",
                0,
                24,
                cancellationToken: cancellation.Token),
            () => service.GetTrendingSongsJsonAsync(
                30,
                0,
                24,
                cancellationToken: cancellation.Token),
            () => service.GetSongsJsonByIdsAsync([1], cancellation.Token),
            () => service.GetSongsCardJsonByIdsAsync([1], cancellation.Token),
            () => service.GetDiscoveryEligibilityBySongIdsAsync([1], cancellation.Token),
            () => service.GetExternalViewCountsAsync([1], cancellation.Token),
            () => service.GetSongInfoAsync(1, cancellation.Token),
            () => service.GetSongInfoBatchAsync([1], cancellation.Token),
            () => service.GetMetadataRelationshipCandidateIdsAsync(1, 10, cancellation.Token),
            () => service.GetDiverseFallbackCandidateIdsAsync(1, 10, cancellation.Token),
            () => service.GetRestrictedDiverseFallbackCandidateIdsAsync(
                1,
                10,
                [2, 3],
                cancellation.Token),
            () => service.GetQualityDiverseFallbackCandidateIdsAsync(
                1,
                10,
                cancellation.Token),
            () => service.GetViewHistoryAsync(1, cancellation.Token),
            () => service.GetViewHistoryWindowAsync(1, "30d", "day", cancellation.Token),
            () => service.GetSongsByProducersAsync([1], 2, 10, cancellation.Token),
            () => service.GetSongsByProducerAsync(1, 10, cancellation.Token),
        ];

        foreach (var operation in operations)
            await Assert.ThrowsAnyAsync<OperationCanceledException>(operation);
    }

    [Fact]
    public async Task RestrictedDiverseFallback_EmptyPoolDoesNotOpenDatabaseConnection()
    {
        using var objectCache = CreateObjectCache();
        using var searchCache = CreateSearchCache();
        var service = CreateService(objectCache, searchCache);

        var result = await service.GetRestrictedDiverseFallbackCandidateIdsAsync(
            1,
            10,
            [],
            CancellationToken.None);

        Assert.Empty(result);
    }

    [Fact]
    public void RestrictedDiverseFallback_NormalizesPositiveDistinctBoundedPool()
    {
        var normalized = DbService.NormalizeRestrictedDiverseFallbackCandidateIds(
            [-7, 0, 7, 3, 7, 2]);
        var bounded = DbService.NormalizeRestrictedDiverseFallbackCandidateIds(
            Enumerable.Range(1, DbService.MaxRestrictedDiverseFallbackCandidateCount + 50));

        Assert.Equal([7, 3, 2], normalized);
        Assert.Equal(DbService.MaxRestrictedDiverseFallbackCandidateCount, bounded.Length);
        Assert.Equal(1, bounded[0]);
        Assert.Equal(DbService.MaxRestrictedDiverseFallbackCandidateCount, bounded[^1]);
    }

    [Fact]
    public async Task FailedOpenCleanup_ReleasesPermitWhenConnectionDisposalThrows()
    {
        var budget = CreateConnectionBudget();
        using var scope = budget.EnterRequestScope();
        var permit = await budget.AcquireConnectionAsync(CancellationToken.None);
        Assert.NotNull(permit);
        var original = new InvalidOperationException("original open failure");

        var thrown = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            DbService.RethrowOpenFailureAfterCleanupAsync(
                original,
                new FailingAsyncDisposable(canceled: false),
                permit).AsTask());

        Assert.Same(original, thrown);
        Assert.Equal(
            typeof(InvalidOperationException).FullName,
            thrown.Data[DbService.ConnectionCleanupExceptionDataKey]);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        using var nextPermit = await budget.AcquireConnectionAsync(timeout.Token);
        Assert.NotNull(nextPermit);
    }

    [Fact]
    public async Task FailedOpenCleanup_ReleasesPermitWhenConnectionDisposalIsCanceled()
    {
        var budget = CreateConnectionBudget();
        using var scope = budget.EnterRequestScope();
        var permit = await budget.AcquireConnectionAsync(CancellationToken.None);
        Assert.NotNull(permit);
        using var requestCancellation = new CancellationTokenSource();
        requestCancellation.Cancel();
        var original = new OperationCanceledException(requestCancellation.Token);

        var thrown = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            DbService.RethrowOpenFailureAfterCleanupAsync(
                original,
                new FailingAsyncDisposable(canceled: true),
                permit).AsTask());

        Assert.Same(original, thrown);
        Assert.Equal(
            typeof(TaskCanceledException).FullName,
            thrown.Data[DbService.ConnectionCleanupExceptionDataKey]);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        using var nextPermit = await budget.AcquireConnectionAsync(timeout.Token);
        Assert.NotNull(nextPermit);
    }

    [Fact]
    public async Task GenerationReaderWaitingForAConnection_DoesNotBlockThePublicationGuard()
    {
        using var objectCache = CreateObjectCache();
        using var searchCache = CreateSearchCache();
        var budget = CreateConnectionBudget();
        var service = CreateService(objectCache, searchCache, budget);
        using var canceled = new CancellationTokenSource();

        // A ranking refresh holds the only maintenance connection while the seed
        // warmer, which runs outside any request, asks for the generation.
        using var rankingRefresh = await budget.AcquireConnectionAsync(CancellationToken.None);
        var warmerRead = service.GetRecommendationPublicationGenerationAsync(canceled.Token);
        Assert.False(warmerRead.IsCompleted);

        // The guard observes the generation for every recommendation request.
        await service.ObserveRecommendationPublicationGenerationAsync("basis:build", CancellationToken.None)
            .WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(
            "basis:build",
            await service.GetRecommendationPublicationGenerationAsync(CancellationToken.None));

        canceled.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => warmerRead);
    }

    private static DbService CreateService(
        RecommendationObjectCache objectCache,
        SearchResponseCache searchCache,
        ApiDatabaseConnectionBudget? connectionBudget = null)
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:Postgres"] =
                    "Host=127.0.0.1;Port=1;Username=test;Password=test;Database=test;Timeout=1",
            })
            .Build();
        var bulkheadOptions = ApiBulkheadOptions.FromConfiguration(configuration);
        return new DbService(
            configuration,
            connectionBudget ?? new ApiDatabaseConnectionBudget(bulkheadOptions),
            objectCache,
            searchCache,
            Options.Create(new RecommenderOptions()));
    }

    private static RecommendationObjectCache CreateObjectCache() =>
        new(
            Options.Create(new RecommenderOptions()),
            NullLogger<RecommendationObjectCache>.Instance);

    private static SearchResponseCache CreateSearchCache() =>
        new(
            Options.Create(new RecommenderOptions()),
            NullLogger<SearchResponseCache>.Instance);

    private static ApiDatabaseConnectionBudget CreateConnectionBudget() =>
        new(new ApiBulkheadOptions(
            AggregatePermitLimit: 1,
            DatabaseConnectionReserve: 4,
            DatabaseMaximumPoolSize: 5,
            HeavyPermitLimit: 1,
            HeavyQueueLimit: 0,
            StandardPermitLimit: 1,
            StandardQueueLimit: 0,
            ProviderPermitLimit: 1,
            ProviderQueueLimit: 0,
            QueueTimeoutMilliseconds: 100));

    private sealed class FailingAsyncDisposable(bool canceled) : IAsyncDisposable
    {
        public ValueTask DisposeAsync() => canceled
            ? ValueTask.FromCanceled(new CancellationToken(canceled: true))
            : ValueTask.FromException(new InvalidOperationException("cleanup failed"));
    }
}
