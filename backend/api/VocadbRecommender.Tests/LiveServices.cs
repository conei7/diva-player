using Npgsql;

namespace VocadbRecommender.Tests;

/// <summary>
/// Settings for tests that talk to a real PostgreSQL or Qdrant. CI starts
/// disposable services on the runner and passes their addresses; elsewhere the
/// variables are absent and the tests return early, unless
/// DIVA_REQUIRE_LIVE_SERVICES=1 turns a missing variable into a failure.
/// </summary>
internal static class LiveServices
{
    public static string? Setting(string name)
    {
        var value = Environment.GetEnvironmentVariable(name);
        if (!string.IsNullOrWhiteSpace(value))
            return value;
        if (Environment.GetEnvironmentVariable("DIVA_REQUIRE_LIVE_SERVICES") == "1")
            throw new InvalidOperationException(
                $"{name} must be set when DIVA_REQUIRE_LIVE_SERVICES=1.");
        return null;
    }

    /// <summary>
    /// Refuses anything but a diva_test* database on this machine, so a stray
    /// variable cannot point these tests at a server that matters.
    /// </summary>
    public static string? PostgresConnectionString()
    {
        var value = Setting("DIVA_TEST_POSTGRES_CONNECTION");
        if (value is null)
            return null;
        var builder = new NpgsqlConnectionStringBuilder(value);
        if (builder.Host is not ("127.0.0.1" or "localhost" or "::1"))
            throw new InvalidOperationException(
                $"Live PostgreSQL tests only run against this machine, not {builder.Host}.");
        if (builder.Database is null
            || !builder.Database.StartsWith("diva_test", StringComparison.Ordinal))
            throw new InvalidOperationException(
                "Live PostgreSQL tests need a database whose name starts with diva_test.");
        return builder.ConnectionString;
    }
}

/// <summary>
/// The live PostgreSQL tests share one database, so they run one class at a time.
/// </summary>
[CollectionDefinition(Name)]
public sealed class LivePostgresCollection
{
    public const string Name = "Live PostgreSQL";
}
