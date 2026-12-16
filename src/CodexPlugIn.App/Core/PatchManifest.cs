namespace CodexPlugIn.Core;

public sealed class PatchManifest
{
    public string Id { get; init; } = "";
    public string PackageName { get; init; } = "";
    public string Version { get; init; } = "";
    public string AboutVersion { get; init; } = "";
    public string OriginalAsarSha256 { get; init; } = "";
    public string OriginalExeSha256 { get; init; } = "";
    public long OriginalAsarSize { get; init; }
    public long OriginalExeSize { get; init; }
    public string OriginalHeaderSha256 { get; init; } = "";
    public string MainEntryPath { get; init; } = "";
    public string HookLine { get; init; } = "";
    public string PluginDir { get; init; } = ".codex-plugin";

    public string Summary => $"{Version}（关于页版本 {AboutVersion}）";

    public static readonly PatchManifest V26_1212_4238_0 = new()
    {
        Id = "codex-26.1212.4238.0",
        PackageName = "OpenAI.Codex",
        Version = "26.1212.4238.0",
        AboutVersion = "26.1212.32238",
        OriginalAsarSha256 = "3037e1c0b361f13e5150af8fc0d64c103a85c821971f241eaa36a46a83ef8023",
        OriginalExeSha256 = "c570339ed2962e0dcfbe51483433ec67b007b919c9490debb8ce2066e5d1571f",
        OriginalAsarSize = 29280957,
        OriginalExeSize = 5079856,
        OriginalHeaderSha256 = "9879ce51deb96db12a04fee7d9ffa1c62f1c1aa405fa704b856533d3503f3611",
        MainEntryPath = ".vite/build/early-bootstrap.js",
        HookLine = "try{require(\"../../.codex-plugin/bootstrap.js\");}catch(e){try{console.error(\"[codex-plugin] hook\",e);}catch(_){}};\n",
        PluginDir = ".codex-plugin",
    };

    public static readonly PatchManifest V26_1212_5370_0 = new()
    {
        Id = "codex-26.1212.5370.0",
        PackageName = "OpenAI.Codex",
        Version = "26.1212.5370.0",
        AboutVersion = "26.1212.41730",
        OriginalAsarSha256 = "80f5d251062d8a168822ff00dfaf1af066ec4d86200948a351f62bd83300f688",
        OriginalExeSha256 = "ac1a459eca181fe8418f7246e69918be5d1125955f5314d05b4d22adfba24568",
        OriginalAsarSize = 29280957,
        OriginalExeSize = 5079856,
        OriginalHeaderSha256 = "b22e21a2df5df833e26d905d0b48c4c1d9dbe63c96583f93757e27b9b2b5f1fc",
        MainEntryPath = ".vite/build/early-bootstrap.js",
        HookLine = "try{require(\"../../.codex-plugin/bootstrap.js\");}catch(e){try{console.error(\"[codex-plugin] hook\",e);}catch(_){}};\n",
        PluginDir = ".codex-plugin",
    };

    public static readonly PatchManifest[] All = { V26_1212_4238_0, V26_1212_5370_0 };

    public static PatchManifest? MatchByVersion(string version)
        => All.FirstOrDefault(m => string.Equals(m.Version, version, StringComparison.OrdinalIgnoreCase));

    public static PatchManifest? MatchById(string id)
        => All.FirstOrDefault(m => string.Equals(m.Id, id, StringComparison.OrdinalIgnoreCase));

    public static string SupportedVersionsText => string.Join("、", All.Select(m => m.Summary));
}
