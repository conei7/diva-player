using System.Collections.Frozen;

namespace VocadbRecommender.Services;

/// <summary>The filter values the search, ranking and Dig requests accept.</summary>
internal static class SearchVocabulary
{
    public static readonly FrozenSet<string> SongTypes = new[]
    {
        "Original", "Remaster", "Remix", "Cover", "Arrangement", "Instrumental",
        "Mashup", "MusicPV", "DramaPV", "Other", "Unspecified",
    }.ToFrozenSet(StringComparer.Ordinal);

    public static readonly FrozenSet<string> InstrumentKeys = new[]
    {
        "piano", "electric_piano", "organ", "harpsichord", "guitar", "acoustic_guitar",
        "electric_guitar", "bass_guitar", "steel_guitar", "ukulele", "banjo", "mandolin",
        "zither", "violin", "viola", "cello", "double_bass", "string_section", "bowed_strings",
        "harp", "flute", "clarinet", "saxophone", "oboe", "bassoon", "recorder", "trumpet",
        "trombone", "brass", "french_horn", "accordion", "harmonica", "bagpipes", "didgeridoo",
        "shofar", "theremin", "drum_kit", "drums", "snare_drum", "bass_drum", "timpani",
        "tabla", "percussion", "cymbal", "hi_hat", "tambourine", "maraca", "gong",
        "mallet_percussion", "marimba_xylophone", "glockenspiel", "vibraphone", "steelpan",
        "synthesizer", "drum_machine", "sampler", "orchestra",
    }.ToFrozenSet(StringComparer.Ordinal);

    public static readonly FrozenSet<string> ArtistRoles = new[]
    {
        "Default", "Vocalist", "Composer", "Lyricist", "Arranger", "Illustrator", "Animator",
        "Instrumentalist", "Mixer", "Mastering", "Publisher", "Distributor", "Encoder", "Chorus",
        "Other", "VoiceDataProvider", "VocalDataProvider", "VoiceManipulator",
    }.ToFrozenSet(StringComparer.Ordinal);
}
