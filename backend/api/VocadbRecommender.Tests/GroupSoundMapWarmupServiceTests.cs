using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class GroupSoundMapWarmupServiceTests
{
    [Fact]
    public async Task Catalogue_StartsLoadingOnlyAfterTheDeferredWarmup()
    {
        var loads = 0;
        var loadStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var never = new TaskCompletionSource<GroupSoundMapCatalogue>();
        using var index = new GroupSoundMapIndex(
            _ =>
            {
                Interlocked.Increment(ref loads);
                loadStarted.TrySetResult();
                return never.Task;
            },
            new Lifetime(),
            NullLogger<GroupSoundMapIndex>.Instance);
        var warmup = new ApiWarmupState();
        warmup.Complete(1, []);
        using var service = new GroupSoundMapWarmupService(index, warmup, NullLogger<GroupSoundMapWarmupService>.Instance);

        await service.StartAsync(CancellationToken.None);
        await Task.Delay(TimeSpan.FromMilliseconds(200));
        Assert.Equal(0, Volatile.Read(ref loads));

        warmup.CompleteDeferred();
        await loadStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await service.ExecuteTask!.WaitAsync(TimeSpan.FromSeconds(10));

        Assert.Equal(1, Volatile.Read(ref loads));
        Assert.True(index.IsPreparing);
        await service.StopAsync(CancellationToken.None);
    }

    [Fact]
    public async Task Stop_BeforeTheDeferredWarmup_EndsWithoutLoading()
    {
        var loads = 0;
        using var index = new GroupSoundMapIndex(
            _ =>
            {
                Interlocked.Increment(ref loads);
                return new TaskCompletionSource<GroupSoundMapCatalogue>().Task;
            },
            new Lifetime(),
            NullLogger<GroupSoundMapIndex>.Instance);
        using var service = new GroupSoundMapWarmupService(index, new ApiWarmupState(), NullLogger<GroupSoundMapWarmupService>.Instance);

        await service.StartAsync(CancellationToken.None);
        await service.StopAsync(CancellationToken.None);

        // A stop that lands before ExecuteAsync runs cancels the task instead; both end cleanly.
        var execution = Assert.IsAssignableFrom<Task>(service.ExecuteTask);
        await execution.WaitAsync(TimeSpan.FromSeconds(10)).ContinueWith(_ => { });
        Assert.True(execution.IsCompleted);
        Assert.False(execution.IsFaulted, execution.Exception?.ToString());
        Assert.Equal(0, Volatile.Read(ref loads));
    }

    private sealed class Lifetime : IHostApplicationLifetime
    {
        public CancellationToken ApplicationStarted => CancellationToken.None;
        public CancellationToken ApplicationStopping => CancellationToken.None;
        public CancellationToken ApplicationStopped => CancellationToken.None;
        public void StopApplication() { }
    }
}
