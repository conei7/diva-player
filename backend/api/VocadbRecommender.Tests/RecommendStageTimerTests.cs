using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class RecommendStageTimerTests
{
    [Fact]
    public void Stages_ListEachLapInOrderWithItsOwnDuration()
    {
        var timer = new RecommendService.StageTimer();

        timer.Lap("seed");
        Thread.Sleep(30);
        timer.Lap("sources");

        var stages = timer.Stages.Split(' ');
        Assert.Equal(2, stages.Length);
        Assert.Matches(@"^seed:\d+$", stages[0]);
        Assert.Matches(@"^sources:\d+$", stages[1]);
        Assert.InRange(int.Parse(stages[1]["sources:".Length..]), 25, 5_000);
        Assert.True(timer.Total >= TimeSpan.FromMilliseconds(25));
    }
}
