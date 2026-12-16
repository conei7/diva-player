using Microsoft.Extensions.Options;

namespace VocadbRecommender.Services;

/// <summary>
/// マルコフ連鎖フィルタリングサービス。
/// 現在の曲の状態クラスタから遷移確率が高い状態の曲を優先する。
/// </summary>
public class MarkovService
{
    private readonly DbService _db;
    private readonly RecommenderOptions _opts;

    public MarkovService(DbService db, IOptions<RecommenderOptions> opts)
    {
        _db   = db;
        _opts = opts.Value;
    }

    /// <summary>
    /// 候補リストをマルコフ連鎖でフィルタリングし、スコアを調整して返す。
    /// 遷移確率が低すぎる候補を除外または減点する。
    /// </summary>
    public async Task<List<(int SongId, double Score)>> FilterAsync(
        SongInfo seedSong,
        List<(int SongId, double Score)> candidates,
        SongInfo[] candidateInfos,
        CancellationToken cancellationToken)
    {
        if (seedSong.StateCluster < 0)
            return candidates; // クラスタ未計算の場合はパス

        var matrix    = await _db.LoadMarkovMatrixAsync(cancellationToken);
        var fromState = seedSong.StateCluster;

        if (!matrix.TryGetValue(fromState, out var transitions))
            return candidates;

        return Reweight(fromState, transitions, _opts.MarkovTopK, candidates, candidateInfos);
    }

    /// <summary>
    /// 遷移確率上位 topK 状態の曲を加点し、それ以外を 0.6 倍にする。
    /// 行列は centroid 間の遷移だけを持ち、同じ状態への遷移は持たない。
    /// 同じ状態の曲はいちばん近いので、最も高い遷移確率と同じ扱いにする。
    /// </summary>
    internal static List<(int SongId, double Score)> Reweight(
        int fromState,
        IReadOnlyDictionary<int, double> transitions,
        int topK,
        List<(int SongId, double Score)> candidates,
        SongInfo[] candidateInfos)
    {
        // 遷移確率上位 topK 状態を許可
        var allowedStates = transitions
            .OrderByDescending(kv => kv.Value)
            .Take(topK)
            .Select(kv => kv.Key)
            .ToHashSet();
        var sameStateProbability = transitions.Count > 0 ? transitions.Values.Max() : 0.0;

        var infoMap = candidateInfos.ToDictionary(si => si.Id);

        return candidates
            .Select(c =>
            {
                if (!infoMap.TryGetValue(c.SongId, out var info))
                    return c;

                var toState = info.StateCluster;
                if (toState < 0)
                    return c;

                // 遷移確率でスコアを重みづけ
                double multiplier;
                if (toState == fromState)
                    multiplier = 1.0 + sameStateProbability * 0.5;
                else if (allowedStates.Contains(toState))
                    multiplier = 1.0 + transitions.GetValueOrDefault(toState, 0.01) * 0.5;
                else
                    multiplier = 0.6;
                return (SongId: c.SongId, Score: c.Score * multiplier);
            })
            .OrderByDescending(c => c.Score)
            .ToList();
    }
}
