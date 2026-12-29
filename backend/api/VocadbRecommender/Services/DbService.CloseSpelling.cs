using Npgsql;

namespace VocadbRecommender.Services;

/// <summary>Titles and names close to a text that matched no song.</summary>
public partial class DbService
{
    private static readonly TimeSpan CloseSpellingLifetime = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan UnfinishedCloseSpellingLifetime = TimeSpan.FromMinutes(1);
    /// <summary>For the whole lookup. It usually takes 0.1 to 0.3 s on the SBC.</summary>
    private static readonly TimeSpan CloseSpellingDeadline = TimeSpan.FromSeconds(2);

    /// <summary>People and groups whose songs a listener looks for by name; not illustrators or labels.</summary>
    private static string NamedArtistTypesSql =>
        $"'Producer', 'Circle', 'Band', 'OtherGroup', 'OtherIndividual', 'OtherVocalist', 'Utaite', {VoiceSynthArtistTypesSql}";

    private sealed record CachedCloseSpelling(string[] Words);

    /// <summary>
    /// One word for a title or a name, two for a title next to a name, none when nothing is close.
    /// The callers ask only after a search found no song, so an ordinary search never pays for this.
    /// </summary>
    public async Task<string[]> FindCloseSpellingAsync(string text, CancellationToken cancellationToken)
    {
        var cacheKey = "close-spelling:" + text;
        if (_objectCache.TryGetValue(cacheKey, out CachedCloseSpelling? cached) && cached is not null)
            return cached.Words;

        var (words, complete) = CloseSpelling.IsLongEnough(text)
            ? await LoadCloseSpellingAsync(text, cancellationToken)
            : ([], true);
        _objectCache.Set(
            cacheKey,
            new CachedCloseSpelling(words),
            complete ? CloseSpellingLifetime : UnfinishedCloseSpellingLifetime,
            words.Sum(word => word.Length * sizeof(char)));
        return words;
    }

