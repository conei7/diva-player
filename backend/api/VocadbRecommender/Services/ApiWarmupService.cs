using System.Diagnostics;

namespace VocadbRecommender.Services;

public sealed record ApiWarmupSnapshot(
    bool Completed,
    long DurationMs,
    IReadOnlyList<string> Failures);

public sealed class ApiWarmupState
{
    private volatile ApiWarmupSnapshot _snapshot = new(false, 0, []);

    public bool Completed => _snapshot.Completed;
    public ApiWarmupSnapshot Snapshot => _snapshot;

    public void Complete(long durationMs, IReadOnlyList<string> failures) =>
        _snapshot = new(true, durationMs, failures);
}

public sealed class ApiWarmupService(
    DbService db,
    ApiDatabaseConnectionBudget connectionBudget,
    ApiMaintenanceExecutionGate maintenanceGate,
    ApiWarmupState state,
    ILogger<ApiWarmupService> logger,
    TimeProvider? timeProvider = null) : BackgroundService
{
    internal static readonly TimeSpan RefreshInterval = TimeSpan.FromMinutes(30);

    // A forced refresh of the six rankings keeps PostgreSQL busy for over a minute on the SBC,
    // on both slots at once, and slows every other request. Their view data changes once a
    // night, so only every sixth refresh (three hours) includes them.
    internal const int RankingRefreshEvery = 6;

    // Home's popular list is a cheap search, so every refresh includes it.
    internal static readonly string[] PopularListJobs = ["home-recommended", "home-recommended-more"];

    // Readiness waits only for Home's popular list (a cheap search); the rankings warm
    // up right after, and a request that arrives earlier joins the same computation.
    internal static readonly string[] ReadinessJobs = ["home-recommended"];

    // Home always asks for these two pages. The cache only helps when they equal its requests:
    // the first one in public/startup.js, and FIRST_HOME_PAGE_SIZE and APPEND_HOME_PAGE_SIZE
    // in src/components/home/homeFeedModel.ts.
    internal static readonly SongSearchRequest FirstPopularPage = PopularPage(0, 24);
    internal static readonly SongSearchRequest SecondPopularPage = PopularPage(24, 36);

    private static SongSearchRequest PopularPage(int start, int maxResults) =>
        SongSearchRequest.Create(
            null, null, null, null, null, null,
            "FavoritedTimes", "desc", start, maxResults,
            onlyWithPVs: true,
            discoveryOnly: true,
            compactCards: true,
            includeTotal: false);

    private (string Name, Func<Task> Run)[] CreateJobs(
        bool forceRefresh,
        CancellationToken cancellationToken) =>
    [
        ("home-recommended", () => db.SearchSongsAsync(
            FirstPopularPage, forceRefresh, cancellationToken)),
        ("home-recommended-more", () => db.SearchSongsAsync(
            SecondPopularPage, forceRefresh, cancellationToken)),
        ("home-weekly", () => db.GetTrendingSongsJsonAsync(
            7, 0, 24, "weekly", forceRefresh: forceRefresh, cancellationToken: cancellationToken)),
        ("home-popular", () => db.GetTrendingSongsJsonAsync(
            30, 0, 24, "alltime", forceRefresh: forceRefresh, cancellationToken: cancellationToken)),
        ("home-pace", () => db.GetTrendingSongsJsonAsync(
            30, 0, 24, "pace", forceRefresh: forceRefresh, cancellationToken: cancellationToken)),
        ("home-surge", () => db.GetTrendingSongsJsonAsync(
            7, 0, 24, "surge", forceRefresh: forceRefresh, cancellationToken: cancellationToken)),
        ("home-recent", () => db.GetTrendingSongsJsonAsync(
            30, 0, 24, "recent", forceRefresh: forceRefresh, cancellationToken: cancellationToken)),
        ("home-deep", () => db.GetTrendingSongsJsonAsync(
            30, 0, 24, "deep", seed: 0, forceRefresh: forceRefresh, cancellationToken: cancellationToken)),
    ];

    /// <summary>
    /// Whether the given refresh, counted from 1, runs a job. A job that failed in the
    /// previous run is tried again at once instead of waiting for its next turn.
    /// </summary>
    internal static bool IsRefreshDue(string job, int refresh, IReadOnlyList<string> lastFailures) =>
        PopularListJobs.Contains(job)
        || refresh % RankingRefreshEvery == 0
        || lastFailures.Any(failure => failure.StartsWith(job + ":", StringComparison.Ordinal));

    private async Task<List<string>> RunJobsAsync(
        bool forceRefresh,
        CancellationToken cancellationToken,
        Func<string, bool>? include = null)
    {
        var failures = new List<string>();
        foreach (var job in CreateJobs(forceRefresh, cancellationToken).Where(job => include?.Invoke(job.Name) ?? true))
        {
            if (cancellationToken.IsCancellationRequested) break;
            try
            {
                await job.Run();
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception exception)
            {
                failures.Add($"{job.Name}:{exception.GetType().Name}");
                logger.LogWarning(
                    exception,
                    forceRefresh ? "api_warmup_refresh_failed job={Job}" : "api_warmup_failed job={Job}",
                    job.Name);
            }
        }
        return failures;
    }

    private async Task<List<string>> RunMaintenanceJobsAsync(
        bool forceRefresh,
        CancellationToken cancellationToken,
        Func<string, bool>? include = null)
    {
        using var maintenanceLease = await maintenanceGate.EnterAsync(cancellationToken);
        using var connectionScope = connectionBudget.EnterMaintenanceScope();
        return await RunJobsAsync(forceRefresh, cancellationToken, include);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var stopwatch = Stopwatch.StartNew();
        var failures = await RunMaintenanceJobsAsync(
            forceRefresh: false,
            cancellationToken: stoppingToken,
            include: ReadinessJobs.Contains);

        stopwatch.Stop();
        state.Complete(stopwatch.ElapsedMilliseconds, failures);
        logger.LogInformation(
            "api_warmup_completed durationMs={DurationMs} failures={Failures}",
            stopwatch.ElapsedMilliseconds,
            failures.Count);

        var deferredStopwatch = Stopwatch.StartNew();
        var deferredFailures = await RunMaintenanceJobsAsync(
            forceRefresh: false,
            cancellationToken: stoppingToken,
            include: name => !ReadinessJobs.Contains(name));
        logger.LogInformation(
            "api_warmup_deferred_completed durationMs={DurationMs} failures={Failures}",
            deferredStopwatch.ElapsedMilliseconds,
            deferredFailures.Count);

        var lastFailures = deferredFailures;
        var refresh = 0;
        using var timer = new PeriodicTimer(RefreshInterval, timeProvider ?? TimeProvider.System);
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken))
            {
                refresh++;
                var refreshStopwatch = Stopwatch.StartNew();
                var refreshFailures = await RunMaintenanceJobsAsync(
                    forceRefresh: true,
                    cancellationToken: stoppingToken,
                    include: name => IsRefreshDue(name, refresh, lastFailures));
                refreshStopwatch.Stop();
                lastFailures = refreshFailures;
                logger.LogInformation(
                    "api_warmup_refresh_completed durationMs={DurationMs} failures={Failures}",
                    refreshStopwatch.ElapsedMilliseconds,
                    refreshFailures.Count);
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            // Normal host shutdown interrupts the periodic wait.
        }
    }
}
