using Npgsql;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

/// <summary>
/// The pipeline rewrites only changed discovery quality rows and records a
/// finished run in sync_state. The health check must count that record, or a
/// day with no changed row would look stale.
/// </summary>
[Collection(LivePostgresCollection.Name)]
[Trait("Category", "ExternalIntegration")]
public sealed class DiscoveryQualityHealthLiveTests : IDisposable
{
    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(60));

    public void Dispose() => _timeout.Dispose();

    [LivePostgresFact]
    public async Task LatestComputedAt_CountsTheFinishedRunRecord()
    {
        var connectionString = LivePostgresFactAttribute.RequiredConnectionString();
        var db = LivePostgres.CreateService(connectionString);
        try
        {
            // A run that finished after every row's computed_at wins.
            var finishedAt = await ReadTimeAsync(connectionString, $@"
                INSERT INTO sync_state (key, value, updated_at)
                VALUES ('{DbService.DiscoveryQualityCompletedAtSyncKey}', 'test',
                        now() + INTERVAL '1 day')
                ON CONFLICT (key) DO UPDATE
                SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
                RETURNING updated_at");
            var withRecord = await db.CheckDiscoveryQualityAsync(_timeout.Token);
            Assert.Equal(finishedAt, withRecord.LatestComputedAt);

            // Without the record the newest row decides, as before.
            await LivePostgres.ExecuteAsync(connectionString, DeleteRecordSql, _timeout.Token);
            var newestRow = await ReadTimeAsync(
                connectionString,
                "SELECT MAX(computed_at) FROM song_discovery_quality");
            var withoutRecord = await db.CheckDiscoveryQualityAsync(_timeout.Token);
            Assert.Equal(newestRow, withoutRecord.LatestComputedAt);
        }
        finally
        {
            await LivePostgres.ExecuteAsync(connectionString, DeleteRecordSql, _timeout.Token);
        }
    }

    private static readonly string DeleteRecordSql =
        $"DELETE FROM sync_state WHERE key = '{DbService.DiscoveryQualityCompletedAtSyncKey}'";

    private async Task<DateTimeOffset?> ReadTimeAsync(string connectionString, string sql)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(_timeout.Token);
        await using var command = new NpgsqlCommand(sql, connection);
        await using var reader = await command.ExecuteReaderAsync(_timeout.Token);
        Assert.True(await reader.ReadAsync(_timeout.Token));
        return reader.IsDBNull(0) ? null : reader.GetFieldValue<DateTimeOffset>(0);
    }
}
