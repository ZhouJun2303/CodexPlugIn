namespace CodexPlugIn.Core;

public enum InstallState
{
    Ready,
    Injected,
    UnsupportedVersion,
    UnsupportedBuild,
    Modified,
    Invalid,
}

public sealed class CodexInstallation
{
    public string Id { get; set; } = "";
    public string Source { get; set; } = "";
    public string PackageFullName { get; set; } = "";
    public string PackageFamilyName { get; set; } = "";
    public string Version { get; set; } = "";
    public string InstallLocation { get; set; } = "";
    public string AppDir { get; set; } = "";
    public string ExePath { get; set; } = "";
    public string AsarPath { get; set; } = "";
    public string WebviewAsarPath { get; set; } = "";
    public bool CurrentUserRegistered { get; set; }
    public InstallState State { get; set; } = InstallState.Invalid;
    public PatchManifest? Manifest { get; set; }
    public string Reason { get; set; } = "";
    public string AsarSha256 { get; set; } = "";
    public string ExeSha256 { get; set; } = "";

    public string DisplayName => string.IsNullOrEmpty(PackageFullName) ? InstallLocation : PackageFullName;
    public bool IsAppx => Source.StartsWith("Appx", StringComparison.Ordinal);
    public bool SelectableForInject => State == InstallState.Ready;

    public string StateLabel => State switch
    {
        InstallState.Ready => "可注入",
        InstallState.Injected => "已注入",
        InstallState.UnsupportedVersion => "版本不支持",
        InstallState.UnsupportedBuild => "构建不匹配",
        InstallState.Modified => "状态异常",
        _ => "不可用",
    };
}
