namespace VocadbRecommender.Services;

/// <summary>
/// Starts loading the group sound map's audio catalogue once the API has warmed up. The
/// catalogue is a full scan of the audio vectors (24 to 36 seconds on the SBC); loaded on
/// demand, the first listener after every restart or rolling deployment waited for it. The
/// index still loads only once and refreshes on use; this only asks for the first load.
/// </summary>
internal sealed class GroupSoundMapWarmupService(
    GroupSoundMapIndex index,
    ApiWarmupState warmup,
    ILogger<GroupSoundMapWarmupService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            // After Home's rankings, so the scan never competes with readiness or with them.
            await warmup.DeferredCompletion.WaitAsync(stoppingToken);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            return;
        }

        try
        {
            index.GetOrStart()?.Dispose();
            logger.LogInformation("group_sound_map_warmup_started");
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger.LogWarning(exception, "group_sound_map_warmup_failed");
        }
    }
}
