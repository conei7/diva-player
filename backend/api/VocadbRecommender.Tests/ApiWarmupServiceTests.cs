using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Runtime.CompilerServices;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// Runs the warmup service against a loopback socket that stands in for
/// PostgreSQL: it either drops every connection at once or never answers.
/// </summary>
public sealed class ApiWarmupServiceTests
{
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(20);

    [Fact]
    public async Task Readiness_WaitsForTheMaintenanceGateAndRunsOnlyHomeRecommended()
    {
        await using var postgres = new FakePostgres(hang: false);
        var gate = new ApiMaintenanceExecutionGate();
        var held = await gate.EnterAsync(CancellationToken.None);
        var harness = new Harness(postgres, gate);

        await harness.Service.StartAsync(CancellationToken.None);
        try
        {
            await Task.Delay(TimeSpan.FromMilliseconds(300));
            Assert.False(harness.State.Completed);
            Assert.Equal(0, postgres.Accepted);

            held.Dispose();
            await WaitUntil(() => harness.State.Completed);

            var failure = Assert.Single(harness.State.Snapshot.Failures);
            Assert.StartsWith("home-recommended:", failure, StringComparison.Ordinal);
            Assert.True(postgres.Accepted > 0);
        }
        finally
        {
            await harness.Service.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task DeferredJobs_WarmEveryHomeRankingAfterReadiness()
    {
        await using var postgres = new FakePostgres(hang: false);
        var harness = new Harness(postgres, new ApiMaintenanceExecutionGate());

        await harness.Service.StartAsync(CancellationToken.None);
        try
        {
            await WaitUntil(() => harness.Logger.Has("api_warmup_deferred_completed"));

            Assert.Equal(
                new[] { "home-recommended" },
                harness.Logger.JobsLogged("api_warmup_failed").Take(1));
            Assert.Equal(
                new[]
                {
                    "home-recommended-more", "home-weekly", "home-popular", "home-pace",
                    "home-surge", "home-recent", "home-deep",
                },
                harness.Logger.JobsLogged("api_warmup_failed").Skip(1));
        }
        finally
        {
            await harness.Service.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public void Refresh_RunsThePopularListEveryTimeAndTheRankingsEveryThreeHours()
    {
        string[] rankings =
            ["home-weekly", "home-popular", "home-pace", "home-surge", "home-recent", "home-deep"];

        Assert.Equal(TimeSpan.FromMinutes(30), ApiWarmupService.RefreshInterval);
        for (var refresh = 1; refresh <= 12; refresh++)
        {
            Assert.True(ApiWarmupService.IsRefreshDue("home-recommended", refresh, []));
            Assert.True(ApiWarmupService.IsRefreshDue("home-recommended-more", refresh, []));
            foreach (var ranking in rankings)
                Assert.Equal(refresh is 6 or 12, ApiWarmupService.IsRefreshDue(ranking, refresh, []));
        }

        // Only the ranking that failed is tried again at the next refresh.
        Assert.Equal(
            ["home-pace"],
            rankings.Where(ranking => ApiWarmupService.IsRefreshDue(ranking, 7, ["home-pace:TimeoutException"])));
    }

    [Fact]
    public async Task FailedRankings_AreTriedAgainAtTheNextRefresh()
    {
        await using var postgres = new FakePostgres(hang: false);
        var time = new ManualTimerProvider();
        var harness = new Harness(postgres, new ApiMaintenanceExecutionGate(), timeProvider: time);

        await harness.Service.StartAsync(CancellationToken.None);
        try
        {
            await WaitUntil(() => time.Period is not null);
            Assert.Equal(ApiWarmupService.RefreshInterval, time.Period);
            Assert.Empty(harness.Logger.JobsLogged("api_warmup_refresh_failed"));

            // The first run failed everywhere, and so does the first refresh.
            for (var refresh = 1; refresh <= 2; refresh++)
            {
                time.Tick();
                await WaitUntil(() => harness.Logger.Count("api_warmup_refresh_completed") == refresh);
                Assert.Equal(
                    new[]
                    {
                        "home-recommended", "home-recommended-more", "home-weekly", "home-popular",
                        "home-pace", "home-surge", "home-recent", "home-deep",
                    },
                    harness.Logger.JobsLogged("api_warmup_refresh_failed").Skip((refresh - 1) * 8));
            }
        }
        finally
        {
            await harness.Service.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task Stop_DuringThePeriodicWait_EndsWithoutAnError()
    {
        await using var postgres = new FakePostgres(hang: false);
        var harness = new Harness(postgres, new ApiMaintenanceExecutionGate());

        await harness.Service.StartAsync(CancellationToken.None);
        await WaitUntil(() => harness.Logger.Has("api_warmup_deferred_completed"));
        await harness.Service.StopAsync(CancellationToken.None);

        var execution = Assert.IsAssignableFrom<Task>(harness.Service.ExecuteTask);
        await execution.WaitAsync(Deadline).ContinueWith(_ => { });
        Assert.Equal(TaskStatus.RanToCompletion, execution.Status);
    }

    [Fact]
    public async Task Stop_WhileADatabaseCallHangs_EndsPromptly()
    {
        await using var postgres = new FakePostgres(hang: true);
        var harness = new Harness(postgres, new ApiMaintenanceExecutionGate(), connectTimeoutSeconds: 60);

        await harness.Service.StartAsync(CancellationToken.None);
        await WaitUntil(() => postgres.Accepted > 0);
        var stopwatch = System.Diagnostics.Stopwatch.StartNew();
        await harness.Service.StopAsync(CancellationToken.None);

        var execution = Assert.IsAssignableFrom<Task>(harness.Service.ExecuteTask);
        await execution.WaitAsync(Deadline).ContinueWith(_ => { });
        Assert.True(execution.IsCompleted);
        Assert.False(execution.IsFaulted, execution.Exception?.ToString());
        Assert.True(stopwatch.Elapsed < TimeSpan.FromSeconds(10), $"stop took {stopwatch.Elapsed}");
        Assert.Empty(harness.Logger.JobsLogged("api_warmup_failed"));
    }

    [Fact]
    public async Task Stop_WhileWaitingForTheMaintenanceGate_EndsPromptly()
    {
        await using var postgres = new FakePostgres(hang: false);
        var gate = new ApiMaintenanceExecutionGate();
        using var held = await gate.EnterAsync(CancellationToken.None);
        var harness = new Harness(postgres, gate);

        await harness.Service.StartAsync(CancellationToken.None);
        await harness.Service.StopAsync(CancellationToken.None);

        var execution = Assert.IsAssignableFrom<Task>(harness.Service.ExecuteTask);
        await execution.WaitAsync(Deadline).ContinueWith(_ => { });
        Assert.True(execution.IsCompleted);
        Assert.False(execution.IsFaulted, execution.Exception?.ToString());
        Assert.Equal(0, postgres.Accepted);
    }

    [Fact]
    public void PopularPages_AreCachedUnderTheKeysHomeAsksFor()
    {
        var startup = ReadRepositoryFile("public", "startup.js");
        var model = ReadRepositoryFile("src", "components", "home", "homeFeedModel.ts");
        var first = Capture(model, @"FIRST_HOME_PAGE_SIZE = (\d+);");
        var append = Capture(model, @"APPEND_HOME_PAGE_SIZE = (\d+);");
        Assert.Contains($"startPopularPage(0, {first});", startup, StringComparison.Ordinal);

        Assert.Equal(StartupRequest(startup, "0", first).CacheKey, ApiWarmupService.FirstPopularPage.CacheKey);
        Assert.Equal(StartupRequest(startup, first, append).CacheKey, ApiWarmupService.SecondPopularPage.CacheKey);
    }

    /// <summary>The search /api/songs/search makes of the address public/startup.js builds.</summary>
    private static SongSearchRequest StartupRequest(string startup, string start, string count)
    {
        var address = Regex.Match(
            startup,
            @"'/backend-api/api/songs/search\?(?<head>[^']*)' \+ start\s*\+ '(?<size>[^']*)' \+ count \+ '(?<tail>[^']*)'");
        Assert.True(address.Success, "public/startup.js no longer builds the popular address this test reads");
        var query = QueryHelpers.ParseQuery(
                address.Groups["head"].Value + start + address.Groups["size"].Value + count + address.Groups["tail"].Value)
            .ToDictionary(pair => pair.Key, pair => pair.Value.ToString());
        Assert.Equal(
            ["compact", "discoveryOnly", "includeTotal", "maxResults", "onlyWithPVs", "order", "sort", "start"],
            query.Keys.Order(StringComparer.Ordinal));
        return SongSearchRequest.Create(
            null, null, null, null, null, null,
            query["sort"], query["order"], int.Parse(query["start"]), int.Parse(query["maxResults"]),
            onlyWithPVs: bool.Parse(query["onlyWithPVs"]),
            discoveryOnly: bool.Parse(query["discoveryOnly"]),
            compactCards: bool.Parse(query["compact"]),
            includeTotal: bool.Parse(query["includeTotal"]));
    }

    private static string Capture(string source, string pattern)
    {
        var match = Regex.Match(source, pattern);
        Assert.True(match.Success, $"{pattern} was not found");
        return match.Groups[1].Value;
    }

    private static string ReadRepositoryFile(params string[] segments) =>
        File.ReadAllText(Path.Combine([RepositoryRoot(), .. segments]));

    private static string RepositoryRoot([CallerFilePath] string testSourcePath = "") =>
        Path.GetFullPath(Path.Combine(Path.GetDirectoryName(testSourcePath)!, "..", "..", ".."));

    internal static async Task WaitUntil(Func<bool> condition)
    {
        var stopwatch = System.Diagnostics.Stopwatch.StartNew();
        while (!condition())
        {
            Assert.True(stopwatch.Elapsed < Deadline, "condition was not reached in time");
            await Task.Delay(20);
        }
    }

    private sealed class Harness
    {
        public Harness(
            FakePostgres postgres,
            ApiMaintenanceExecutionGate gate,
            int connectTimeoutSeconds = 5,
            TimeProvider? timeProvider = null)
        {
            var configuration = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["ConnectionStrings:Postgres"] = postgres.ConnectionString(connectTimeoutSeconds),
                })
                .Build();
            var options = Options.Create(new RecommenderOptions());
            var budget = new ApiDatabaseConnectionBudget(ApiBulkheadOptions.FromConfiguration(configuration));
            var db = new DbService(
                configuration,
                budget,
                new RecommendationObjectCache(options, NullLogger<RecommendationObjectCache>.Instance),
                new SearchResponseCache(options, NullLogger<SearchResponseCache>.Instance),
                options);
            Service = new ApiWarmupService(db, budget, gate, State, Logger, timeProvider);
        }

        public ApiWarmupState State { get; } = new();
        public RecordingLogger Logger { get; } = new();
        public ApiWarmupService Service { get; }
    }

    /// <summary>Hands out one periodic timer that fires only when the test says so.</summary>
    internal sealed class ManualTimerProvider : TimeProvider
    {
        private volatile Action? _fire;

        public DateTimeOffset UtcNow { get; set; } = DateTimeOffset.UtcNow;

        public override DateTimeOffset GetUtcNow() => UtcNow;

        public TimeSpan? Period { get; private set; }

        public void Tick() => _fire!();

        public override ITimer CreateTimer(
            TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            _fire = () => callback(state);
            Period = period;
            return new ManualTimer();
        }

        private sealed class ManualTimer : ITimer
        {
            public bool Change(TimeSpan dueTime, TimeSpan period) => true;

            public void Dispose()
            {
            }

            public ValueTask DisposeAsync() => ValueTask.CompletedTask;
        }
    }

    internal sealed class RecordingLogger : ILogger<ApiWarmupService>
    {
        private readonly ConcurrentQueue<(string Message, string? Job)> _entries = new();

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel,
            EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            string? job = null;
            if (state is IReadOnlyList<KeyValuePair<string, object?>> values)
                job = values.FirstOrDefault(pair => pair.Key == "Job").Value as string;
            _entries.Enqueue((formatter(state, exception), job));
        }

        public bool Has(string prefix) =>
            _entries.Any(entry => entry.Message.StartsWith(prefix + " ", StringComparison.Ordinal));

        public int Count(string prefix) =>
            _entries.Count(entry => entry.Message.StartsWith(prefix + " ", StringComparison.Ordinal));

        public IEnumerable<string> JobsLogged(string prefix) =>
            _entries
                .Where(entry => entry.Message.StartsWith(prefix + " ", StringComparison.Ordinal))
                .Select(entry => entry.Job ?? string.Empty)
                .ToArray();
    }

    private sealed class FakePostgres : IAsyncDisposable
    {
        private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
        private readonly CancellationTokenSource _stop = new();
        private readonly ConcurrentBag<TcpClient> _held = new();
        private readonly Task _acceptLoop;
        private int _accepted;

        public FakePostgres(bool hang)
        {
            _listener.Start();
            _acceptLoop = AcceptAsync(hang);
        }

        public int Accepted => Volatile.Read(ref _accepted);

        public string ConnectionString(int timeoutSeconds) =>
            $"Host=127.0.0.1;Port={((IPEndPoint)_listener.LocalEndpoint).Port};"
            + $"Username=test;Password=test;Database=test;Timeout={timeoutSeconds}";

        private async Task AcceptAsync(bool hang)
        {
            try
            {
                while (true)
                {
                    var client = await _listener.AcceptTcpClientAsync(_stop.Token);
                    Interlocked.Increment(ref _accepted);
                    if (hang) _held.Add(client);
                    else client.Dispose();
                }
            }
            // Stop() can land between two accepts. The next accept then reports
            // that the listener is not listening instead of the cancellation.
            catch (Exception exception) when (
                exception is OperationCanceledException or SocketException or ObjectDisposedException
                || (exception is InvalidOperationException && _stop.IsCancellationRequested))
            {
            }
        }

        public async ValueTask DisposeAsync()
        {
            _stop.Cancel();
            _listener.Stop();
            await _acceptLoop;
            foreach (var client in _held) client.Dispose();
            _stop.Dispose();
        }
    }
}
