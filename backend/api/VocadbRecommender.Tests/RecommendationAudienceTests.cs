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
        var hit = Song(2, 20_000_000, 0);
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

    private static SongInfo Song(int id, long youtubeViews, long nicoViews) => new(
        Id: id, Name: $"Song {id}", ArtistString: "Artist",
        LengthSeconds: 180, SongType: "Original", FavoritedTimes: 10,
        StateCluster: -1, ProducerIds: [id], VocalistIds: [100],
        YoutubeViews: youtubeViews, NicoViews: nicoViews, PublishDate: new DateTime(2026, 10, 1),
        RelatedTagIds: [], AlbumIds: [], HasCoreVoiceSynthVocalist: true,
        HasPlayablePv: true, DiscoveryEligible: true, QualityScore: 1,
        HasAudioFeatures: true, HasOriginalPv: true);
}
