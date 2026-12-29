using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// Counts what the warmup computes again when its jobs succeed. It only reads
/// the database, so it needs no fixture songs.
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class ApiWarmupLiveTests
{
    [LivePostgresFact]
    public async Task Rankings_AreComputedAgainOnlyAtEverySixthRefresh()
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:Postgres"] = LivePostgresFactAttribute.RequiredConnectionString(),
            })
            .Build();
        var options = Options.Create(new RecommenderOptions());
        var budget = new ApiDatabaseConnectionBudget(ApiBulkheadOptions.FromConfiguration(configuration));
        var time = new ApiWarmupServiceTests.ManualTimerProvider();
        using var cache = new SearchResponseCache(
            64 * 1024 * 1024, 16 * 1024 * 1024, time, NullLogger<SearchResponseCache>.Instance);
        var db = new DbService(
            configuration,
            budget,
            new RecommendationObjectCache(options, NullLogger<RecommendationObjectCache>.Instance),
            cache,
            options);
        var logger = new ApiWarmupServiceTests.RecordingLogger();
        using var service = new ApiWarmupService(
            db, budget, new ApiMaintenanceExecutionGate(), new ApiWarmupState(), logger, time);

        await service.StartAsync(CancellationToken.None);
        try
        {
            await ApiWarmupServiceTests.WaitUntil(() => time.Period is not null);
            for (var refresh = 1; refresh <= 7; refresh++)
            {
                var before = cache.TelemetrySnapshot.Refreshes;
                time.Tick();
                await ApiWarmupServiceTests.WaitUntil(
                    () => logger.Count("api_warmup_refresh_completed") == refresh);
                // Two popular pages, and every third hour a page and a list for each of six rankings.
                Assert.Equal(refresh == 6 ? 2 + 6 * 2 : 2, cache.TelemetrySnapshot.Refreshes - before);
            }
            Assert.Empty(logger.JobsLogged("api_warmup_failed"));
            Assert.Empty(logger.JobsLogged("api_warmup_refresh_failed"));
        }
        finally
        {
            await service.StopAsync(CancellationToken.None);
        }

        // An hour later a visit renews the page only. The list behind it is still fresh.
        time.UtcNow += TimeSpan.FromHours(1);
        var refreshes = cache.TelemetrySnapshot.Refreshes;
        await db.GetTrendingSongsJsonAsync(7, 0, 24, "weekly");
        await ApiWarmupServiceTests.WaitUntil(() => cache.TelemetrySnapshot.InFlight == 0);
        Assert.Equal(1, cache.TelemetrySnapshot.Refreshes - refreshes);
    }
}
