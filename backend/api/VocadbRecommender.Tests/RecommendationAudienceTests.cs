using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class RecommendationAudienceTests
{
    [Theory]
    [InlineData(0, 0, 0.55)]
    [InlineData(999, 0, 0.65)]
    [InlineData(600, 600, 0.95)]
    [InlineData(9_999, 0, 0.95)]
    [InlineData(10_000, 0, 1.0)]
    [InlineData(0, 50_000_000, 1.0)]
    public void OnlySongsAlmostNobodyPlayedAreHeldBack(long youtube, long nico, double expected)
    {
        Assert.Equal(expected, RecommendationQuality.AudienceMultiplier(Song(1, youtube, nico)));
    }

    [Fact]
    public void LesserKnownSongWinsWhenItIsTheCloserMatch()
    {
        // Few favourites, no audio features and a reprint used to push this song below the hit.
        var lesserKnown = Song(1, 30_000, 0) with
        {
            FavoritedTimes = 0, QualityScore = 0.4, HasAudioFeatures = false, HasOriginalPv = false,
        };
        var hit = Song(2, 20_000_000, 0) with { FavoritedTimes = 100 };
        List<(int SongId, double Score)> candidates = [(1, 1.0), (2, 0.8)];

        Assert.Equal(2, RecommendationQuality.ApplyEvidencePenalty(candidates, [lesserKnown, hit])[0].SongId);
        Assert.Equal(1, RecommendationQuality.ApplyAudienceCorrection(candidates, [lesserKnown, hit])[0].SongId);
    }

    [Fact]
    public void CorrectionKeepsUnknownCandidatesAndBreaksTiesById()
    {
        var result = RecommendationQuality.ApplyAudienceCorrection(
            [(9, 0.5), (3, 1.0), (2, 1.0)], [Song(2, 10_000, 0), Song(3, 10_000, 0)]);
        Assert.Equal([2, 3, 9], result.Select(item => item.SongId));
        Assert.Equal(0.5, result[2].Score);
    }

    [Theory]
    // Many YouTube plays, hardly any on Niconico, few favourites.
    [InlineData(47_140_000, 1_092_000, 41, 0.4)]
    [InlineData(6_570_000, 7_000, 3, 0.4)]
    // The same plays with the usual number of favourites.
    [InlineData(38_560_000, 1_007_000, 115, 1.0)]
    [InlineData(19_010_000, 0, 67, 1.0)]
    // Played on Niconico as well.
    [InlineData(10_000_000, 400_000, 0, 1.0)]
    [InlineData(143_270_000, 5_424_000, 10, 1.0)]
    // Not a hit.
    [InlineData(499_999, 0, 0, 1.0)]
    public void RecentHitsOnlyOnYoutubeWithFewFavouritesAreHeldBack(
        long youtube, long nico, int favourites, double expected)
    {
        var song = Song(1, youtube, nico) with { FavoritedTimes = favourites };
        Assert.Equal(expected, RecommendationQuality.YoutubeOnlyHitMultiplier(song), 6);
        Assert.Equal(expected, RecommendationQuality.AudienceMultiplier(song), 6);
        Assert.Equal(expected, RecommendationQuality.EvidenceMultiplier(song)
            / RecommendationQuality.EvidenceMultiplier(song with { SongType = "Cover" }), 6);
    }

    [Fact]
    public void OlderSongsCoversAndUndatedSongsAreNotHeldBackAsHits()
    {
        var hit = Song(1, 47_140_000, 0) with { FavoritedTimes = 1 };
        Assert.Equal(1.0, RecommendationQuality.YoutubeOnlyHitMultiplier(hit with { PublishDate = new DateTime(2022, 12, 31) }));
        Assert.Equal(1.0, RecommendationQuality.YoutubeOnlyHitMultiplier(hit with { PublishDate = null }));
        Assert.Equal(1.0, RecommendationQuality.YoutubeOnlyHitMultiplier(hit with { SongType = "Cover" }));
    }

    private static SongInfo Song(int id, long youtubeViews, long nicoViews) => new(
        Id: id, Name: $"Song {id}", ArtistString: "Artist",
        LengthSeconds: 180, SongType: "Original", FavoritedTimes: 10,
        StateCluster: -1, ProducerIds: [id], VocalistIds: [100],
        YoutubeViews: youtubeViews, NicoViews: nicoViews, PublishDate: new DateTime(2026, 10, 1),
        RelatedTagIds: [], AlbumIds: [], HasCoreVoiceSynthVocalist: true,
        HasPlayablePv: true, DiscoveryEligible: true, QualityScore: 1,
        HasAudioFeatures: true, HasOriginalPv: true);
}
