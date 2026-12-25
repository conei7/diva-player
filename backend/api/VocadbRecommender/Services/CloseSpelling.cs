using System.Globalization;
using System.Text;

namespace VocadbRecommender.Services;

/// <summary>A title or name in the catalogue, with how well known it is on one shared scale.</summary>
public sealed record SpellingCandidate(string Text, double Popularity);

/// <summary>Compares a text that matched no song with the titles and names it may have meant.</summary>
public static class CloseSpelling
{
    /// <summary>Longer texts are sentences; shorter ones are one letter away from everything.</summary>
    public const int MaxLength = 60;
    private const int MaxWords = 4;
    private const int MinFoldedLength = 2;
    private const double PopularityPerEdit = 1.5;
    /// <summary>One song by an artist weighs as much as this many plays of a title.</summary>
    private const double PlaysPerSong = 3000;

    public static double TitlePopularity(long plays) => Math.Log10(Math.Max(plays, 0) + 1d);

    public static double NamePopularity(long songs) => Math.Log10(Math.Max(songs, 0) * PlaysPerSong + 1d);

    /// <summary>Width, case, kana, spaces and symbols do not count as differences.</summary>
    public static string Fold(string value)
    {
        var normalized = value.Normalize(NormalizationForm.FormKC).ToLowerInvariant();
        var folded = new StringBuilder(normalized.Length);
        foreach (var rune in normalized.EnumerateRunes())
        {
            if (rune.Value is >= 0x3041 and <= 0x3096)
                folded.Append((char)(rune.Value + 0x60));
            else if (Rune.IsLetterOrDigit(rune)
                     || Rune.GetUnicodeCategory(rune) is UnicodeCategory.NonSpacingMark or UnicodeCategory.SpacingCombiningMark)
                folded.Append(rune.ToString());
        }
        return folded.ToString();
    }

    public static bool IsLongEnough(string text) => Fold(text).Length >= MinFoldedLength;

    /// <summary>Edits that still count as the same word: none for two letters, one up to seven.</summary>
    public static int AllowedEdits(string folded) => folded.Length switch
    {
        <= 2 => 0,
        3 when IsAscii(folded) => 0,
        <= 7 => 1,
        <= 11 => 2,
        _ => 3,
    };

    /// <summary>
    /// The trigram similarity a candidate needs. One wrong letter leaves a short Japanese word with
    /// few shared trigrams; short Latin words share theirs with too many songs to look at them all.
    /// </summary>
    public static string TrigramThreshold(string text) =>
        text.Length <= 6 && !IsAscii(text) ? "0.2" : "0.3";

    /// <summary>The candidate that was most likely meant: the same word first, then few edits and many plays.</summary>
    public static SpellingCandidate? Closest(string text, IEnumerable<SpellingCandidate> candidates)
    {
        var typed = Fold(text);
        if (typed.Length < MinFoldedLength) return null;
        var allowed = AllowedEdits(typed);
        SpellingCandidate? best = null;
        var bestRank = (Same: false, Score: double.NegativeInfinity);
        foreach (var candidate in candidates)
        {
            var folded = Fold(candidate.Text);
            if (folded.Length == 0 || Math.Abs(folded.Length - typed.Length) > allowed) continue;
            var edits = Edits(typed, folded);
            if (edits > allowed) continue;
            var rank = (Same: edits == 0, Score: candidate.Popularity - PopularityPerEdit * edits);
            if (best is not null && rank.CompareTo(bestRank) <= 0) continue;
            best = candidate;
            bestRank = rank;
        }
        return best;
    }

    /// <summary>The name in 「ハチ feat. 初音ミク, GUMI」 that was meant.</summary>
    public static string? ClosestCredit(string name, string artistString)
    {
        var credits = artistString
            .Split([" feat. ", ", ", " & ", " x "], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Select(credit => new SpellingCandidate(credit, 0))
            .ToArray();
        if (Closest(name, credits) is { } close) return close.Text;
        var typed = Fold(name);
        return typed.Length < MinFoldedLength
            ? null
            : credits.FirstOrDefault(credit => Fold(credit.Text).Contains(typed, StringComparison.Ordinal))?.Text;
    }

    /// <summary>Each way to read the words as one title next to one name, in both orders.</summary>
    public static IReadOnlyList<(string Title, string Name)> TitleAndName(string text)
    {
        var words = text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        if (words.Length is < 2 or > MaxWords) return [];
        var readings = new List<(string Title, string Name)>();
        for (var split = 1; split < words.Length; split++)
        {
            var left = string.Join(' ', words[..split]);
            var right = string.Join(' ', words[split..]);
            // A lone letter or symbol matches nothing and would read most of the catalogue to say so.
            if (!IsLongEnough(left) || !IsLongEnough(right)) continue;
            readings.Add((left, right));
            readings.Add((right, left));
        }
        return readings;
    }

    public static int EditsBetween(string left, string right) => Edits(Fold(left), Fold(right));

    /// <summary>Insertions, deletions, replacements and swaps of neighbours that separate two words.</summary>
    internal static int Edits(string left, string right)
    {
        var beforePrevious = new int[right.Length + 1];
        var previous = Enumerable.Range(0, right.Length + 1).ToArray();
        var current = new int[right.Length + 1];
        for (var i = 1; i <= left.Length; i++)
        {
            current[0] = i;
            for (var j = 1; j <= right.Length; j++)
            {
                current[j] = Math.Min(
                    Math.Min(previous[j], current[j - 1]) + 1,
                    previous[j - 1] + (left[i - 1] == right[j - 1] ? 0 : 1));
                if (i > 1 && j > 1 && left[i - 1] == right[j - 2] && left[i - 2] == right[j - 1])
                    current[j] = Math.Min(current[j], beforePrevious[j - 2] + 1);
            }
            (beforePrevious, previous, current) = (previous, current, beforePrevious);
        }
        return previous[right.Length];
    }

    private static bool IsAscii(string value) => value.All(char.IsAscii);
}
