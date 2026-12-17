using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;

namespace CodexPlugIn.Core;

/// <summary>
/// Store/MSIX packages installed under WindowsApps carry the Windows process trust label
/// (SYSTEM_PROCESS_TRUST_LABEL_ACE / WinTCB). The kernel rejects WriteData/AddFile even for
/// an elevated administrator, so the installed files cannot be rewritten directly.
/// Keep the Store identity intact and prepare an independent, verified desktop directory.
/// </summary>
public static class WritablePackage
{
    private static readonly string[] ExcludedRootEntries =
    {
        "AppxSignature.p7x",
        "AppxBlockMap.xml",
        "AppxMetadata",
        "microsoft.system.package.metadata",
    };

    // ProgramData is not redirected by MSIX filesystem virtualization.
    public static string RegisteredRoot => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "CodexPlugIn", "registered");

    public static bool IsProtectedLocation(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return false;
        string norm;
        try { norm = PackageLocator.NormalizePath(path); } catch { norm = path!; }
        return norm.IndexOf(@"\WindowsApps\", StringComparison.OrdinalIgnoreCase) >= 0 ||
               norm.EndsWith(@"\WindowsApps", StringComparison.OrdinalIgnoreCase);
    }

    public static int CopyPackageLayout(string sourceRoot, string destRoot)
    {
        sourceRoot = PackageLocator.NormalizePath(sourceRoot);
        destRoot = PackageLocator.NormalizePath(destRoot);
        if (!Directory.Exists(sourceRoot))
            throw new DirectoryNotFoundException("找不到原始目录：" + sourceRoot);
        if (Directory.Exists(destRoot) || File.Exists(destRoot))
            throw new IOException("目标目录已存在：" + destRoot);
        string sourceExt = ExtendedPath(sourceRoot);
        string destExt = ExtendedPath(destRoot);
        Directory.CreateDirectory(destExt);
        int copied = 0;
        foreach (var entry in Directory.EnumerateFileSystemEntries(sourceExt))
        {
            string name = Path.GetFileName(entry);
            if (ExcludedRootEntries.Any(x => string.Equals(x, name, StringComparison.OrdinalIgnoreCase)))
                continue;
            CopyEntry(entry, Path.Combine(destExt, name), ref copied);
        }
        return copied;
    }

    /// <summary>Prefixes a path with \\?\ so .NET file APIs bypass MAX_PATH even when LongPathsEnabled is off.</summary>
    internal static string ExtendedPath(string path)
    {
        if (string.IsNullOrWhiteSpace(path)) return path;
        if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) return path;
        string full;
        try { full = Path.GetFullPath(path); } catch { return path; }
        if (full.StartsWith(@"\\?\", StringComparison.Ordinal)) return full;
        if (full.StartsWith(@"\\", StringComparison.Ordinal)) return @"\\?\UNC\" + full[2..];
        return @"\\?\" + full;
    }

    private static void CopyEntry(string source, string dest, ref int copied)
    {
        var attrs = File.GetAttributes(source);
        if ((attrs & FileAttributes.ReparsePoint) != 0)
            throw new InvalidDataException("安装包内含重解析点，停止复制：" + source);
        if ((attrs & FileAttributes.Directory) != 0)
        {
            Directory.CreateDirectory(dest);
            foreach (var child in Directory.EnumerateFileSystemEntries(source))
                CopyEntry(child, Path.Combine(dest, Path.GetFileName(child)), ref copied);
            return;
        }
        File.Copy(source, dest, false);
        var destAttrs = File.GetAttributes(dest);
        if ((destAttrs & FileAttributes.ReadOnly) != 0)
            File.SetAttributes(dest, destAttrs & ~FileAttributes.ReadOnly);
        copied++;
    }

    internal const string FamilyName = "OpenAI.Codex_2p2nqsd0c76g0";
    private const string Publisher = "CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B";
    internal static string LayoutRoot => Path.Combine(RegisteredRoot, FamilyName);

    internal static string ReadLayoutVersion(string root)
    {
        // Only recognize our fixed layout. Never register a manifest found by a directory scan.
        string manifest = Path.Combine(root, "AppxManifest.xml");
        string app = Path.Combine(root, "app");
        string resources = Path.Combine(app, "resources");
        foreach (string path in new[] { Path.GetDirectoryName(root)!, root, manifest, app, resources,
                     Path.Combine(app, "ChatGPT.exe"), Path.Combine(resources, "app.asar"), Path.Combine(resources, "webview.asar") })
            if (File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint))
                throw new InvalidDataException("可写包路径包含重解析点：" + path);
        var package = XElement.Load(manifest);
        XNamespace ns = "http://schemas.microsoft.com/appx/manifest/foundation/windows10";
        var identity = package.Elements(ns + "Identity").SingleOrDefault();
        if (package.Name != ns + "Package" || identity == null ||
            (string?)identity.Attribute("Name") != "OpenAI.Codex" ||
            (string?)identity.Attribute("Publisher") != Publisher ||
            (string?)identity.Attribute("ProcessorArchitecture") != "x64" ||
            !Version.TryParse((string?)identity.Attribute("Version"), out var version) || version.Revision < 0)
            throw new InvalidDataException("可写包清单的身份或版本不匹配");
        return version.ToString();
    }

    public static CodexInstallation Migrate(
        CodexInstallation source, PatchState state, bool forceCompat, Action<string> log)
    {
        if (!source.Protected || !string.Equals(source.PackageFamilyName, FamilyName, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("仅支持 OpenAI.Codex 的商店 MSIX 安装");
        string finalRoot = LayoutRoot;
        if (Directory.Exists(finalRoot))
            throw new IOException("已有可写目录，已保留原文件。请重新检测并选择独立目录：" + finalRoot);

        Directory.CreateDirectory(RegisteredRoot);
        string staging = Path.Combine(RegisteredRoot, ".staging-" + Guid.NewGuid().ToString("N"));
        try
        {
            log("正在复制商店安装布局到可写目录：" + finalRoot);
            int copied = CopyPackageLayout(source.InstallLocation, staging);
            if (ReadLayoutVersion(staging) != source.Version)
                throw new InvalidDataException("原包版本已变化，请重新检测");
            Directory.Move(staging, finalRoot);
            log($"已复制 {copied} 个文件，保留商店版和原清单版本 {source.Version}。");
        }
        finally
        {
            // Never delete an existing installation, including one retained by an earlier build.
            if (Directory.Exists(staging)) LegacyCopy.DeleteTreeSafe(staging);
        }

        var migrated = PackageLocator.Locate(state, null, forceCompat)
            .SingleOrDefault(i => LegacyCopy.Same(i.InstallLocation, finalRoot));
        if (migrated == null || !migrated.SelectableForInject)
            throw new InvalidOperationException("可写目录未通过重新检测：" + (migrated?.Reason ?? finalRoot));
        if (migrated.AsarSha256 != source.AsarSha256 || migrated.ExeSha256 != source.ExeSha256)
            throw new InvalidOperationException("独立目录文件与原商店版本不一致，请重新检测。");
        if (!migrated.IsUnregisteredLayout)
            throw new InvalidOperationException("目录的 AppX 注册状态已改变，请重新检测。");
        return migrated;
    }

    internal sealed record RegistrationStatus(int Staged, int OtherInstalled, bool LayoutRegistered);

    internal static RegistrationStatus InspectRegistrations()
    {
        var json = RunAppxScript(InspectScript, "核对商店包注册");
        var status = JsonSerializer.Deserialize<RegistrationStatus>(json)
            ?? throw new InvalidDataException("未返回商店包状态");
        if (status.LayoutRegistered)
            throw new InvalidOperationException("此目录已有 AppX 注册，停止按独立目录写入，请重新检测。");
        return status;
    }

    internal const string InspectScript = """
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$staged = 0
$others = 0
$registered = $false
$packages = @(Get-AppxPackage -AllUsers -Name 'OpenAI.Codex' -ErrorAction Stop | Where-Object {
  $_.PackageFamilyName -eq $env:CODEXPLUGIN_FAMILY
})
foreach ($pkg in $packages) {
  if ($pkg.InstallLocation -and ([string]$pkg.InstallLocation).TrimEnd('\') -eq $env:CODEXPLUGIN_LAYOUT) {
    $registered = $true
  }
  foreach ($user in $pkg.PackageUserInformation) {
    if ([string]$user.InstallState -eq 'Staged') { $staged++ }
    if ([string]$user.InstallState -eq 'Installed' -and [string]$user.UserSecurityId.Sid -ne $me) { $others++ }
  }
}
[pscustomobject]@{ Staged = $staged; OtherInstalled = $others; LayoutRegistered = $registered } | ConvertTo-Json -Compress
""";

    internal static void VerifyPublisher(string exePath)
    {
        const string script = """
$sig = Get-AuthenticodeSignature -LiteralPath $env:CODEXPLUGIN_VERIFY_FILE
if ($sig.Status -ne 'Valid' -or $sig.SignatureType -ne 'Authenticode') {
  throw "ChatGPT.exe 签名无效或无法验证 ($($sig.Status))"
}
$name = $sig.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
if ($name -ne 'OpenAI OpCo, LLC') { throw 'ChatGPT.exe 签名发布者与 OpenAI 不匹配' }
'verified'
""";
        if (RunAppxScript(script, "核对 OpenAI 签名", exePath) != "verified")
            throw new InvalidDataException("未能确认 ChatGPT.exe 的 OpenAI 签名");
    }

    private static string RunAppxScript(string body, string operation, string? exePath = null)
    {
        string script = """
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
""" + "\n" + body + "\n" + """
} catch {
  Write-Output ('0x{0:X8} {1}' -f $_.Exception.HResult, $_.Exception.Message)
  exit 1
}
""";
        var psi = new ProcessStartInfo
        {
            FileName = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"),
            Arguments = "-NoProfile -NonInteractive -OutputFormat Text -EncodedCommand " +
                        Convert.ToBase64String(Encoding.Unicode.GetBytes(script)),
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        // PowerShell 7 callers can put incompatible modules ahead of Windows PowerShell's.
        psi.Environment["PSModulePath"] = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\Modules");
        psi.Environment["CODEXPLUGIN_FAMILY"] = FamilyName;
        psi.Environment["CODEXPLUGIN_LAYOUT"] = LayoutRoot;
        if (exePath != null) psi.Environment["CODEXPLUGIN_VERIFY_FILE"] = exePath;
        using var proc = Process.Start(psi) ?? throw new InvalidOperationException("无法启动 PowerShell");
        var stdout = proc.StandardOutput.ReadToEndAsync();
        var stderr = proc.StandardError.ReadToEndAsync();
        if (!proc.WaitForExit(exePath == null ? 180000 : 30000))
        {
            try { proc.Kill(true); } catch { /* best effort */ }
            throw new TimeoutException(operation + "超时");
        }
        string output = stdout.GetAwaiter().GetResult().Trim();
        string error = stderr.GetAwaiter().GetResult().Trim();
        if (proc.ExitCode != 0)
            throw new InvalidOperationException(operation + "失败：" + (output.Length > 0 ? output : error));
        return output;
    }
}
