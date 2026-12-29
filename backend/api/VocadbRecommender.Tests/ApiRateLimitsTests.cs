using System.Globalization;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Extensions.DependencyInjection;

namespace VocadbRecommender.Tests;

public sealed class ApiRateLimitsTests
{
    [Theory]
    [InlineData("/api/health", "health;60/min")]
    [InlineData("/api/youtube/playlists/abc/songs", "playlist;20/min")]
    [InlineData("/api/nico/playlists/series/1/songs", "playlist;20/min")]
    [InlineData("/api/songs/views", "views;600/min")]
    [InlineData("/api/songs/batch", "songs;600/min")]
    [InlineData("/api/songs/details", "songs;600/min")]
    [InlineData("/api/songs/discovery-eligibility", "songs;600/min")]
    [InlineData("/api/recommend", "default;240/min")]
    [InlineData("/api/recommend/home-feed", "default;240/min")]
    [InlineData("/api/songs/search", "default;240/min")]
    [InlineData("/api/songs/trending", "default;240/min")]
    public async Task EachKindOfRequest_HasItsOwnLimit(string path, string expected)
    {
        await using var api = new Api();
        var limit = int.Parse(expected.Split(';')[1].Split('/')[0], CultureInfo.InvariantCulture);

        for (var sent = 0; sent < limit; sent++)
            Assert.Equal(StatusCodes.Status200OK, (await api.SendAsync(path)).StatusCode);
        var rejected = await api.SendAsync(path);

        Assert.Equal(StatusCodes.Status429TooManyRequests, rejected.StatusCode);
        Assert.Equal(expected, rejected.Headers["X-Diva-Rate-Limit"]);
        Assert.Equal(StatusCodes.Status200OK, (await api.SendAsync(path, "another visitor")).StatusCode);
    }

    [Fact]
    public async Task CheapLookups_DoNotUseUpTheRecommendations()
    {
        await using var api = new Api();
        // The three lookups share one budget.
        for (var sent = 0; sent < 200; sent++)
        {
            await api.SendAsync("/api/songs/batch");
            await api.SendAsync("/api/songs/details");
            await api.SendAsync("/api/songs/discovery-eligibility");
        }

        Assert.Equal(StatusCodes.Status429TooManyRequests, (await api.SendAsync("/api/songs/batch")).StatusCode);
        Assert.Equal(StatusCodes.Status200OK, (await api.SendAsync("/api/songs/views")).StatusCode);
        Assert.Equal(StatusCodes.Status200OK, (await api.SendAsync("/api/recommend")).StatusCode);
    }

    [Fact]
    public async Task RetryAfter_IsWhatIsLeftOfTheMinute()
    {
        await using var api = new Api();
        for (var sent = 0; sent < 20; sent++) await api.SendAsync(Playlist);

        Assert.Equal("60", (await api.SendAsync(Playlist)).Headers.RetryAfter);
        api.Time.Now += TimeSpan.FromSeconds(42.5);
        Assert.Equal("18", (await api.SendAsync(Playlist)).Headers.RetryAfter);
        api.Time.Now += TimeSpan.FromSeconds(17.4);
        Assert.Equal("1", (await api.SendAsync(Playlist)).Headers.RetryAfter);

        // A client that waits as long as it is told is let in, and gets the whole limit again.
        api.Time.Now += TimeSpan.FromSeconds(1);
        for (var sent = 0; sent < 20; sent++)
            Assert.Equal(StatusCodes.Status200OK, (await api.SendAsync(Playlist)).StatusCode);
        Assert.Equal("60", (await api.SendAsync(Playlist)).Headers.RetryAfter);
    }

    [Fact]
    public void Limiter_IsIdleOnlyAfterItsWindow()
    {
        var time = new ManualTime();
        using var limiter = new ClientWindowLimiter(1, TimeSpan.FromMinutes(1), time);
        time.Now += TimeSpan.FromSeconds(50);
        // The window starts with the first request, not when the limiter is made.
        Assert.True(limiter.AttemptAcquire().IsAcquired);
        time.Now += TimeSpan.FromSeconds(59);
        Assert.Null(limiter.IdleDuration);
        Assert.False(limiter.AttemptAcquire().IsAcquired);
        time.Now += TimeSpan.FromSeconds(3);
        Assert.Equal(TimeSpan.FromSeconds(2), limiter.IdleDuration);
        Assert.True(limiter.AttemptAcquire().IsAcquired);
    }

    private const string Playlist = "/api/youtube/playlists/abc/songs";

    /// <summary>The API's rate limiter in front of an endpoint that always answers.</summary>
    private sealed class Api : IAsyncDisposable
    {
        private readonly ServiceProvider _services;
        private readonly RequestDelegate _pipeline;

        internal Api()
        {
            var services = new ServiceCollection();
            services.AddLogging();
            services.AddRateLimiter(options =>
            {
                options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
                options.OnRejected = ApiRateLimits.RejectAsync;
                options.GlobalLimiter = PartitionedRateLimiter.Create<HttpContext, string>(context =>
                    ApiRateLimits.PartitionFor(
                        context.Request.Path, context.Request.Headers["Visitor"].ToString(), Time));
            });
            _services = services.BuildServiceProvider();
            var application = new ApplicationBuilder(_services);
            application.UseRateLimiter();
            application.Run(_ => Task.CompletedTask);
            _pipeline = application.Build();
        }

        internal ManualTime Time { get; } = new();

        internal async Task<HttpResponse> SendAsync(string path, string visitor = "visitor")
        {
            var context = new DefaultHttpContext { RequestServices = _services };
            context.Request.Path = path;
            context.Request.Headers["Visitor"] = visitor;
            await _pipeline(context);
            return context.Response;
        }

        public ValueTask DisposeAsync() => _services.DisposeAsync();
    }

    private sealed class ManualTime : TimeProvider
    {
        internal TimeSpan Now { get; set; } = TimeSpan.FromHours(1);

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => Now.Ticks;
    }
}
