using VocadbRecommender.Services;

namespace VocadbRecommender.Tests;

public sealed class CloseSpellingTests
{
    private static SpellingCandidate Title(string text, long plays) => new(text, CloseSpelling.TitlePopularity(plays));

    [Theory]
    [InlineData("ローリンガル", "ローリンガール")]
    [InlineData("ヴァンパイヤ", "ヴァンパイア")]
    [InlineData("砂の惑生", "砂の惑星")]
    [InlineData("メルド", "メルト")]
    [InlineData("ろーりんがる", "ローリンガール")]
    [InlineData("senbonzakra", "Senbonzakura")]
    [InlineData("DECO27", "DECO*27")]
    [InlineData("うつそき", "うそつき")]
    public void Closest_FindsTheWordThatWasMeant(string typed, string meant)
    {
        var titles = new[]
        {
            Title("ローリンガール", 60_000_000), Title("ヴァンパイア", 50_000_000), Title("砂の惑星", 70_000_000),
            Title("メルト", 50_000_000), Title("Senbonzakura", 174_000), Title("DECO*27", 1_000), Title("うそつき", 200_000),
        };
        Assert.Equal(meant, CloseSpelling.Closest(typed, titles)?.Text);
    }

    [Fact]
    public void Closest_PrefersTheSameWord_ThenTheBetterKnownOne()
    {
        Assert.Equal("メル", CloseSpelling.Closest("める", [Title("メルト", 50_000_000), Title("メル", 10)])?.Text);
        Assert.Equal("メルト", CloseSpelling.Closest("メルド", [Title("メル", 26_000), Title("メルト", 50_000_000)])?.Text);
    }

    [Theory]
    [InlineData("LIN", "Lie")]
    [InlineData("ロキ", "ロック")]
    [InlineData("冷蔵庫の中身", "冷蔵庫のうた")]
    [InlineData("？！", "？！")]
    public void Closest_LeavesOtherWordsAlone(string typed, string other) =>
        Assert.Null(CloseSpelling.Closest(typed, [Title(other, 100_000_000)]));

    [Theory]
    [InlineData("", "", 0)]
    [InlineData("abc", "", 3)]
    [InlineData("ABCD", "ACBD", 1)]
    [InlineData("kitten", "sitting", 3)]
    public void Edits_CountsASwapOnce(string left, string right, int edits) =>
        Assert.Equal(edits, CloseSpelling.Edits(left, right));

    [Fact]
    public void ClosestCredit_ReadsOneNameOfTheCredits()
    {
        const string credits = "ハチ feat. 初音ミク, グミ";
        Assert.Equal("ハチ", CloseSpelling.ClosestCredit("ハチ", credits));
        Assert.Equal("初音ミク", CloseSpelling.ClosestCredit("初音ミグ", credits));
        Assert.Equal("初音ミク", CloseSpelling.ClosestCredit("ミク", credits));
        Assert.Equal("DECO*27 Official", CloseSpelling.ClosestCredit("deco27", "DECO*27 Official feat. 初音ミク"));
        Assert.Null(CloseSpelling.ClosestCredit("wowaka", credits));
    }

    [Fact]
    public void TitleAndName_TriesBothOrders_ForUpToFourWords()
    {
        Assert.Equal(
            [("aa", "bb cc"), ("bb cc", "aa"), ("aa bb", "cc"), ("cc", "aa bb")],
            CloseSpelling.TitleAndName("aa bb  cc"));
        Assert.Empty(CloseSpelling.TitleAndName("aa"));
        Assert.Empty(CloseSpelling.TitleAndName("aa bb cc dd ee"));
    }

    [Fact]
    public void TitleAndName_SkipsLoneLettersAndSymbols()
    {
        Assert.Equal([("ハチ", "zz ♪"), ("zz ♪", "ハチ")], CloseSpelling.TitleAndName("ハチ zz ♪"));
        Assert.Empty(CloseSpelling.TitleAndName("♪ ハチ"));
        Assert.Empty(CloseSpelling.TitleAndName("a b"));
    }
}
