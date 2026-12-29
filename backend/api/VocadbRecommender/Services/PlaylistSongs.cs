using System.Text.Json;

namespace VocadbRecommender.Services;

/// <summary>The video sites a playlist can be imported from.</summary>
public enum PlaylistVideoService
{
    YouTube,
    Niconico,
}

/// <summary>Finds the songs of an imported playlist.</summary>
internal static class PlaylistSongs
{
    /// <summary>The songs in playlist order, each once, and the video IDs without a song.</summary>
    public static async Task<(string[] SongsJson, string[] UnmatchedVideoIds)> MatchAsync(
        DbService db,
        PlaylistVideoService service,
        string[] videoIds,
        CancellationToken cancellationToken)
    {
        var songsByVideo = await db.GetSongsByVideoIdsAsync(service, videoIds, cancellationToken);
        var songs = new List<string>();
        var seenSongIds = new HashSet<int>();
        var unmatched = new List<string>();
        foreach (var videoId in videoIds)
        {
            if (!songsByVideo.TryGetValue(videoId, out var songJson))
            {
                unmatched.Add(videoId);
                continue;
            }
            using var document = JsonDocument.Parse(songJson);
            if (!document.RootElement.TryGetProperty("id", out var idElement) || !idElement.TryGetInt32(out var songId)) continue;
            if (seenSongIds.Add(songId)) songs.Add(songJson);
        }
        return ([.. songs], [.. unmatched]);
    }
}