    /// <summary>What was found by the deadline. A slow database costs the correction, not the page.</summary>
    private async Task<(string[] Words, bool Complete)> LoadCloseSpellingAsync(
        string text, CancellationToken cancellationToken)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(CloseSpellingDeadline);
        var found = new List<string[]>();
        try
        {
            await ReadCloseSpellingAsync(text, found, deadline.Token);
            return (found.LastOrDefault() ?? [], true);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return (found.LastOrDefault() ?? [], false);
        }
    }

    /// <summary>Adds each better reading to <paramref name="found"/>; the last one is the answer.</summary>
    private async Task ReadCloseSpellingAsync(string text, List<string[]> found, CancellationToken cancellationToken)
    {
        await using var conn = await OpenAsync(cancellationToken);
        // The threshold below lasts for this transaction, so the pooled connection keeps its own.
        await using var transaction = await conn.BeginTransactionAsync(cancellationToken);

        var title = CloseSpelling.Closest(text, await ReadCloseTitlesAsync(conn, text, cancellationToken));
        if (title is not null)
        {
            found.Add([title.Text.Trim()]);
            if (CloseSpelling.EditsBetween(text, title.Text) == 0) return;
        }

        var name = CloseSpelling.Closest(text, await ReadCloseNamesAsync(conn, text, cancellationToken));
        if (CloseSpelling.Closest(text, new[] { title, name }.OfType<SpellingCandidate>()) is { } meant)
        {
            found.Add([meant.Text.Trim()]);
            if (CloseSpelling.EditsBetween(text, meant.Text) <= 1) return;
        }

        // 「ハチ マトリョーシカ」 is two edits from a title of its own, and exact as a name next to a title.
        var bestPopularity = double.NegativeInfinity;
        foreach (var (titleText, nameText) in CloseSpelling.TitleAndName(text))
        {
            foreach (var artist in (await ReadCloseTitlesByAsync(conn, titleText, nameText, cancellationToken))
                         .GroupBy(song => song.Artist))
            {
                if (CloseSpelling.ClosestCredit(nameText, artist.Key) is not { } credit
                    || CloseSpelling.Closest(titleText, artist.Select(song => song.Title)) is not { } close
                    || close.Popularity <= bestPopularity)
                    continue;
                found.Add([close.Text.Trim(), credit]);
                bestPopularity = close.Popularity;
            }
        }
    }

    private static async Task UseTrigramThresholdAsync(
        NpgsqlConnection conn, string text, CancellationToken cancellationToken)
    {
        await using var command = new NpgsqlCommand(
            "SELECT set_config('pg_trgm.similarity_threshold', $1, true)", conn);
        command.Parameters.AddWithValue(CloseSpelling.TrigramThreshold(text));
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    private static async Task<List<SpellingCandidate>> ReadCloseTitlesAsync(
        NpgsqlConnection conn, string text, CancellationToken cancellationToken)
    {
        await UseTrigramThresholdAsync(conn, text, cancellationToken);
        await using var command = new NpgsqlCommand(@"
            SELECT name, MAX(COALESCE(youtube_views, 0) + COALESCE(nico_views, 0)) AS plays
            FROM songs
            WHERE name % $1
            GROUP BY name
            ORDER BY similarity(name, $1) DESC, plays DESC
            LIMIT 200", conn);
        command.Parameters.AddWithValue(text);
        var titles = new List<SpellingCandidate>();
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            titles.Add(new SpellingCandidate(reader.GetString(0), CloseSpelling.TitlePopularity(reader.GetInt64(1))));
        return titles;
    }

    private static async Task<List<SpellingCandidate>> ReadCloseNamesAsync(
        NpgsqlConnection conn, string text, CancellationToken cancellationToken)
    {
        // The length comes first: comparing all 138,000 names takes twice as long. OFFSET 0 keeps
        // the planner from moving the comparison into the scan.
        await using var command = new NpgsqlCommand($@"
            SELECT close.name,
                   (SELECT COUNT(*) FROM (
                       SELECT 1 FROM song_artists sa WHERE sa.artist_id = close.id LIMIT 1000
                   ) songs) AS songs
            FROM (
                SELECT candidate.id, candidate.name
                FROM (
                    SELECT id, name FROM artists
                    WHERE artist_type IN ({NamedArtistTypesSql})
                      AND char_length(name) BETWEEN char_length($1) - 2 AND char_length($1) + 2
                    OFFSET 0
                ) candidate
                WHERE similarity(candidate.name, $1) >= 0.2
                ORDER BY similarity(candidate.name, $1) DESC, candidate.id
                LIMIT 40
            ) close", conn);
        command.Parameters.AddWithValue(text);
        var names = new List<SpellingCandidate>();
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            var songs = reader.GetInt64(1);
            if (songs > 0)
                names.Add(new SpellingCandidate(reader.GetString(0), CloseSpelling.NamePopularity(songs)));
        }
        return names;
    }

    private static async Task<List<(string Artist, SpellingCandidate Title)>> ReadCloseTitlesByAsync(
        NpgsqlConnection conn, string title, string name, CancellationToken cancellationToken)
    {
        await UseTrigramThresholdAsync(conn, title, cancellationToken);
        await using var command = new NpgsqlCommand(@"
            SELECT artist_string, name, MAX(COALESCE(youtube_views, 0) + COALESCE(nico_views, 0)) AS plays
            FROM songs
            WHERE name % $1
              AND (strpos(lower(artist_string), lower($2)) > 0 OR word_similarity($2, artist_string) >= 0.4)
            GROUP BY artist_string, name
            ORDER BY similarity(name, $1) DESC, plays DESC
            LIMIT 200", conn);
        command.Parameters.AddWithValue(title);
        command.Parameters.AddWithValue(name);
        var songs = new List<(string, SpellingCandidate)>();
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            songs.Add((
                reader.GetString(0),
                new SpellingCandidate(reader.GetString(1), CloseSpelling.TitlePopularity(reader.GetInt64(2)))));
        }
        return songs;
    }
}
