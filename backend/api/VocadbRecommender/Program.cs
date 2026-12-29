using VocadbRecommender.Services;
using VocadbRecommender;
using Microsoft.AspNetCore.ResponseCompression;
using System.Security.Cryptography;
using System.Text;
using System.Threading.RateLimiting;

var builder = WebApplication.CreateBuilder(args);

builder.WebHost.ConfigureKestrel(options =>
{
    // The largest valid request is the 50,000-ID knowledge map payload and is
    // comfortably below this boundary. Reject oversized bodies before JSON
    // deserialization can consume the SBC's constrained memory.
    options.Limits.MaxRequestBodySize = 1 * 1024 * 1024;
    options.Limits.RequestHeadersTimeout = TimeSpan.FromSeconds(15);
});

// --- 設定 ---
builder.Services.AddDivaApiServices(builder.Configuration);
var apiBulkheadOptions = ApiBulkheadOptions.FromConfiguration(builder.Configuration);
builder.Services.AddSingleton(apiBulkheadOptions);
builder.Services.AddSingleton(serviceProvider => new ApiDatabaseConnectionBudget(
    serviceProvider.GetRequiredService<ApiBulkheadOptions>()));

// --- サービス登録 ---

var pagesProxyKey = builder.Configuration["Recommender:PagesProxyKey"]?.Trim() ?? string.Empty;

// appsettings.json lists the origins: the public site and local development.
// The SBC's LAN Web calls the API on its own origin, so it needs no entry.
var allowedOrigins = builder.Configuration
    .GetSection("Recommender:AllowedOrigins")
    .Get<string[]>()
    ?? throw new InvalidOperationException("Recommender:AllowedOrigins is not configured");

// --- CORS: 公開Webとローカル開発だけを許可 ---
builder.Services.AddCors(options =>
{
    options.AddPolicy("AllowFrontend", policy =>
        policy
            .WithOrigins(allowedOrigins)
            .WithMethods("GET", "POST", "OPTIONS")
            .WithHeaders("Accept", "Content-Type", "Cache-Control")
            .WithExposedHeaders(
                "Server-Timing",
                "X-Diva-Search-Cache",
                "Retry-After",
                "X-Diva-Rate-Limit",
                "X-Diva-Bulkhead"));
});

// 推薦・検索APIは高コストなDB/Qdrant処理を含むため、クライアントIP単位で抑制する。
// Pages proxyは信頼できるCloudflareヘッダーからX-Diva-Client-Keyを付与し、
// 直接SBCへ到達した場合は接続元アドレスへフォールバックする。
builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.OnRejected = ApiRateLimits.RejectAsync;
    options.GlobalLimiter = PartitionedRateLimiter.Create<HttpContext, string>(httpContext =>
    {
        var remoteIp = httpContext.Connection.RemoteIpAddress?.ToString() ?? "unknown";
        var cloudflareIp = httpContext.Request.Headers["CF-Connecting-IP"].ToString();
        var suppliedClientKey = httpContext.Request.Headers["X-Diva-Client-Key"].ToString();
        var suppliedProxyKey = httpContext.Request.Headers["X-Diva-Pages-Proxy-Key"].ToString();
        var proxyMarker = httpContext.Request.Headers["X-Diva-Pages-Proxy"].ToString();
        var suppliedGatewayKey = httpContext.Request.Headers["X-Diva-Gateway-Proxy-Key"].ToString();
        var gatewayMarker = httpContext.Request.Headers["X-Diva-Gateway-Proxy"].ToString();
        var forwardedClientIp = httpContext.Request.Headers["X-Forwarded-For"].ToString()
            .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .FirstOrDefault() ?? string.Empty;
        // Only a Pages Function that knows the deployment secret may select the
        // Cloudflare client identity. Without the secret, fall back to the
        // transport peer so direct callers cannot spoof arbitrary partitions.
        var validProxyKey = !string.IsNullOrEmpty(pagesProxyKey)
            && FixedTimeEquals(suppliedProxyKey, pagesProxyKey);
        var isTrustedPagesProxy = proxyMarker == "1"
            && !string.IsNullOrWhiteSpace(cloudflareIp)
            && suppliedClientKey == cloudflareIp
            && validProxyKey;
        // HAProxy owns the public/LAN API port and overwrites both this marker
        // and X-Forwarded-For. The shared secret prevents another container or
        // direct caller from selecting arbitrary rate-limit partitions.
        var isTrustedGatewayProxy = gatewayMarker == "1"
            && !string.IsNullOrWhiteSpace(forwardedClientIp)
            && !string.IsNullOrEmpty(pagesProxyKey)
            && FixedTimeEquals(suppliedGatewayKey, pagesProxyKey);
        var clientKey = isTrustedPagesProxy
            ? cloudflareIp
            : isTrustedGatewayProxy ? forwardedClientIp : remoteIp;
        return ApiRateLimits.PartitionFor(httpContext.Request.Path, clientKey);
    });
});

static bool FixedTimeEquals(string left, string right)
{
    if (left.Length != right.Length) return false;
    return CryptographicOperations.FixedTimeEquals(
        Encoding.UTF8.GetBytes(left),
        Encoding.UTF8.GetBytes(right));
}

var app = builder.Build();
app.UseMiddleware<PublicIngressSecurityMiddleware>(pagesProxyKey);
app.UseResponseCompression();
app.UseCors("AllowFrontend");
app.UseRateLimiter();
app.UseMiddleware<ApiBulkheadMiddleware>();
app.UseMiddleware<RecommendationPublicationMiddleware>();

app.MapHealthEndpoints();
app.MapExhibitionEndpoints();
app.MapSongReadEndpoints();
app.MapHomeFeedEndpoints();
app.MapKnowledgeMapEndpoints();
app.MapSoundMapEndpoints();
app.MapPlaylistImportEndpoints();
app.MapRecommendEndpoints();
app.MapSongSearchEndpoints();

app.Run();
