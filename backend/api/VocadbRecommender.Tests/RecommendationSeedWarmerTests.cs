using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class RecommendationSeedWarmerTests
{
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(10);

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task DatabaseFailureWhileWarming_IsLoggedAndRetriedOnTheNextTick(bool canceledByTimeout)
    {
        var harness = new Harness();
        var databaseDown = true;
        await using var guard = harness.CreateGuard(() =>
        {
            if (!databaseDown) return;
            throw canceledByTimeout
                ? new OperationCanceledException("connection timed out")
                : new TimeoutException("connection timed out");
        });
        var warmer = harness.CreateWarmer(guard);
        await harness.Db.ObserveRecommendationPublicationGenerationAsync("new", CancellationToken.None);

        // The old generation is returned, so the next tick warms the new one again.
        Assert.Equal("old", await warmer.CheckAsync("old", CancellationToken.None).WaitAsync(Deadline));
        Assert.Equal(["recommendation_seed_warm_check_failed"], harness.Logger.Warnings);

        databaseDown = false;
        await harness.Db.ObserveRecommendationPublicationGenerationAsync("new", CancellationToken.None);
        Assert.Equal("new", await warmer.CheckAsync("old", CancellationToken.None).WaitAsync(Deadline));
    }

    [Fact]
    public async Task CanceledSeed_DoesNotEndThePassUnlessTheHostStops()
    {
        var harness = new Harness();
        await using var guard = harness.CreateGuard(() => { });
        var warmer = harness.CreateWarmer(guard);
        await harness.Db.ObserveRecommendationPublicationGenerationAsync("new", CancellationToken.None);

        // Every seed fails with a cancellation that is not the host's.
        Assert.Equal("new", await warmer.CheckAsync("old", CancellationToken.None).WaitAsync(Deadline));
        Assert.Equal(["recommendation_seed_warm_failed seed=1"], harness.Logger.Warnings);

        using var stopping = new CancellationTokenSource();
        stopping.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(
            () => warmer.CheckAsync("old", stopping.Token));
    }

    private sealed class Harness
    {
        private readonly ApiDatabaseConnectionBudget _budget;
        private readonly IOptions<RecommenderOptions> _options = Options.Create(new RecommenderOptions());
        private readonly RecommendationResultCache _results;

        public Harness()
        {
            var configuration = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["ConnectionStrings:Postgres"] =
                        "Host=127.0.0.1;Port=1;Username=test;Password=test;Database=test;Timeout=1",
                })
                .Build();
            _budget = new ApiDatabaseConnectionBudget(ApiBulkheadOptions.FromConfiguration(configuration));
            var objects = new RecommendationObjectCache(
                _options, NullLogger<RecommendationObjectCache>.Instance);
            Db = new DbService(
                configuration,
                _budget,
                objects,
                new SearchResponseCache(_options, NullLogger<SearchResponseCache>.Instance),
                _options);
            _results = new RecommendationResultCache(objects);
            _results.NoteSeed(1);
        }

        public DbService Db { get; }
        public RecordingLogger Logger { get; } = new();

        public RecommendationPublicationGuard CreateGuard(Action onOpen) =>
            new(
                _ =>
                {
                    onOpen();
                    return Task.FromResult<IRecommendationPublicationSession>(new ReadySession());
                },
                Db.ObserveRecommendationPublicationGenerationAsync);

        public RecommendationSeedWarmer CreateWarmer(RecommendationPublicationGuard guard) =>
            new(
                new CancelingScopeFactory(),
                Db,
                new QdrantService(_options, Db),
                _results,
                guard,
                _budget,
                new ApiMaintenanceExecutionGate(),
                new ApiWarmupState(),
                Logger);
    }

    private sealed class ReadySession : IRecommendationPublicationSession
    {
        public Task<RecommendationPublicationSnapshot> ReadSnapshotAsync(CancellationToken cancellationToken) =>
            Task.FromResult(new RecommendationPublicationSnapshot(false, "new"));

        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    private sealed class CancelingScopeFactory : IServiceScopeFactory
    {
        public IServiceScope CreateScope() => throw new OperationCanceledException("another request left");
    }

    private sealed class RecordingLogger : ILogger<RecommendationSeedWarmer>
    {
        public List<string> Warnings { get; } = [];

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel,
            EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            if (logLevel == LogLevel.Warning)
                Warnings.Add(formatter(state, exception));
        }
    }
}
