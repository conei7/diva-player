using System.Globalization;

namespace VocadbRecommender.Services;

/// <summary>
/// The 関連曲 candidates of one seed: Qdrant metadata neighbours, songs sharing rare
/// tags, original/version links and same-producer songs, already filtered for
/// discovery and for explicit related evidence. Gathering them takes a Qdrant search
/// and five database queries. The Watch page asks for 12 songs and then for 28 more,
/// so every later page reuses one gathering and only reruns the ranking.
/// </summary>
public sealed record MetadataRelatedCandidates(
    (int SongId, double Score)[] Candidates,
    int[] VersionRelatedIds)
{
    internal const int VectorCandidateCount = 400;
    internal const int TagCandidateCount = 600;
    internal const int ProducerCandidateCount = 100;

    public static async Task<(MetadataRelatedCandidates Value, bool Hit)> GetAsync(
        QdrantService qdrant,
        DbService db,
        RecommendationResultCache results,
        int songId,
        CancellationToken cancellationToken)
    {
        var generation = await db.GetRecommendationPublicationGenerationAsync(cancellationToken);
        var key = string.Create(
            CultureInfo.InvariantCulture,
            $"recommend-metadata-candidates:v1:{generation}:{songId}");
        return await results.GetOrCreateAsync(
            key,
            token => GatherAsync(qdrant, db, songId, token),
            found => found.Candidates.Length == 0
                ? RecommendationResultCache.EmptyResultLifetime
                : RecommendationResultCache.ResultLifetime,
            found => 256L + found.Candidates.Length * 16L + found.VersionRelatedIds.Length * 4L,
            cancellationToken);
    }

    private static async Task<MetadataRelatedCandidates> GatherAsync(
        QdrantService qdrant,
        DbService db,
        int songId,
        CancellationToken cancellationToken)
    {
        var vectorTask = qdrant.SearchMetadataSimilarAsync(
            songId,
            VectorCandidateCount,
            cancellationToken,
            null,
            0);
        var tagTask = db.GetMetadataRelationshipCandidateIdsAsync(
            songId,
            TagCandidateCount,
            cancellationToken);
        var seedTask = db.GetSongInfoAsync(songId, cancellationToken);
        await Task.WhenAll(vectorTask, tagTask, seedTask);

        var seed = await seedTask;
        if (seed is null)
            return new MetadataRelatedCandidates([], []);

        // Both lookups need only the seed, so they run side by side.
        var versionTask = db.GetVersionRelatedCandidateIdsAsync(
            seed.Id,
            seed.OriginalVersionId,
            cancellationToken);
        var producerTask = db.GetSongsByProducersAsync(
            seed.ProducerIds,
            seed.Id,
            ProducerCandidateCount,
            cancellationToken);
        await Task.WhenAll(versionTask, producerTask);
        var versionRelatedIds = await versionTask;

        var candidateScores = (await vectorTask)
            .ToDictionary(candidate => candidate.SongId, candidate => candidate.Score);
        foreach (var candidateId in await tagTask)
            candidateScores.TryAdd(candidateId, -1);
        foreach (var candidateId in versionRelatedIds)
            candidateScores[candidateId] = 1;
        foreach (var candidateId in await producerTask)
            candidateScores.TryAdd(candidateId, -1);
        if (candidateScores.Count == 0)
            return new MetadataRelatedCandidates([], versionRelatedIds);

        var infos = await db.GetSongInfoBatchAsync(candidateScores.Keys, cancellationToken);
        var infoMap = infos.ToDictionary(info => info.Id);
        var eligible = candidateScores
            .Where(candidate => infoMap.TryGetValue(candidate.Key, out var info)
                && DiscoveryEligibility.IsEligible(info)
                && MetadataRelationshipRanking.HasExplicitRelatedEvidence(seed, info))
            .Select(candidate => (SongId: candidate.Key, Score: candidate.Value))
            .ToArray();
        return new MetadataRelatedCandidates(eligible, versionRelatedIds);
    }
}
