using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class SongSearchRequestTests
{
    [Fact]
    public void SongTypeFilterSimplificationPreservesEveryInclusionExclusionCombination()
    {
        string[] types = ["Original", "Cover", "DramaPV", "Unspecified", "original"];
        for (var includeMask = 1; includeMask < (1 << types.Length); includeMask++)
        for (var excludeMask = 0; excludeMask < (1 << types.Length); excludeMask++)
        {
            var included = types.Where((_, i) => (includeMask & (1 << i)) != 0).ToArray();
            var excluded = types.Where((_, i) => (excludeMask & (1 << i)) != 0).ToArray();
            var allowed = DbService.IncludedSongTypesAfterExclusions(included, excluded);
            foreach (var type in types.Append("Other"))
                Assert.Equal(included.Contains(type) && !excluded.Contains(type), allowed.Contains(type));
        }
        Assert.Empty(DbService.IncludedSongTypesAfterExclusions(["Original"], ["Original"]));
        Assert.Equal(new[] { "Original", "Cover" }, DbService.IncludedSongTypesAfterExclusions(["Original", "Cover"], null));
    }

    [Fact]
    public void ContainsPattern_SearchesWildcardsAndBackslashesAsTyped()
    {
        Assert.Equal("%メルト%", DbService.ContainsPattern("メルト"));
        Assert.Equal(@"%100\%%", DbService.ContainsPattern("100%"));
        Assert.Equal(@"%a\_b%", DbService.ContainsPattern("a_b"));
        Assert.Equal(@"%a\\%", DbService.ContainsPattern(@"a\"));
        Assert.Equal(@"%\\\%%", DbService.ContainsPattern(@"\%"));
    }

    [Fact]
    public void OnlyListedCaselessCharacters_SkipTheCaseInsensitiveComparison()
    {
        foreach (var text in new[] { "ロキ", "ﾛｷﾞ", "ひらがな", "ー", "桜", "夜々", "39", "가", "桜 39", "㐀", "神" })
            Assert.True(DbService.HasOnlyCaselessCharacters(text), text);
        foreach (var text in new[]
        {
            "kz", "KZ", "ｋｚ", "ＫＺ", "桜a", "é", "Ωω", "я", "ⓐ", "Ⅸ", "ⅸ", "ß", "%", "_", @"\", "桜%", "・゠!", "𠮷",
        })
            Assert.False(DbService.HasOnlyCaselessCharacters(text), text);

        // Nothing on the list changes when it is upper- or lower-cased.
        for (var code = 0; code <= char.MaxValue; code++)
        {
            var character = (char)code;
            if (!DbService.HasOnlyCaselessCharacters(character.ToString())) continue;
            Assert.Equal(character, char.ToUpperInvariant(character));
            Assert.Equal(character, char.ToLowerInvariant(character));
        }
    }

    [Fact]
    public void EverySearchPage_BreaksTiesById()
    {
        var search = DbServiceSource.Member(
            DbServiceSource.Read(), "private async Task<SongSearchExecution> ExecuteSongSearchAsync(");

        // The leading column keeps the form of the search sort indexes (migration 0007).
        Assert.Contains(
            "string orderByClause = $\"ORDER BY {orderBy} {orderDir} NULLS LAST, id DESC\";",
            search, StringComparison.Ordinal);
        Assert.Equal(2, search.Split("OFFSET $").Length - 1);
        Assert.Matches(@"FROM songs \{whereClause\} \{orderByClause\} OFFSET \$", search);
        Assert.Matches(@"FROM songs\n\s+\{whereClause\}\n\s+\{orderByClause\}\n\s+OFFSET \$", search);
    }

    [Fact]
    public void Create_CanonicalizesOnlyOrderInsensitiveInputs()
    {
        var first = Create(
            query: "%Miku_ ",
            artistIds: [9, 3, 9],
            anyArtistIds: [7, 2, 7],
            artistIdGroups: [[8, 4, 8], [3], [4, 8]],
            songTypes: ["Original", "Cover", "Original"],
            instrumentKeys: ["piano", "guitar", "piano"],
            excludedSongTypes: ["DramaPV", "Other", "DramaPV"],
            tagIds: [12, 5, 12],
            exactVocalistIds: [90, 20, 90],
            minYoutubeViews: 0,
            minNicoViews: 0,
            randomSeed: 42,
            creditArtistRole: "Composer");
        var second = Create(
            query: "%Miku_ ",
            artistIds: [3, 9],
            anyArtistIds: [2, 7],
            artistIdGroups: [[3], [4, 8]],
            songTypes: ["Cover", "Original"],
            instrumentKeys: ["guitar", "piano"],
            excludedSongTypes: ["Other", "DramaPV"],
            tagIds: [5, 12],
            exactVocalistIds: [20, 90],
            randomSeed: 7,
            creditArtistRole: "Lyricist");

        Assert.Equal(first.CacheKey, second.CacheKey);
        Assert.NotNull(first.ArtistIds);
        Assert.NotNull(first.AnyArtistIds);
        Assert.NotNull(first.ArtistIdGroups);
        Assert.NotNull(first.SongTypes);
        Assert.Equal([3, 9], first.ArtistIds);
        Assert.Equal([2, 7], first.AnyArtistIds);
        Assert.Equal(new[] { new[] { 3 }, new[] { 4, 8 } }, first.ArtistIdGroups);
        Assert.Equal(["Cover", "Original"], first.SongTypes);
        Assert.Equal("%Miku_ ", first.Query);
        Assert.Null(first.MinYoutubeViews);
        Assert.Null(first.MinNicoViews);
        Assert.Equal(0, first.RandomSeed);
        Assert.Null(first.CreditArtistRole);
    }

    [Fact]
    public void Create_PreservesMeaningfulQueryTextAndNumericZeroes()
    {
        Assert.NotEqual(Create(query: "Miku").CacheKey, Create(query: "miku").CacheKey);
        Assert.NotEqual(Create(query: "Miku").CacheKey, Create(query: " Miku ").CacheKey);
        Assert.Equal(Create(query: null).CacheKey, Create(query: " \t ").CacheKey);
        Assert.Equal("%_", Create(query: "%_").Query);

        Assert.NotEqual(Create(maxYoutubeViews: null).CacheKey, Create(maxYoutubeViews: 0).CacheKey);
        Assert.NotEqual(Create(minFavoritedTimes: null).CacheKey, Create(minFavoritedTimes: 0).CacheKey);
        Assert.NotEqual(Create(lengthMinSeconds: null).CacheKey, Create(lengthMinSeconds: 0).CacheKey);
    }

    [Fact]
    public void Create_PreservesArtistGroupAndFallbackSemantics()
    {
        Assert.NotEqual(
            Create(artistIdGroups: [[1, 2], [3]]).CacheKey,
            Create(artistIdGroups: [[1, 2, 3]]).CacheKey);

        var fallback = Create(
            sort: "youtubeviews",
            order: "ASC",
            pvService: "YouTube",
            audioComputed: "YES",
            instrumentMatchMode: "ANY",
            tagMatchMode: "ANY");
        Assert.Equal("FavoritedTimes", fallback.Sort);
        Assert.Equal("asc", fallback.Order);
        Assert.Null(fallback.PvService);
        Assert.Null(fallback.AudioComputed);
        Assert.Equal("all", fallback.InstrumentMatchMode);
        Assert.Equal("all", fallback.TagMatchMode);

        Assert.Equal(
            Create(sort: "unknown", randomSeed: 1).CacheKey,
            Create(sort: "FavoritedTimes", randomSeed: 99).CacheKey);
        Assert.NotEqual(
            Create(sort: "Random", randomSeed: 1).CacheKey,
            Create(sort: "Random", randomSeed: 2).CacheKey);
    }

    [Fact]
    public void Create_DropsMatchModesWhenTheirFilterIsEmpty()
    {
        var defaults = Create();
        var noOpModes = Create(instrumentMatchMode: "any", tagMatchMode: "any");

        Assert.Equal(defaults.CacheKey, noOpModes.CacheKey);
        Assert.Equal("all", noOpModes.InstrumentMatchMode);
        Assert.Equal("all", noOpModes.TagMatchMode);
        Assert.NotEqual(
            Create(instrumentKeys: ["piano"], instrumentMatchMode: "all").CacheKey,
            Create(instrumentKeys: ["piano"], instrumentMatchMode: "any").CacheKey);
        Assert.NotEqual(
            Create(tagIds: [1], tagMatchMode: "all").CacheKey,
            Create(tagIds: [1], tagMatchMode: "any").CacheKey);
    }

    [Fact]
    public void Create_SeparatesCompactCardSearchesFromFullSearchesInCache()
    {
        var full = Create();
        var compact = Create(compactCards: true);

        Assert.False(full.CompactCards);
        Assert.True(compact.CompactCards);
        Assert.NotEqual(full.CacheKey, compact.CacheKey);
    }

    [Fact]
    public void Create_SeparatesItemsOnlySearchesFromCountedSearchesInCache()
    {
        var counted = Create();
        var itemsOnly = Create(includeTotal: false);

        Assert.True(counted.IncludeTotal);
        Assert.False(itemsOnly.IncludeTotal);
        Assert.NotEqual(counted.CacheKey, itemsOnly.CacheKey);
    }

    [Theory]
    [InlineData(double.NaN)]
    [InlineData(double.PositiveInfinity)]
    [InlineData(double.NegativeInfinity)]
    public void Create_RejectsNonFiniteBpm(double value)
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => Create(bpmFrom: value));
        Assert.Throws<ArgumentOutOfRangeException>(() => Create(bpmTo: value));
    }

    private static SongSearchRequest Create(
        string? query = null,
        IEnumerable<int>? artistIds = null,
        IEnumerable<int>? anyArtistIds = null,
        IEnumerable<IEnumerable<int>>? artistIdGroups = null,
        IEnumerable<string>? songTypes = null,
        string sort = "FavoritedTimes",
        string order = "desc",
        int? lengthMinSeconds = null,
        string? pvService = null,
        string? audioComputed = null,
        double? bpmFrom = null,
        double? bpmTo = null,
        IEnumerable<string>? instrumentKeys = null,
        string instrumentMatchMode = "all",
        long? minYoutubeViews = null,
        long? minNicoViews = null,
        IEnumerable<string>? excludedSongTypes = null,
        long? maxYoutubeViews = null,
        int? minFavoritedTimes = null,
        IEnumerable<int>? tagIds = null,
        string tagMatchMode = "all",
        int? creditArtistId = null,
        string? creditArtistRole = null,
        int randomSeed = 0,
        IEnumerable<int>? exactVocalistIds = null,
        bool compactCards = false,
        bool includeTotal = true)
        => SongSearchRequest.Create(
            query,
            artistIds,
            anyArtistIds,
            artistIdGroups,
            artistRole: null,
            songTypes,
            sort,
            order,
            start: 0,
            maxResults: 24,
            lengthMinSeconds: lengthMinSeconds,
            pvService: pvService,
            audioComputed: audioComputed,
            bpmFrom: bpmFrom,
            bpmTo: bpmTo,
            instrumentKeys: instrumentKeys,
            instrumentMatchMode: instrumentMatchMode,
            minYoutubeViews: minYoutubeViews,
            minNicoViews: minNicoViews,
            excludedSongTypes: excludedSongTypes,
            maxYoutubeViews: maxYoutubeViews,
            minFavoritedTimes: minFavoritedTimes,
            tagIds: tagIds,
            tagMatchMode: tagMatchMode,
            creditArtistId: creditArtistId,
            creditArtistRole: creditArtistRole,
            randomSeed: randomSeed,
            exactVocalistIds: exactVocalistIds,
            compactCards: compactCards,
            includeTotal: includeTotal);
}
