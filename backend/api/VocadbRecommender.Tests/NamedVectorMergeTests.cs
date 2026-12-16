using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class NamedVectorMergeTests
{
    private static Dictionary<ulong, double> Scores(params (ulong Id, double Score)[] values) =>
        values.ToDictionary(value => value.Id, value => value.Score);

    [Fact]
    public void MissingSide_IsChargedThatListsLowestScore()
    {
        // Audio scores sit near 0.95 while meta scores sit lower. Song 2 is only
        // a meta neighbour and song 3 only an audio neighbour.
        var audio = Scores((1, 0.96), (3, 0.97), (4, 0.93));
        var meta = Scores((1, 0.80), (2, 0.85), (5, 0.70));

        var merged = QdrantService.MergeNamedVectorScores(
            audio, meta, new HashSet<int>(), 0.4, 0.6, 0, 10);

        var byId = merged.ToDictionary(item => item.SongId, item => item.Score);
        Assert.Equal(0.4 * 0.93 + 0.6 * 0.85, byId[2], 10);
        Assert.Equal(0.4 * 0.97 + 0.6 * 0.70, byId[3], 10);
        Assert.Equal(0.4 * 0.96 + 0.6 * 0.80, byId[1], 10);
        // The strong meta neighbour is no longer outranked by an audio-only one.
        Assert.Equal(new[] { 2, 1, 3, 4, 5 }, merged.Select(item => item.SongId));
    }

    [Fact]
    public void SeedWithoutAudio_UsesMetaScoresOnly()
    {
        var meta = Scores((7, 0.81), (8, 0.74));

        var merged = QdrantService.MergeNamedVectorScores(
            new Dictionary<ulong, double>(), meta, new HashSet<int>(), 0.4, 0.6, 0, 10);

        Assert.Equal(new[] { 7, 8 }, merged.Select(item => item.SongId));
        Assert.Equal(0.81, merged[0].Score, 10);
        Assert.Equal(0.74, merged[1].Score, 10);
    }

    [Fact]
    public void ExcludedIds_OffsetAndTopK_AreApplied()
    {
        var audio = Scores((1, 0.99), (2, 0.98), (3, 0.97), (4, 0.96));
        var meta = Scores((1, 0.99), (2, 0.98), (3, 0.97), (4, 0.96));

        var merged = QdrantService.MergeNamedVectorScores(
            audio, meta, new HashSet<int> { 1 }, 0.4, 0.6, 1, 2);

        Assert.Equal(new[] { 3, 4 }, merged.Select(item => item.SongId));
    }
}
