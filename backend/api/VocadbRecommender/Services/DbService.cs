using Npgsql;
using NpgsqlTypes;
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.Options;

namespace VocadbRecommender.Services;

/// <summary>
/// PostgreSQL アクセスサービス。Connections, caches and the recommendation
/// publication generation live here; each area is in DbService.*.cs.
/// </summary>
public partial class DbService
{
    internal const int DiscoveryQualityHealthQueryTimeoutSeconds = 8;
    internal const string ConnectionCleanupExceptionDataKey =
        "Diva.DatabaseConnectionCleanupExceptionType";
    internal const int MaxRestrictedDiverseFallbackCandidateCount = 2_000;
    internal const int QualityDiverseFallbackSourceCount = 2_000;
    internal const int QualityDiverseFallbackPoolCount = 500;

    internal static readonly TimeSpan RecommendationPublicationGenerationCacheDuration =
        TimeSpan.FromSeconds(5);

    internal static readonly string[] VoiceSynthArtistTypes =
    [
        "Vocaloid", "UTAU", "CeVIO", "SynthesizerV", "NEUTRINO", "VoiSona",
        "Voiceroid", "OtherVoiceSynthesizer", "NewType",
        "ACEVirtualSinger", "VOICEVOX", "AIVOICE"
    ];

    internal const string AudioHealthActionablePvPredicateSql = """
        p.disabled = FALSE
        AND p.pv_type IN ('Original', 'Reprint')
        AND p.service IN ('Youtube', 'NicoNicoDouga')
        AND NULLIF(BTRIM(p.pv_id), '') IS NOT NULL
        """;

    private static readonly string VoiceSynthArtistTypesSql = string.Join(
        ", ",
        VoiceSynthArtistTypes.Select(static artistType => $"'{artistType}'"));

    private sealed record ViewWeightBand(long YoutubeMin, double Weight);
    private sealed record ViewWeightProfile(double FallbackWeight, double MaxWeight, IReadOnlyList<ViewWeightBand> Bands);

    private static string FormatSqlNumber(double value) =>
        value.ToString("R", CultureInfo.InvariantCulture);

    private static string LegacyNicoWeightSql(string youtubeExpression) =>
        $"LEAST(8.0, GREATEST(3.0, 3.0 + (LN(1 + GREATEST(0, {youtubeExpression})) / LN(10.0)) * 0.75))";

    private static string NicoWeightSql(string youtubeExpression, ViewWeightProfile? profile)
    {
        if (profile is null || profile.Bands.Count == 0)
            return LegacyNicoWeightSql(youtubeExpression);

        var value = $"GREATEST(0, COALESCE({youtubeExpression}, 0))";
        var fallback = FormatSqlNumber(Math.Min(profile.MaxWeight, profile.FallbackWeight));
        var bands = profile.Bands.OrderBy(static band => band.YoutubeMin).ToArray();
        var parts = new List<string> { $"CASE WHEN {value} <= 0 THEN {fallback}" };
        var first = bands[0];
        parts.Add($"WHEN {value} < {first.YoutubeMin} THEN {FormatSqlNumber(Math.Min(profile.MaxWeight, first.Weight))}");
        for (var index = 1; index < bands.Length; index++)
        {
            var previous = bands[index - 1];
            var current = bands[index];
            var previousWeight = Math.Min(profile.MaxWeight, previous.Weight);
            var currentWeight = Math.Min(profile.MaxWeight, current.Weight);
            var interpolation = $"({FormatSqlNumber(previousWeight)} + ({FormatSqlNumber(currentWeight - previousWeight)}) * (LN({value} / {previous.YoutubeMin}.0) / LN({current.YoutubeMin}.0 / {previous.YoutubeMin}.0)))";
            parts.Add($"WHEN {value} < {current.YoutubeMin} THEN {interpolation}");
        }
        parts.Add($"ELSE {FormatSqlNumber(Math.Min(profile.MaxWeight, bands[^1].Weight))} END");
        return string.Join(" ", parts);
    }

    private static string WeightedViewsSql(string youtubeExpression, string nicoExpression, ViewWeightProfile? profile) =>
        $"(COALESCE({youtubeExpression}, 0) + ({NicoWeightSql($"COALESCE({youtubeExpression}, 0)", profile)} * COALESCE({nicoExpression}, 0)))";

