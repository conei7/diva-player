using System.Globalization;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.RateLimiting;

namespace VocadbRecommender;

/// <summary>How many requests one visitor may send per minute, by the cost of what is asked.</summary>
internal static class ApiRateLimits
{
    internal static readonly TimeSpan Window = TimeSpan.FromMinutes(1);

    internal sealed record Scope(string Name, int PermitLimit);

    // The Web checks its server with these; a playlist import calls YouTube or Niconico.
    private static readonly Scope Health = new("health", 60);
    private static readonly Scope Playlist = new("playlist", 20);
    // Cheap lookups by song ID, which one page asks for many times. They do not use up the
    // budget of the recommendations, searches and rankings.
    private static readonly Scope Views = new("views", 600);
    private static readonly Scope Songs = new("songs", 600);
    private static readonly Scope Default = new("default", 240);

    internal static Scope ScopeFor(PathString path)
    {
        if (Is(path, "/api/health")) return Health;
        if (Is(path, "/api/songs/views")) return Views;
        if (Is(path, "/api/songs/batch")
            || Is(path, "/api/songs/details")
            || Is(path, "/api/songs/discovery-eligibility"))
            return Songs;
        if (path.StartsWithSegments("/api/youtube/playlists")
            || path.StartsWithSegments("/api/nico/playlists"))
            return Playlist;
        return Default;
    }

    internal static RateLimitPartition<string> PartitionFor(
        PathString path,
        string clientKey,
        TimeProvider? timeProvider = null)
    {
        var scope = ScopeFor(path);
        return RateLimitPartition.Get(
            $"{scope.Name}:{clientKey}",
            _ => new ClientWindowLimiter(scope.PermitLimit, Window, timeProvider ?? TimeProvider.System));
    }

    internal static ValueTask RejectAsync(OnRejectedContext context, CancellationToken cancellationToken)
    {
        var path = context.HttpContext.Request.Path;
        var scope = ScopeFor(path);
        var remaining = context.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter)
            ? retryAfter
            : Window;
        var seconds = Math.Clamp((int)Math.Ceiling(remaining.TotalSeconds), 1, (int)Window.TotalSeconds);
        context.HttpContext.Response.Headers.RetryAfter = seconds.ToString(CultureInfo.InvariantCulture);
        context.HttpContext.Response.Headers["X-Diva-Rate-Limit"] = $"{scope.Name};{scope.PermitLimit}/min";
        context.HttpContext.RequestServices.GetRequiredService<ILoggerFactory>()
            .CreateLogger("DivaRateLimit")
            .LogWarning(
                "rate_limit_rejected path={Path} scope={Scope} traceId={TraceId}",
                path.Value,
                scope.Name,
                context.HttpContext.TraceIdentifier);
        return ValueTask.CompletedTask;
    }

    private static bool Is(PathString path, string other) =>
        path.Equals(other, StringComparison.OrdinalIgnoreCase);
}

/// <summary>
/// A fixed window that starts with a client's first request and tells a rejected one how long the
/// window still lasts. .NET's FixedWindowRateLimiter always reports the whole window.
/// </summary>
internal sealed class ClientWindowLimiter(int permitLimit, TimeSpan window, TimeProvider timeProvider) : RateLimiter
{
    private static readonly RateLimitLease Granted = new WindowLease(null);

    private readonly object _gate = new();
    private long _windowStartedAt = timeProvider.GetTimestamp();
    private int _used;

    /// <summary>Set only once the window is over, so the limiter is never dropped with its count.</summary>
    public override TimeSpan? IdleDuration
    {
        get
        {
            lock (_gate)
            {
                var idle = timeProvider.GetElapsedTime(_windowStartedAt) - window;
                return idle >= TimeSpan.Zero ? idle : null;
            }
        }
    }

    public override RateLimiterStatistics? GetStatistics() => null;

    protected override RateLimitLease AttemptAcquireCore(int permitCount)
    {
        lock (_gate)
        {
            var elapsed = timeProvider.GetElapsedTime(_windowStartedAt);
            if (_used == 0 || elapsed >= window)
            {
                _windowStartedAt = timeProvider.GetTimestamp();
                _used = 0;
                elapsed = TimeSpan.Zero;
            }
            if (_used + permitCount > permitLimit) return new WindowLease(window - elapsed);
            _used += permitCount;
            return Granted;
        }
    }

    protected override ValueTask<RateLimitLease> AcquireAsyncCore(int permitCount, CancellationToken cancellationToken) =>
        ValueTask.FromResult(AttemptAcquireCore(permitCount));

    private sealed class WindowLease(TimeSpan? retryAfter) : RateLimitLease
    {
        public override bool IsAcquired => retryAfter is null;

        public override IEnumerable<string> MetadataNames =>
            retryAfter is null ? [] : [MetadataName.RetryAfter.Name];

        public override bool TryGetMetadata(string metadataName, out object? metadata)
        {
            metadata = metadataName == MetadataName.RetryAfter.Name ? retryAfter : null;
            return metadata is not null;
        }
    }
}
