using Npgsql;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// The API half of the recommendation publication lock, against a real
/// PostgreSQL. The pipeline takes the same advisory key exclusively while it
/// publishes; diva-data-pipeline's test_live_locks_and_aliases.py tests that
/// half. The probe session below plays the pipeline.
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class RecommendationPublicationGuardLiveTests : IDisposable
{
    // PUBLICATION_ADVISORY_LOCK_NAME in the pipeline's
    // ml_pipeline/utils/publication_transaction.py.
    private const string PipelineLockName = "diva-recommendation-publication-v1";

    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(30));

    public void Dispose() => _timeout.Dispose();

    [Fact]
    public void LockName_MatchesThePipeline() =>
        Assert.Equal(PipelineLockName, RecommendationPublicationGuard.AdvisoryLockName);

    [LivePostgresFact]
    public async Task Lease_SharesWithOtherReaders_AndHoldsOffPublicationUntilReleased()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await using var probe = await OpenProbeAsync(connectionString);
        await ResetStateAsync(probe);
        var observed = new List<string>();
        await using var guard = CreateGuard(connectionString, observed);

        var lease = Assert.IsType<RecommendationPublicationLease>(
            await guard.TryEnterAsync(_timeout.Token));
        Assert.Equal(["legacy"], observed);
        Assert.False(await TryLockAsync(probe, exclusive: true));
        // Another API slot can still read.
        Assert.True(await TryLockAsync(probe, exclusive: false));
        await UnlockAsync(probe, exclusive: false);

        await lease.DisposeAsync();
        Assert.Equal(0, await CountSharedLocksAsync(probe, granted: true));
        Assert.True(await TryLockAsync(probe, exclusive: true));
        await UnlockAsync(probe, exclusive: true);
    }

    [LivePostgresFact]
    public async Task Lease_ObservesThePublishedGeneration()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await using var probe = await OpenProbeAsync(connectionString);
        await ResetStateAsync(probe);
        await ExecuteAsync(probe, @"
            INSERT INTO sync_state (key, value)
            VALUES ('recommendation_publication_generation', 'basis-live:build-2')");
        var observed = new List<string>();
        await using var guard = CreateGuard(connectionString, observed);

        var lease = Assert.IsType<RecommendationPublicationLease>(
            await guard.TryEnterAsync(_timeout.Token));
        Assert.Equal(["basis-live:build-2"], observed);
        await lease.DisposeAsync();
    }

    [LivePostgresFact]
    public async Task PublicationMarker_TurnsReadersAway_WithoutKeepingTheLock()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await using var probe = await OpenProbeAsync(connectionString);
        await ResetStateAsync(probe);
        await ExecuteAsync(probe, @"
            INSERT INTO sync_state (key, value)
            VALUES ('recommendation_publication_in_progress', 'live-test')");
        var observed = new List<string>();
        await using var guard = CreateGuard(connectionString, observed);

        Assert.Null(await guard.TryEnterAsync(_timeout.Token));
        Assert.Empty(observed);
        Assert.Equal(0, await CountSharedLocksAsync(probe, granted: true));
        Assert.True(await TryLockAsync(probe, exclusive: true));
        await UnlockAsync(probe, exclusive: true);
    }

    [LivePostgresFact]
    public async Task RunningPublication_HoldsNewReaders_UntilItEnds()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await using var probe = await OpenProbeAsync(connectionString);
        await ResetStateAsync(probe);
        await using var guard = CreateGuard(connectionString, []);

        Assert.True(await TryLockAsync(probe, exclusive: true));
        var entering = guard.TryEnterAsync(_timeout.Token);
        await WaitForSharedLocksAsync(probe, granted: false, expected: 1);
        Assert.False(entering.IsCompleted);

        await UnlockAsync(probe, exclusive: true);
        var lease = Assert.IsType<RecommendationPublicationLease>(await entering);
        Assert.Equal(1, await CountSharedLocksAsync(probe, granted: true));
        await lease.DisposeAsync();
        Assert.Equal(0, await CountSharedLocksAsync(probe, granted: true));
    }

    [LivePostgresFact]
    public async Task CancelledReader_LeavesNoLockBehind()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        await using var probe = await OpenProbeAsync(connectionString);
        await ResetStateAsync(probe);
        // Npgsql 8 drops a cancellation that arrives before it has read the
        // reply to the reset (DISCARD ALL) it sends ahead of the first command
        // on a reused pooled connection, and the probe can see the lock wait
        // before that. An unpooled connection sends no reset.
        var unpooled = new NpgsqlConnectionStringBuilder(connectionString) { Pooling = false };
        await using var guard = CreateGuard(unpooled.ConnectionString, []);

        Assert.True(await TryLockAsync(probe, exclusive: true));
        using var cancellation = new CancellationTokenSource();
        var entering = guard.TryEnterAsync(cancellation.Token);
        await WaitForSharedLocksAsync(probe, granted: false, expected: 1);

        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => entering);
        await WaitForSharedLocksAsync(probe, granted: false, expected: 0);
        Assert.Equal(0, await CountSharedLocksAsync(probe, granted: true));

        // The guard recovers once the publication ends.
        await UnlockAsync(probe, exclusive: true);
        var lease = Assert.IsType<RecommendationPublicationLease>(
            await guard.TryEnterAsync(_timeout.Token));
        await lease.DisposeAsync();
    }

    private static RecommendationPublicationGuard CreateGuard(
        string connectionString,
        List<string> observed) =>
        new(
            cancellationToken => RecommendationPublicationGuard.OpenPostgresSessionAsync(
                connectionString,
                cancellationToken),
            (generation, _) =>
            {
                lock (observed)
                    observed.Add(generation);
                return Task.CompletedTask;
            });

    private async Task<NpgsqlConnection> OpenProbeAsync(string connectionString)
    {
        // Unpooled, so closing it ends the session and any lock a failed
        // assertion left behind.
        var builder = new NpgsqlConnectionStringBuilder(connectionString) { Pooling = false };
        var connection = new NpgsqlConnection(builder.ConnectionString);
        await connection.OpenAsync(_timeout.Token);
        return connection;
    }

    private Task ResetStateAsync(NpgsqlConnection connection) =>
        ExecuteAsync(connection, @"
            CREATE TABLE IF NOT EXISTS sync_state (
                key         TEXT PRIMARY KEY,
                value       TEXT,
                updated_at  TIMESTAMPTZ DEFAULT now()
            );
            DELETE FROM sync_state
            WHERE key IN (
                'recommendation_publication_in_progress',
                'recommendation_publication_generation')");

    private async Task ExecuteAsync(NpgsqlConnection connection, string sql)
    {
        await using var command = new NpgsqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync(_timeout.Token);
    }

    private async Task<bool> TryLockAsync(NpgsqlConnection connection, bool exclusive)
    {
        var function = exclusive ? "pg_try_advisory_lock" : "pg_try_advisory_lock_shared";
        await using var command = new NpgsqlCommand(
            $"SELECT {function}(hashtextextended($1, 0))", connection);
        command.Parameters.AddWithValue(PipelineLockName);
        return (bool)(await command.ExecuteScalarAsync(_timeout.Token))!;
    }

    private async Task UnlockAsync(NpgsqlConnection connection, bool exclusive)
    {
        var function = exclusive ? "pg_advisory_unlock" : "pg_advisory_unlock_shared";
        await using var command = new NpgsqlCommand(
            $"SELECT {function}(hashtextextended($1, 0))", connection);
        command.Parameters.AddWithValue(PipelineLockName);
        Assert.True((bool)(await command.ExecuteScalarAsync(_timeout.Token))!);
    }

    /// <summary>Shared advisory locks in this database, held or awaited.</summary>
    private async Task<int> CountSharedLocksAsync(NpgsqlConnection connection, bool granted)
    {
        await using var command = new NpgsqlCommand(@"
            SELECT count(*)
            FROM pg_locks
            WHERE locktype = 'advisory'
              AND objsubid = 1
              AND mode = 'ShareLock'
              AND granted = $1
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
            connection);
        command.Parameters.AddWithValue(granted);
        return Convert.ToInt32(await command.ExecuteScalarAsync(_timeout.Token));
    }

    private async Task WaitForSharedLocksAsync(
        NpgsqlConnection connection,
        bool granted,
        int expected)
    {
        while (await CountSharedLocksAsync(connection, granted) != expected)
            await Task.Delay(50, _timeout.Token);
    }
}