    private readonly string _connStr;
    private readonly ApiDatabaseConnectionBudget _connectionBudget;
    private readonly RecommendationObjectCache _objectCache;
    private readonly SearchResponseCache _searchCache;
    private readonly TimeSpan _discoveryQualityMaximumAge;
    private readonly TimeSpan _audioFeatureMaximumAge;
    private readonly SemaphoreSlim _knowledgeMapCatalogLock = new(1, 1);
    private readonly SemaphoreSlim _publicationGenerationLock = new(1, 1);
    private string _publicationGeneration = "legacy";
    private long _publicationGenerationExpiresUtcTicks;

    private static long EstimateViewWeightProfileBytes(ViewWeightProfile profile) =>
        128L + profile.Bands.Count * 32L;

    private static long EstimateKnowledgeMapCatalogBytes(KnowledgeMapCatalog catalog) =>
        256L + catalog.YoutubeTopSongs.Concat(catalog.NicoTopSongs).Sum(static song =>
            128L
            + (long)song.Name.Length * sizeof(char)
            + (long)song.ArtistString.Length * sizeof(char)
            + (long)(song.ThumbUrl?.Length ?? 0) * sizeof(char));

    private static long EstimateSongInfoBytes(SongInfo info) =>
        256L
        + (long)(info.Name.Length + info.ArtistString.Length + info.SongType.Length) * sizeof(char)
        + (long)(info.ProducerIds.Length + info.VocalistIds.Length + info.RelatedTagIds.Length + info.AlbumIds.Length) * sizeof(int)
        + (info.OriginalVersionId is null ? 0 : sizeof(int));

    private static long EstimateIdArrayBytes(int[] ids) => 64L + (long)ids.Length * sizeof(int);

