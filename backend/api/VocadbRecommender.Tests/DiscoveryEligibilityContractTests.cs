using System.Text.Json;
using Microsoft.AspNetCore.Http;

namespace VocadbRecommender.Tests;

public sealed class DiscoveryEligibilityContractTests
{
    [Fact]
    public void Response_PreservesEligibleCoverAndFailsClosedForExcludedOrMissingRows()
    {
        var items = SongReadEndpoints.BuildDiscoveryEligibilityItems(
            [566566, 933455, 123456],
            new Dictionary<int, bool>
            {
                [566566] = true,
                [933455] = false,
            });

        Assert.Collection(
            items,
            item =>
            {
                Assert.Equal(566566, item.SongId);
                Assert.True(item.DiscoveryEligible);
            },
            item =>
            {
                Assert.Equal(933455, item.SongId);
                Assert.False(item.DiscoveryEligible);
            },
            item =>
            {
                Assert.Equal(123456, item.SongId);
                Assert.False(item.DiscoveryEligible);
            });
    }

    // RecommendationSqlLiveTests runs the database lookup itself. None of the
    // requests below reach the database, so the service is left null.

    [Fact]
    public async Task Endpoint_RejectsMoreThanFiveHundredIdsAndIsNotCached()
    {
        var httpContext = new DefaultHttpContext();

        var result = await SongReadEndpoints.GetDiscoveryEligibilityAsync(
            string.Join(',', Enumerable.Range(1, 501)),
            null!,
            httpContext,
            CancellationToken.None);

        Assert.Equal(400, ((IStatusCodeHttpResult)result).StatusCode);
        Assert.Equal("no-store", httpContext.Response.Headers.CacheControl.ToString());
    }

    // Five hundred entries is the limit, not past it. Ids that are not
    // positive numbers are dropped before the database is asked.
    public static TheoryData<string> IdsWithoutUsableSongs() => new()
    {
        "",
        "0,-3,abc",
        string.Join(',', Enumerable.Repeat("0", 500)),
    };

    [Theory]
    [MemberData(nameof(IdsWithoutUsableSongs))]
    public async Task Endpoint_AnswersWithoutUsableIdsWithAnUncachedEmptyList(string ids)
    {
        var httpContext = new DefaultHttpContext();

        var result = await SongReadEndpoints.GetDiscoveryEligibilityAsync(
            ids,
            null!,
            httpContext,
            CancellationToken.None);

        Assert.Equal(200, ((IStatusCodeHttpResult)result).StatusCode);
        Assert.Equal(
            """{"items":[]}""",
            JsonSerializer.Serialize(((IValueHttpResult)result).Value));
        Assert.Equal("no-store", httpContext.Response.Headers.CacheControl.ToString());
    }
}
