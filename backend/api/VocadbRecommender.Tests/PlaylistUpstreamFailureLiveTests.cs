using System.Net;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// How the YouTube and Niconico playlist imports answer when the upstream API
/// stalls or fails. The playlist cache lives in PostgreSQL, so these run
/// against the CI database. Fixture playlists use IDs that start with
/// "diva-test-".
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class PlaylistUpstreamFailureLiveTests : IDisposable
{
    private const string YouTubePlaylistId = "diva-test-youtube-playlist";
    private const string NicoMylistId = "diva-test-nico-mylist";

    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(30));

    public void Dispose() => _timeout.Dispose();

    [LivePostgresFact]
    public async Task YouTube_CallerCancellation_IsNotReportedAsAnUpstreamFailure()
    {
        var connectionString = await ResetAsync();
        var handler = new StallingHandler();
        var service = new YouTubePlaylistService(
            Client(handler, "https://www.googleapis.com/youtube/v3/", Timeout.InfiniteTimeSpan),
            CreateDb(connectionString),
            YouTubeConfiguration(),
            NullLogger<YouTubePlaylistService>.Instance);
        using var caller = CancellationTokenSource.CreateLinkedTokenSource(_timeout.Token);

        var request = service.GetAsync(YouTubePlaylistId, forceRefresh: false, caller.Token);
        await handler.Entered.WaitAsync(_timeout.Token);
        caller.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => request);
    }

    [LivePostgresFact]
    public async Task YouTube_UpstreamTimeout_IsABadGatewayWhenNothingIsCached()
    {
        var connectionString = await ResetAsync();
        var service = new YouTubePlaylistService(
            Client(new StallingHandler(), "https://www.googleapis.com/youtube/v3/", TimeSpan.FromMilliseconds(200)),
            CreateDb(connectionString),
            YouTubeConfiguration(),
            NullLogger<YouTubePlaylistService>.Instance);

        var error = await Assert.ThrowsAsync<YouTubePlaylistException>(
            () => service.GetAsync(YouTubePlaylistId, forceRefresh: false, _timeout.Token));

        Assert.Equal(StatusCodes.Status502BadGateway, error.StatusCode);
        Assert.Equal("YouTube playlist request failed", error.Message);
    }

    [LivePostgresFact]
    public async Task YouTube_UpstreamError_DoesNotPassOnTheUpstreamText()
    {
        var connectionString = await ResetAsync();
        var service = new YouTubePlaylistService(
            Client(new FailingHandler(HttpStatusCode.ServiceUnavailable), "https://www.googleapis.com/youtube/v3/", TimeSpan.FromSeconds(5)),
            CreateDb(connectionString),
            YouTubeConfiguration(),
            NullLogger<YouTubePlaylistService>.Instance);

        var error = await Assert.ThrowsAsync<YouTubePlaylistException>(
            () => service.GetAsync(YouTubePlaylistId, forceRefresh: false, _timeout.Token));

        Assert.Equal(StatusCodes.Status502BadGateway, error.StatusCode);
        Assert.Equal("YouTube returned 503", error.Message);
    }

    [LivePostgresFact]
    public async Task YouTube_UpstreamTimeout_ServesTheStaleCache()
    {
        var connectionString = await ResetAsync();
        await ExecuteAsync(connectionString, $"""
            INSERT INTO youtube_playlist_cache (playlist_id, title, video_ids, fetched_at)
            VALUES ('{YouTubePlaylistId}', 'cached title', '["vid-a","vid-b"]'::jsonb, now() - interval '2 days');
            """);
        var service = new YouTubePlaylistService(
            Client(new StallingHandler(), "https://www.googleapis.com/youtube/v3/", TimeSpan.FromMilliseconds(200)),
            CreateDb(connectionString),
            YouTubeConfiguration(),
            NullLogger<YouTubePlaylistService>.Instance);

        var response = await service.GetAsync(YouTubePlaylistId, forceRefresh: false, _timeout.Token);

        Assert.True(response.Stale);
        Assert.Equal("cached title", response.Title);
        Assert.Equal(2, response.VideoCount);
    }

    [LivePostgresFact]
    public async Task Nico_CallerCancellation_IsNotReportedAsAnUpstreamFailure()
    {
        var connectionString = await ResetAsync();
        var handler = new StallingHandler();
        var service = new NicoPlaylistService(
            Client(handler, "https://nvapi.nicovideo.jp/", Timeout.InfiniteTimeSpan),
            CreateDb(connectionString),
            new ConfigurationBuilder().Build(),
            NullLogger<NicoPlaylistService>.Instance);
        using var caller = CancellationTokenSource.CreateLinkedTokenSource(_timeout.Token);

        var request = service.GetAsync("mylist", NicoMylistId, forceRefresh: false, caller.Token);
        await handler.Entered.WaitAsync(_timeout.Token);
        caller.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => request);
    }

    [LivePostgresFact]
    public async Task Nico_UpstreamTimeout_IsABadGatewayWhenNothingIsCached()
    {
        var connectionString = await ResetAsync();
        var service = new NicoPlaylistService(
            Client(new StallingHandler(), "https://nvapi.nicovideo.jp/", TimeSpan.FromMilliseconds(200)),
            CreateDb(connectionString),
            new ConfigurationBuilder().Build(),
            NullLogger<NicoPlaylistService>.Instance);

        var error = await Assert.ThrowsAsync<NicoPlaylistException>(
            () => service.GetAsync("mylist", NicoMylistId, forceRefresh: false, _timeout.Token));

        Assert.Equal(StatusCodes.Status502BadGateway, error.StatusCode);
        Assert.Equal("NicoNico playlist request failed", error.Message);
    }

    [LivePostgresFact]
    public async Task Nico_UpstreamError_ServesTheStaleCache()
    {
        var connectionString = await ResetAsync();
        await ExecuteAsync(connectionString, $"""
            INSERT INTO nico_playlist_cache (source_kind, source_id, title, video_ids, fetched_at)
            VALUES ('mylist', '{NicoMylistId}', 'cached mylist', '["sm1","sm2","sm3"]'::jsonb, now() - interval '2 days');
            """);
        var service = new NicoPlaylistService(
            Client(new FailingHandler(HttpStatusCode.ServiceUnavailable), "https://nvapi.nicovideo.jp/", TimeSpan.FromSeconds(5)),
            CreateDb(connectionString),
            new ConfigurationBuilder().Build(),
            NullLogger<NicoPlaylistService>.Instance);

        var response = await service.GetAsync("mylist", NicoMylistId, forceRefresh: false, _timeout.Token);

        Assert.True(response.Stale);
        Assert.Equal("cached mylist", response.Title);
        Assert.Equal(3, response.VideoCount);
    }

    private async Task<string> ResetAsync()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        // A freshly migrated database opens the YouTube quota only from the
        // next Los Angeles day (migration 0026). This copy opens it now.
        await ExecuteAsync(connectionString, """
            DELETE FROM youtube_playlist_cache WHERE playlist_id LIKE 'diva-test-%';
            DELETE FROM nico_playlist_cache WHERE source_id LIKE 'diva-test-%';
            UPDATE sync_state
            SET value = jsonb_set(value::jsonb, '{activeAfter}', '"2000-01-01T00:00:00Z"')::text
            WHERE key = 'youtube_quota_policy_v2';
            """);
        return connectionString;
    }

    private async Task ExecuteAsync(string connectionString, string sql)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(_timeout.Token);
        await using var command = new NpgsqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync(_timeout.Token);
    }

    private static IConfiguration YouTubeConfiguration() =>
        new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Recommender:YouTubeApiKey"] = "diva-test-key",
            })
            .Build();

    private static HttpClient Client(HttpMessageHandler handler, string baseAddress, TimeSpan timeout) =>
        new(handler) { BaseAddress = new Uri(baseAddress), Timeout = timeout };

    private static DbService CreateDb(string connectionString)
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ConnectionStrings:Postgres"] = connectionString,
            })
            .Build();
        var options = Options.Create(new RecommenderOptions());
        return new DbService(
            configuration,
            new ApiDatabaseConnectionBudget(ApiBulkheadOptions.FromConfiguration(configuration)),
            new RecommendationObjectCache(options, NullLogger<RecommendationObjectCache>.Instance),
            new SearchResponseCache(options, NullLogger<SearchResponseCache>.Instance),
            options);
    }

    /// <summary>Accepts the request and never answers until it is canceled.</summary>
    private sealed class StallingHandler : HttpMessageHandler
    {
        private readonly TaskCompletionSource _entered = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task Entered => _entered.Task;

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            _entered.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            throw new InvalidOperationException("unreachable");
        }
    }

    private sealed class FailingHandler(HttpStatusCode status) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken) =>
            Task.FromResult(new HttpResponseMessage(status)
            {
                Content = new StringContent("upstream unavailable"),
            });
    }
}
