namespace VocadbRecommender.Services;

/// <summary>
/// Normalized ranking inputs shared by the cache identity and SQL execution.
/// </summary>
internal sealed record RankingRequest(
    int Days,
    int Start,
    int MaxResults,
    string Mode,
    string Ranking,
    int Seed,
    bool Debug,
    long MinYoutubeViews,
    long MinNicoViews,
    string[] ExcludedSongTypes)
{
    public string CacheKey =>
        $"trending:{Mode}:{Ranking}:{Seed}:{Debug}:{Days}:{Start}:{MaxResults}:{MinYoutubeViews}:{MinNicoViews}:{string.Join(',', ExcludedSongTypes)}";

    /// <summary>
    /// Every page of one ranking shares this list (no start or size). It is
    /// read through <see cref="WithoutGlobalFilters"/>, so filter settings
    /// share it too.
    /// </summary>
    public string RankedListCacheKey(int depth) =>
        $"trending-list:v2:{depth}:{Mode}:{Ranking}:{Seed}:{Debug}:{Days}:{MinYoutubeViews}:{MinNicoViews}:{string.Join(',', ExcludedSongTypes)}";

    public bool HasGlobalFilters =>
        MinYoutubeViews > 0 || MinNicoViews > 0 || ExcludedSongTypes.Length > 0;

    public RankingRequest WithoutGlobalFilters() =>
        this with { MinYoutubeViews = 0, MinNicoViews = 0, ExcludedSongTypes = [] };

    public static RankingRequest Create(
        int days,
        int start,
        int maxResults,
        string? mode,
        string? ranking,
        int seed,
        bool debug,
        long? minYoutubeViews,
        long? minNicoViews,
        IReadOnlyCollection<string>? excludedSongTypes)
    {
        var normalizedMode = mode switch
        {
            "alltime" => "alltime",
            "weekly" => "weekly",
            "pace" or "popular" => "pace",
            "surge" => "surge",
            "recent" => "recent",
            "deep" => "deep",
            // The old implicit growth feed performs a full history scan and is
            // not used by any current Home category. Treat omitted, legacy
            // `growth`, and unknown values as the bounded playback-pace feed so
            // the endpoint remains useful instead of timing out on a cold API.
            _ => "pace",
        };
        var normalizedExcludedTypes = (excludedSongTypes ?? [])
            .Where(type => !string.IsNullOrWhiteSpace(type))
            .Distinct(StringComparer.Ordinal)
            .Order(StringComparer.Ordinal)
            .ToArray();
        var normalizedDays = normalizedMode switch
        {
            "weekly" or "surge" => 7,
            _ => 30,
        };
        var normalizedSeed = normalizedMode is "alltime" or "weekly" or "pace" or "surge" or "recent"
            ? 0
            : Math.Clamp(seed, 0, 63);
        var normalizedRanking = normalizedMode == "surge" && ranking == "legacy"
            ? "legacy"
            : "quality";

        return new RankingRequest(
            Days: normalizedDays,
            Start: Math.Max(0, start),
            MaxResults: Math.Clamp(maxResults, 1, 100),
            Mode: normalizedMode,
            Ranking: normalizedRanking,
            Seed: normalizedSeed,
            Debug: normalizedMode == "surge" && debug,
            MinYoutubeViews: minYoutubeViews is > 0 ? minYoutubeViews.Value : 0,
            MinNicoViews: minNicoViews is > 0 ? minNicoViews.Value : 0,
            ExcludedSongTypes: normalizedExcludedTypes);
    }
}
