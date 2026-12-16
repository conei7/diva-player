using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class MarkovReweightTests
{
    private static SongInfo Song(int id, int state) => new(
        id, $"song {id}", "artist", 200, "Original", 0, state,
        [], [], 0, 0, null, [], [], true, true, true, 1.0, true, true);

    private static readonly Dictionary<int, double> Transitions = new()
    {
        [1] = 0.30,
        [2] = 0.20,
        [3] = 0.05,
    };

    [Fact]
    public void SameState_IsTreatedLikeTheStrongestTransition()
    {
        // The matrix has no 0 -> 0 entry. Song 10 shares the seed state and
        // used to fall outside the allowed states and be multiplied by 0.6.
        var candidates = new List<(int SongId, double Score)> { (10, 0.80), (11, 0.80), (12, 0.80) };
        var infos = new[] { Song(10, 0), Song(11, 1), Song(12, 3) };

        var result = MarkovService.Reweight(0, Transitions, 2, candidates, infos)
            .ToDictionary(item => item.SongId, item => item.Score);

        Assert.Equal(0.80 * (1.0 + 0.30 * 0.5), result[10], 10);
        Assert.Equal(0.80 * (1.0 + 0.30 * 0.5), result[11], 10);
        Assert.Equal(0.80 * 0.6, result[12], 10);
    }

    [Fact]
    public void UnknownStatesAndMissingInfo_KeepTheirScore()
    {
        var candidates = new List<(int SongId, double Score)> { (20, 0.70), (21, 0.65) };
        var infos = new[] { Song(20, -1) };

        var result = MarkovService.Reweight(0, Transitions, 2, candidates, infos);

        Assert.Equal(new[] { 20, 21 }, result.Select(item => item.SongId));
        Assert.Equal(0.70, result[0].Score, 10);
        Assert.Equal(0.65, result[1].Score, 10);
    }
}
