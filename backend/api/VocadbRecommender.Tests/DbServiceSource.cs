using System.Runtime.CompilerServices;

namespace VocadbRecommender.Tests;

/// <summary>
/// DbService's source for the tests that check the shape of its SQL. DbService
/// is one partial class across Services/DbService*.cs, so this reads all of
/// them and cuts out one member by its signature.
/// </summary>
internal static class DbServiceSource
{
    public static string Read([CallerFilePath] string testSourcePath = "")
    {
        var testsDirectory = Path.GetDirectoryName(testSourcePath)
            ?? throw new InvalidOperationException("Unable to locate test source directory.");
        var services = Path.GetFullPath(Path.Combine(
            testsDirectory, "..", "VocadbRecommender", "Services"));
        var files = Directory.GetFiles(services, "DbService*.cs")
            .Order(StringComparer.Ordinal)
            .ToArray();
        Assert.Contains(Path.Combine(services, "DbService.cs"), files);
        return string.Join("\n", files.Select(file =>
            File.ReadAllText(file).Replace("\r\n", "\n", StringComparison.Ordinal)));
    }

    /// <summary>
    /// The member that starts with <paramref name="signature"/>, through its
    /// closing brace. Members close at four spaces of indentation; everything
    /// inside them, SQL included, is indented further.
    /// </summary>
    public static string Member(string source, string signature)
    {
        var start = source.IndexOf(signature, StringComparison.Ordinal);
        Assert.True(start >= 0, $"Missing member: {signature}");
        Assert.True(
            source.IndexOf(signature, start + signature.Length, StringComparison.Ordinal) < 0,
            $"Member signature is not unique: {signature}");
        const string close = "\n    }\n";
        var end = source.IndexOf(close, start, StringComparison.Ordinal);
        Assert.True(end > start, $"Missing end of member: {signature}");
        return source[start..(end + close.Length - 1)];
    }
}
