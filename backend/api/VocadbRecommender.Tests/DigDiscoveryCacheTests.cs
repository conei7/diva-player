using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class DigDiscoveryCacheTests
{
    [Fact]
    public void ExclusionFingerprint_IgnoresOrderAndDuplicates()
    {
        Assert.Equal(
            DigDiscoveryService.ExclusionFingerprint([3, 1, 2]),
            DigDiscoveryService.ExclusionFingerprint([1, 2, 3, 2]));
    }

    [Fact]
    public void ExclusionFingerprint_SeparatesDifferentExclusions()
    {
        var empty = DigDiscoveryService.ExclusionFingerprint([]);
        var one = DigDiscoveryService.ExclusionFingerprint([1]);
        var other = DigDiscoveryService.ExclusionFingerprint([1, 2]);

        Assert.Equal(32, empty.Length);
        Assert.NotEqual(empty, one);
        Assert.NotEqual(one, other);
    }
}
