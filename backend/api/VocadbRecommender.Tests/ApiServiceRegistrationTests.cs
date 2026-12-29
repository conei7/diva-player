using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Options;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class ApiServiceRegistrationTests
{
    [Theory]
    [InlineData(typeof(ApiWarmupService))]
    [InlineData(typeof(RecommendationSeedWarmer))]
    [InlineData(typeof(ApiReadinessProbeService))]
    [InlineData(typeof(ApiOperationalHealthProbeService))]
    [InlineData(typeof(ApiRuntimeTelemetryService))]
    public void BackgroundServices_AreRegisteredAsHostedServices(Type implementation)
    {
        var services = Register(new());

        Assert.Single(
            services,
            descriptor => descriptor.ServiceType == typeof(IHostedService)
                && descriptor.ImplementationType == implementation);
    }

    [Theory]
    [InlineData(typeof(SearchResponseCache))]
    [InlineData(typeof(RecommendationObjectCache))]
    [InlineData(typeof(RecommendationResultCache))]
    [InlineData(typeof(DbService))]
    [InlineData(typeof(RecommendationPublicationGuard))]
    [InlineData(typeof(QdrantService))]
    [InlineData(typeof(ApiMaintenanceExecutionGate))]
    [InlineData(typeof(ApiWarmupState))]
    [InlineData(typeof(ApiReadinessProbeState))]
    [InlineData(typeof(ApiOperationalHealthProbeState))]
    public void SharedState_IsOneSingletonPerProcess(Type serviceType)
    {
        var services = Register(new());

        var descriptor = Assert.Single(services, candidate => candidate.ServiceType == serviceType);
        Assert.Equal(ServiceLifetime.Singleton, descriptor.Lifetime);
    }

    [Fact]
    public void Caches_DoNotShareAnUnboundedMemoryCache()
    {
        var services = Register(new());

        Assert.DoesNotContain(services, descriptor => descriptor.ServiceType == typeof(IMemoryCache));
    }

    [Fact]
    public void DefaultOptions_PassValidation()
    {
        using var provider = Register(new()).BuildServiceProvider();

        var options = provider.GetRequiredService<IOptions<RecommenderOptions>>().Value;

        Assert.Equal(64, options.SearchCacheSizeMiB);
        Assert.Equal(160, options.ObjectCacheSizeMiB);
    }

    [Fact]
    public void CacheEntryLimit_MayEqualTheCacheSize()
    {
        using var provider = Register(new()
        {
            ["Recommender:SearchCacheEntrySizeMiB"] = "64",
            ["Recommender:ObjectCacheEntrySizeMiB"] = "160",
        }).BuildServiceProvider();

        var options = provider.GetRequiredService<IOptions<RecommenderOptions>>().Value;

        Assert.Equal(options.SearchCacheSizeMiB, options.SearchCacheEntrySizeMiB);
        Assert.Equal(options.ObjectCacheSizeMiB, options.ObjectCacheEntrySizeMiB);
    }

    [Theory]
    [InlineData("SearchCacheEntrySizeMiB", "65", "SearchCacheEntrySizeMiB")]
    [InlineData("ObjectCacheEntrySizeMiB", "161", "ObjectCacheEntrySizeMiB")]
    [InlineData("SearchCacheSizeMiB", "0", "SearchCacheSizeMiB")]
    [InlineData("ObjectCacheSizeMiB", "0", "ObjectCacheSizeMiB")]
    [InlineData("CollectionAudio", "songs_v2_active", "collection names must be non-empty and distinct")]
    [InlineData("CollectionHybrid", " ", "collection names must be non-empty and distinct")]
    [InlineData("QdrantEndpoint", "http://user:secret@localhost:6333", "Qdrant endpoints")]
    [InlineData("QdrantRestEndpoint", "ftp://localhost:6333", "Qdrant endpoints")]
    [InlineData("DiscoveryQualityMaxAgeHours", "337", "DiscoveryQualityMaxAgeHours")]
    [InlineData("AudioFeatureMaxAgeHours", "0", "AudioFeatureMaxAgeHours")]
    public void InvalidOptions_AreRejected(string key, string value, string expectedMessage)
    {
        using var provider = Register(new() { [$"Recommender:{key}"] = value }).BuildServiceProvider();

        var error = Assert.Throws<OptionsValidationException>(
            () => provider.GetRequiredService<IOptions<RecommenderOptions>>().Value);

        Assert.Contains(error.Failures, failure => failure.Contains(expectedMessage, StringComparison.Ordinal));
    }

    private static ServiceCollection Register(Dictionary<string, string?> settings)
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(settings)
            .Build();
        var services = new ServiceCollection();
        services.AddDivaApiServices(configuration);
        return services;
    }
}
