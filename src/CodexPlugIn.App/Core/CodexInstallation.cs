using System.IO;

namespace CodexPlugIn.Core;

public enum InstallState
{
    Ready,
    Injected,
    UnsupportedVersion,
    UnsupportedBuild,
    Modified,
    Protected,
    UpdatesUnverified,
    PendingRecovery,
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

    public bool Protected => WritablePackage.IsProtectedLocation(InstallLocation);
    public bool IsWritablePackage => IsAppx && !Protected;
    public bool IsUnregisteredLayout => Source == "UnregisteredLayout";
    public bool LegacyCopy { get; set; }
    public string AboutVersion { get; set; } = "";
    public string HeaderSha256 { get; set; } = "";
    public string Compatibility { get; set; } = "未评估";
    public string UpdateControl { get; set; } = "注入时启用商店更新屏蔽策略与应用内更新拦截";
    public bool IsKnownBuild => Manifest != null && PatchManifest.MatchById(Manifest.Id) != null;
    public bool IsCompatibleBuild => Manifest != null && !IsKnownBuild;

    public string DisplayName => IsUnregisteredLayout ? "Codex（独立目录）" :
        string.IsNullOrEmpty(PackageFullName) ? InstallLocation : PackageFullName;
    public bool IsAppx => Source.StartsWith("Appx", StringComparison.Ordinal);
    public bool SelectableForInject => State == InstallState.Ready && Manifest != null;
    public bool SelectableForReinject => State == InstallState.Injected && !Protected && !LegacyCopy;

    public string StateLabel => State switch
    {
        InstallState.Protected => "受系统保护",
        InstallState.UpdatesUnverified => "更新控制未验证",
        InstallState.PendingRecovery => "待恢复",
        InstallState.Ready => "可注入",
        InstallState.Injected => "已注入",
        InstallState.UnsupportedVersion => "版本不支持",
        InstallState.UnsupportedBuild => "构建不匹配",
        InstallState.Modified => "状态异常",
        _ => "不可用",
    };
}
