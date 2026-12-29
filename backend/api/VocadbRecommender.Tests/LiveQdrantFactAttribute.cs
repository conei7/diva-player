namespace VocadbRecommender.Tests;

/// <summary>
/// A fact that needs a live Qdrant. Without an endpoint the runner reports it
/// as skipped instead of passing it silently. CI sets
/// <see cref="RequireVariable"/> so that a missing endpoint there fails the
/// test rather than skipping it.
/// </summary>
public sealed class LiveQdrantFactAttribute : FactAttribute
{
    public const string EndpointVariable = "DIVA_TEST_QDRANT_GRPC_ENDPOINT";
    public const string RequireVariable = "DIVA_REQUIRE_LIVE_QDRANT";

    public LiveQdrantFactAttribute()
    {
        if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(EndpointVariable))
            && Environment.GetEnvironmentVariable(RequireVariable) != "1")
        {
            Skip = $"Set {EndpointVariable} to run this test against a live Qdrant.";
        }
    }

    public static string RequiredEndpoint()
    {
        var endpoint = Environment.GetEnvironmentVariable(EndpointVariable);
        Assert.False(
            string.IsNullOrWhiteSpace(endpoint),
            $"{RequireVariable}=1 requires {EndpointVariable}.");
        return endpoint!;
    }
}
