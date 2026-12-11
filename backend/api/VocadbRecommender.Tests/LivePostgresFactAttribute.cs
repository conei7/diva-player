using Npgsql;

namespace VocadbRecommender.Tests;

/// <summary>
/// A fact that needs a live PostgreSQL. Without a connection string the runner
/// reports it as skipped. CI sets <see cref="RequireVariable"/> so that a
/// missing connection string there fails the test instead.
/// </summary>
public sealed class LivePostgresFactAttribute : FactAttribute
{
    public const string ConnectionVariable = "DIVA_TEST_POSTGRES_CONNECTION";
    public const string RequireVariable = "DIVA_REQUIRE_LIVE_POSTGRES";

    public LivePostgresFactAttribute()
    {
        if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(ConnectionVariable))
            && Environment.GetEnvironmentVariable(RequireVariable) != "1")
        {
            Skip = $"Set {ConnectionVariable} to run this test against a live PostgreSQL.";
        }
    }

    /// <summary>
    /// Refuses anything but a diva_test* database on this machine, so a stray
    /// variable cannot point these tests at a server that matters.
    /// </summary>
    public static string RequiredConnectionString()
    {
        var value = Environment.GetEnvironmentVariable(ConnectionVariable);
        Assert.False(
            string.IsNullOrWhiteSpace(value),
            $"{RequireVariable}=1 requires {ConnectionVariable}.");
        var builder = new NpgsqlConnectionStringBuilder(value);
        Assert.True(
            builder.Host is "127.0.0.1" or "localhost" or "::1",
            $"Live PostgreSQL tests only run against this machine, not {builder.Host}.");
        Assert.True(
            builder.Database?.StartsWith("diva_test", StringComparison.Ordinal) == true,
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
