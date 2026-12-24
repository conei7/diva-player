namespace VocadbRecommender.Services;

/// <summary>
/// Soft confidence adjustment for proactive recommendations.
/// Similarity is still useful when a song is obscure or partially indexed, but
/// candidates with little supporting evidence should not outrank well-supported
/// songs solely because their tags happen to overlap.
/// </summary>
public static class RecommendationQuality
{
    public static double EvidenceMultiplier(SongInfo song)
    {
        var quality = Math.Clamp(song.QualityScore, 0.0, 1.0);
        var multiplier = 0.55 + quality * 0.45;

        // Missing audio removes an independent similarity signal. Keep the
        // candidate eligible, but make metadata-only matches clearly softer.
        if (!song.HasAudioFeatures) multiplier *= 0.62;

        // An Original PV is a useful identity/availability signal. Reprints
        // and other PVs remain valid, just with less confidence.
        if (!song.HasOriginalPv) multiplier *= 0.88;

        var totalViews = Math.Max(0L, song.YoutubeViews) + Math.Max(0L, song.NicoViews);
        multiplier *= totalViews switch
        {
            0 => 0.55,
            < 1_000 => 0.65,
            < 10_000 => 0.82,
            < 100_000 => 0.93,
            _ => 1.0,
        };

        if (song.FavoritedTimes <= 0) multiplier *= 0.92;
        return Math.Clamp(multiplier, 0.25, 1.0) * YoutubeOnlyHitMultiplier(song);
    }

    public static List<(int SongId, double Score)> ApplyEvidencePenalty(
        IEnumerable<(int SongId, double Score)> candidates,
        IEnumerable<SongInfo> candidateInfos) =>
        Reweight(candidates, candidateInfos, EvidenceMultiplier);

    /// <summary>
    /// The popularity correction in the song recommendations. Songs almost
    /// nobody has played stay behind better-known matches of similar strength;
    /// from 10,000 plays on, a song competes on similarity alone. Missing audio
    /// features, a missing original PV and few favourites mostly mean that a song
    /// is less known, so they are not counted against it again here.
    /// </summary>
    public static double AudienceMultiplier(SongInfo song)
    {
        var totalViews = Math.Max(0L, song.YoutubeViews) + Math.Max(0L, song.NicoViews);
        var multiplier = totalViews switch
        {
            0 => 0.55,
            < 1_000 => 0.65,
            < 10_000 => 0.95,
            _ => 1.0,
        };
        return multiplier * YoutubeOnlyHitMultiplier(song);
    }

    private static readonly DateTime YoutubeOnlyHitsSince = new(2023, 1, 1);

    /// <summary>
    /// Holds back recent songs that spread as short clips: many YouTube plays, few on
    /// Niconico, and far fewer VocaDB favourites than songs with as many plays usually have.
    /// All three must hold. Covers are left out because their favourites go to the original.
    /// Thresholds were read off the 2023-2026 catalogue on 2026-12-25; a well-liked song
    /// with 1.7 million plays has about 21 favourites.
    /// </summary>
    public static double YoutubeOnlyHitMultiplier(SongInfo song)
    {
        if (song.YoutubeViews < 500_000
            || song.PublishDate is not { } published || published < YoutubeOnlyHitsSince
            || song.SongType is "Cover" or "MusicPV" or "Instrumental"
            || song.NicoViews >= 2_000_000
            || song.NicoViews >= song.YoutubeViews * 0.04) return 1.0;

        var expectedFavorites = 21.0 * Math.Pow(song.YoutubeViews / 1_700_000.0, 0.55);
        var support = Math.Max(0, song.FavoritedTimes) / expectedFavorites;
        // Full effect at 35% of the usual favourites or less, none from 70% on.
        return 0.4 + 0.6 * Math.Clamp((support - 0.35) / 0.35, 0.0, 1.0);
    }

    public static List<(int SongId, double Score)> ApplyAudienceCorrection(
        IEnumerable<(int SongId, double Score)> candidates,
        IEnumerable<SongInfo> candidateInfos) =>
        Reweight(candidates, candidateInfos, AudienceMultiplier);

    private static List<(int SongId, double Score)> Reweight(
        IEnumerable<(int SongId, double Score)> candidates,
        IEnumerable<SongInfo> candidateInfos,
        Func<SongInfo, double> multiplier)
    {
        var infoMap = candidateInfos.ToDictionary(info => info.Id);
        return candidates
            .Select(candidate => infoMap.TryGetValue(candidate.SongId, out var info)
                ? (candidate.SongId, Score: candidate.Score * multiplier(info))
                : candidate)
            .OrderByDescending(candidate => candidate.Score)
            .ThenBy(candidate => candidate.SongId)
            .ToList();
    }
}
