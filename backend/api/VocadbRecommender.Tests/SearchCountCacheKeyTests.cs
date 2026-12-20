using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class SearchCountCacheKeyTests
{
    private const string Where = "WHERE a = ANY($1) AND b >= $2";

    [Fact]
    public void SameFilter_GivesSameKey()
    {
        var first = DbService.SearchCountCacheKey(Where, [new[] { 1, 2 }, 100]);
        var second = DbService.SearchCountCacheKey(Where, [new[] { 1, 2 }, 100]);

        Assert.Equal(first, second);
    }

    [Fact]
    public void DifferentValuesOrClause_GiveDifferentKeys()
    {
        var baseline = DbService.SearchCountCacheKey(Where, [new[] { 1, 2 }, 100]);

        Assert.NotEqual(baseline, DbService.SearchCountCacheKey(Where, [new[] { 1, 3 }, 100]));
        Assert.NotEqual(baseline, DbService.SearchCountCacheKey(Where, [new[] { 12 }, 100]));
        Assert.NotEqual(baseline, DbService.SearchCountCacheKey(Where, [new[] { 1, 2 }, 101]));
        Assert.NotEqual(baseline, DbService.SearchCountCacheKey(Where, [new[] { 1, 2 }, "100"]));
        Assert.NotEqual(baseline, DbService.SearchCountCacheKey("WHERE a = ANY($1) AND b <= $2", [new[] { 1, 2 }, 100]));
    }
}