    private async Task<ViewWeightProfile?> LoadViewWeightProfileAsync(
        NpgsqlConnection conn,
        CancellationToken cancellationToken)
    {
        const string cacheKey = "platform_view_weight_profile";
        if (_objectCache.TryGetValue(cacheKey, out ViewWeightProfile? cached))
            return cached;

        try
        {
            await using var cmd = new NpgsqlCommand(@"
                SELECT p.fallback_weight, p.max_weight, b.youtube_min, b.applied_weight
                FROM platform_view_weight_profiles p
                LEFT JOIN platform_view_weight_bands b ON b.profile_id = p.id
                WHERE p.profile_month = (SELECT MAX(profile_month) FROM platform_view_weight_profiles)
                ORDER BY b.youtube_min", conn);
            var bands = new List<ViewWeightBand>();
            double? fallback = null;
            double maxWeight = 25.0;
            await using var reader = await cmd.ExecuteReaderAsync(cancellationToken);
            while (await reader.ReadAsync(cancellationToken))
            {
                fallback ??= reader.GetDouble(0);
                maxWeight = reader.GetDouble(1);
                if (!reader.IsDBNull(2) && !reader.IsDBNull(3))
                    bands.Add(new ViewWeightBand(reader.GetInt64(2), reader.GetDouble(3)));
            }

            if (fallback is null)
                return null;
            var profile = new ViewWeightProfile(fallback.Value, maxWeight, bands);
            _objectCache.Set(
                cacheKey,
                profile,
                TimeSpan.FromMinutes(5),
                EstimateViewWeightProfileBytes(profile));
            return profile;
        }
        catch (PostgresException) when (!cancellationToken.IsCancellationRequested)
        {
            // The API remains compatible while an older database is being migrated.
            return null;
        }
    }

    public DbService(
        IConfiguration cfg,
        ApiDatabaseConnectionBudget connectionBudget,
        RecommendationObjectCache objectCache,
        SearchResponseCache searchCache,
        IOptions<RecommenderOptions> options)
    {
        _connStr = cfg.GetConnectionString("Postgres")
            ?? throw new InvalidOperationException("ConnectionStrings:Postgres is not configured");
        _connectionBudget = connectionBudget;
        _objectCache = objectCache;
        _searchCache = searchCache;
        _discoveryQualityMaximumAge = TimeSpan.FromHours(options.Value.DiscoveryQualityMaxAgeHours);
        _audioFeatureMaximumAge = TimeSpan.FromHours(options.Value.AudioFeatureMaxAgeHours);
    }

    internal static bool IsWithinMaximumAge(
        DateTimeOffset? latest,
        DateTimeOffset now,
        TimeSpan maximumAge)
    {
        if (latest is null || maximumAge <= TimeSpan.Zero) return false;
        var age = now - latest.Value;
        return age >= TimeSpan.FromMinutes(-5) && age <= maximumAge;
    }

    private async Task<NpgsqlConnection> OpenAsync(CancellationToken cancellationToken)
    {
        var permit = await _connectionBudget.AcquireConnectionAsync(cancellationToken);
        NpgsqlConnection? conn = null;
        try
        {
            conn = new NpgsqlConnection(_connStr);
            await conn.OpenAsync(cancellationToken);
            permit?.ReleaseWhenClosed(conn);
            return conn;
        }
        catch (Exception openException)
        {
            await RethrowOpenFailureAfterCleanupAsync(openException, conn, permit);
            throw new UnreachableException();
        }
    }

    internal static async ValueTask RethrowOpenFailureAfterCleanupAsync(
        Exception openException,
        IAsyncDisposable? connection,
        IDisposable? permit)
    {
        ArgumentNullException.ThrowIfNull(openException);
        Exception? cleanupException = null;
        try
        {
            if (connection is not null)
                await connection.DisposeAsync();
        }
        catch (Exception exception)
        {
            cleanupException = exception;
        }

        try
        {
            // A provider cleanup exception or cancellation must never strand
            // a process-wide connection permit.
            permit?.Dispose();
        }
        catch (Exception exception)
        {
            cleanupException ??= exception;
        }

        if (cleanupException is not null)
        {
            try
            {
                // Preserve only a non-sensitive diagnostic type. The original
                // open/cancellation exception remains the endpoint-visible one.
                openException.Data[ConnectionCleanupExceptionDataKey] =
                    cleanupException.GetType().FullName
                    ?? cleanupException.GetType().Name;
            }
            catch
            {
                // Exception.Data is best-effort diagnostics and must not mask
                // the primary connection failure either.
            }
        }

        System.Runtime.ExceptionServices.ExceptionDispatchInfo
            .Capture(openException)
            .Throw();
        throw new UnreachableException();
    }

    internal async Task<string> GetRecommendationPublicationGenerationAsync(
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (DateTimeOffset.UtcNow.UtcTicks
            < Volatile.Read(ref _publicationGenerationExpiresUtcTicks))
        {
            return Volatile.Read(ref _publicationGeneration);
        }

        // Take the connection before the lock. The publication guard waits for this lock
        // too, so waiting here for a permit that a long ranking query holds would
        // stop every recommendation request.
        await using var conn = await OpenAsync(cancellationToken);
        await _publicationGenerationLock.WaitAsync(cancellationToken);
        try
        {
            if (DateTimeOffset.UtcNow.UtcTicks
                < Volatile.Read(ref _publicationGenerationExpiresUtcTicks))
            {
                return Volatile.Read(ref _publicationGeneration);
            }

            var generation = await ReadPublicationGenerationAsync(conn, cancellationToken);
            Volatile.Write(ref _publicationGeneration, generation);
            Volatile.Write(
                ref _publicationGenerationExpiresUtcTicks,
                DateTimeOffset.UtcNow.Add(RecommendationPublicationGenerationCacheDuration).UtcTicks);
            return generation;
        }
        finally
        {
            _publicationGenerationLock.Release();
        }
    }

    /// <summary>
    /// Reads the PostgreSQL side of the cross-store recommendation generation
    /// without consulting the process cache. Readiness uses this value to
    /// reject a coherent-looking Qdrant alias set restored from another build.
    /// </summary>
    internal async Task<string> ReadRecommendationPublicationGenerationUncachedAsync(
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        await using var conn = await OpenAsync(cancellationToken);
        return await ReadPublicationGenerationAsync(conn, cancellationToken);
    }

    private static async Task<string> ReadPublicationGenerationAsync(
        NpgsqlConnection conn,
        CancellationToken cancellationToken)
    {
        await using var cmd = new NpgsqlCommand(@"
            SELECT COALESCE(
                (
                    SELECT value
                    FROM sync_state
                    WHERE key = 'recommendation_publication_generation'
                ),
                'legacy')", conn);
        return (string)(await cmd.ExecuteScalarAsync(cancellationToken) ?? "legacy");
    }

    private static string RecommendationCacheKey(string generation, string key) =>
        $"publication:{generation}:{key}";

    internal async Task ObserveRecommendationPublicationGenerationAsync(
        string generation,
        CancellationToken cancellationToken)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(generation);
        cancellationToken.ThrowIfCancellationRequested();
        await _publicationGenerationLock.WaitAsync(cancellationToken);
        try
        {
            Volatile.Write(ref _publicationGeneration, generation);
            Volatile.Write(
                ref _publicationGenerationExpiresUtcTicks,
                DateTimeOffset.UtcNow.Add(RecommendationPublicationGenerationCacheDuration).UtcTicks);
        }
        finally
        {
            _publicationGenerationLock.Release();
        }
    }
}
