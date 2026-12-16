using System.Reflection;
using System.Text.RegularExpressions;

namespace CodexPlugIn.Core;

public static class ToolInfo
{
    public const string Name = "CodexPlugIn";
    public const string RepoOwner = "ZhouJun2303";
    public const string RepoName = "CodexPlugIn";

    public static string Version { get; } = ResolveVersion();

    public static string ReleaseUrl =>
        $"https://github.com/{RepoOwner}/{RepoName}/releases/latest";

    private static string ResolveVersion()
    {
        var asm = typeof(ToolInfo).Assembly;
        string? info = asm.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
        if (!string.IsNullOrWhiteSpace(info))
        {
            int plus = info.IndexOf('+');
            if (plus >= 0) info = info[..plus];
            info = info.Trim();
            if (Regex.IsMatch(info, @"^\d+\.\d+\.\d+$")) return info;
        }
        var v = asm.GetName().Version;
        return v == null ? "0.0.0" : $"{v.Major}.{v.Minor}.{Math.Max(v.Build, 0)}";
    }
}
