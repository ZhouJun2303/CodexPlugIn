using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace CodexPlugIn.Core;

public static class PackageLocator
{
    private const string PackageName = "OpenAI.Codex";

    private static readonly Regex FolderVersionRegex =
        new(@"OpenAI\.Codex_(\d+\.\d+\.\d+\.\d+)_", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    public static List<CodexInstallation> Locate(PatchState? state, IReadOnlyList<string>? overrideDirectories = null)
    {
        var raw = new List<CodexInstallation>();
        if (overrideDirectories != null && overrideDirectories.Count > 0)
        {
            foreach (var dir in overrideDirectories)
            {
                var inst = FromDirectory(dir, null);
                if (inst != null) raw.Add(inst);
            }
        }
        else
        {
            foreach (var pkg in QueryAppxPackages()) raw.Add(pkg);
            foreach (var inst in ScanDirectories())
            {
                raw.Add(inst);
            }
        }

        var merged = MergeByLocation(raw);
        if (state != null && (overrideDirectories == null || overrideDirectories.Count == 0))
        {
            // Keep copy-mode records visible even after the original Store package is updated
            // or removed, so the user can still see and restore the independent copy.
            foreach (var rec in state.Installs)
            {
                if (!string.Equals(rec.Mode, CopyInjector.CopyMode, StringComparison.OrdinalIgnoreCase)) continue;
                bool present = merged.Any(i =>
                    string.Equals(i.Id, rec.Id, StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(NormalizePath(i.AsarPath), NormalizePath(rec.AsarPath), StringComparison.OrdinalIgnoreCase));
                if (present) continue;
                merged.Add(new CodexInstallation
                {
                    Id = rec.Id,
                    Source = "CopyRecord",
                    PackageFullName = rec.PackageFullName,
                    PackageFamilyName = rec.PackageFamilyName,
                    Version = rec.Version,
                    InstallLocation = rec.InstallLocation,
                    AppDir = rec.AppDir,
                    ExePath = rec.ExePath,
                    AsarPath = rec.AsarPath,
                    WebviewAsarPath = Path.Combine(rec.AppDir, "resources", "webview.asar"),
                });
            }
        }
        foreach (var inst in merged) Evaluate(inst, state);

        return merged
            .OrderByDescending(i => i.CurrentUserRegistered)
            .ThenByDescending(i => ParseVersion(i.Version))
            .ThenBy(i => i.InstallLocation, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    public static string NormalizePath(string path)
    {
        try { return Path.GetFullPath(path).TrimEnd('\\', '/'); }
        catch { return (path ?? "").TrimEnd('\\', '/'); }
    }

    private static Version ParseVersion(string version)
        => Version.TryParse(version ?? "", out var v) ? v : new Version(0, 0, 0, 0);

    private static List<CodexInstallation> MergeByLocation(List<CodexInstallation> raw)
    {
        var merged = new List<CodexInstallation>();
        var index = new Dictionary<string, CodexInstallation>(StringComparer.OrdinalIgnoreCase);
        foreach (var inst in raw)
        {
            string key = NormalizePath(inst.InstallLocation);
            if (!index.TryGetValue(key, out var existing))
            {
                index[key] = inst;
                merged.Add(inst);
                continue;
            }
            if (inst.Source == "AppxCurrentUser")
            {
                existing.CurrentUserRegistered = true;
                existing.Source = "AppxCurrentUser";
            }
            if (string.IsNullOrEmpty(existing.PackageFullName) && !string.IsNullOrEmpty(inst.PackageFullName))
            {
                existing.PackageFullName = inst.PackageFullName;
                existing.PackageFamilyName = inst.PackageFamilyName;
                existing.Id = inst.Id;
            }
            if (string.IsNullOrEmpty(existing.Version) && !string.IsNullOrEmpty(inst.Version))
                existing.Version = inst.Version;
        }
        return merged;
    }

    // ---------- Appx discovery via Windows PowerShell ----------

    private static List<CodexInstallation> QueryAppxPackages()
    {
        var list = new List<CodexInstallation>();
        string script = """
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$items = New-Object System.Collections.ArrayList
function Add-Pkg($p, $src) {
  if ($null -eq $p) { return }
  try {
    if ([string]$p.Name -ne 'OpenAI.Codex') { return }
    $loc = [string]$p.InstallLocation
    if (-not $loc) { return }
    [void]$items.Add([pscustomobject]@{
      source = $src
      packageFullName = [string]$p.PackageFullName
      packageFamilyName = [string]$p.PackageFamilyName
      version = $p.Version.ToString()
      installLocation = $loc
      status = [string]$p.Status
    })
  } catch {}
}
Get-AppxPackage -Name 'OpenAI.Codex' | ForEach-Object { Add-Pkg $_ 'AppxCurrentUser' }
Get-AppxPackage -AllUsers -Name 'OpenAI.Codex' | ForEach-Object { Add-Pkg $_ 'AppxAllUsers' }
if ($items.Count -eq 0) {
  '[]'
} else {
  '[' + (($items | ForEach-Object { $_ | ConvertTo-Json -Compress }) -join ',') + ']'
}
""";
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = "powershell.exe",
                Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand " +
                            Convert.ToBase64String(Encoding.Unicode.GetBytes(script)),
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };
            using var proc = Process.Start(psi);
            if (proc == null) return list;
            string stdout = proc.StandardOutput.ReadToEnd();
            proc.StandardError.ReadToEnd();
            if (!proc.WaitForExit(25000))
            {
                try { proc.Kill(true); } catch { }
            }
            string trimmed = stdout.Trim();
            int start = trimmed.IndexOf('[');
            if (start < 0) return list;
            using var doc = JsonDocument.Parse(trimmed[start..]);
            if (doc.RootElement.ValueKind != JsonValueKind.Array) return list;
            foreach (var el in doc.RootElement.EnumerateArray())
            {
                if (el.ValueKind != JsonValueKind.Object) continue;
                string source = GetJsonString(el, "source");
                string packageFullName = GetJsonString(el, "packageFullName");
                string packageFamilyName = GetJsonString(el, "packageFamilyName");
                string version = GetJsonString(el, "version");
                string installLocation = GetJsonString(el, "installLocation");
                if (string.IsNullOrWhiteSpace(installLocation)) continue;
                var inst = new CodexInstallation
                {
                    Id = string.IsNullOrEmpty(packageFullName) ? MakeDirId(installLocation) : packageFullName,
                    Source = string.IsNullOrEmpty(source) ? "AppxCurrentUser" : source,
                    PackageFullName = packageFullName,
                    PackageFamilyName = packageFamilyName,
                    Version = version,
                    CurrentUserRegistered = source == "AppxCurrentUser",
                };
                HydrateLayout(inst, installLocation);
                list.Add(inst);
            }
        }
        catch (Exception ex)
        {
            ModifierLog.Warn("Get-AppxPackage 检测失败（将回退目录扫描）：" + ex.Message);
        }
        return list;
    }

    private static string GetJsonString(JsonElement el, string name)
        => el.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.String ? (p.GetString() ?? "") : "";

    // ---------- Directory scanning (fallback + non-MSIX / extra installs) ----------

    private static IEnumerable<CodexInstallation> ScanDirectories()
    {
        var results = new List<CodexInstallation>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void TryAdd(string dir, string? versionHint)
        {
            try
            {
                if (string.IsNullOrWhiteSpace(dir)) return;
                if (!Directory.Exists(dir)) return;
                string full = NormalizePath(dir);
                if (!seen.Add(full)) return;
                var inst = FromDirectory(full, versionHint);
                if (inst != null) results.Add(inst);
            }
            catch { /* skip inaccessible candidates */ }
        }

        // WindowsApps scan: catches stale/other-user package folders even if Get-AppxPackage is restricted.
        try
        {
            string windowsApps = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "WindowsApps");
            if (Directory.Exists(windowsApps))
            {
                foreach (var dir in Directory.EnumerateDirectories(windowsApps, "OpenAI.Codex_*"))
                {
                    string name = Path.GetFileName(dir);
                    if (name.StartsWith("OpenAI.CodexPrimaryRuntime", StringComparison.OrdinalIgnoreCase)) continue;
                    TryAdd(dir, InferVersionFromName(name));
                }
            }
        }
        catch { /* not elevated or hidden */ }

        foreach (var dir in CommonStandaloneDirs()) TryAdd(dir, null);
        return results;
    }

    private static IEnumerable<string> CommonStandaloneDirs()
    {
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        if (!string.IsNullOrEmpty(local))
        {
            yield return Path.Combine(local, "Programs", "Codex");
            yield return Path.Combine(local, "Programs", "OpenAI Codex");
            yield return Path.Combine(local, "Programs", "openai-codex");
            yield return Path.Combine(local, "Programs", "ChatGPT");
            yield return Path.Combine(local, "OpenAI", "Codex");
            yield return Path.Combine(local, "OpenAI", "ChatGPT");
        }
        if (!string.IsNullOrEmpty(pf))
        {
            yield return Path.Combine(pf, "Codex");
            yield return Path.Combine(pf, "OpenAI", "Codex");
            yield return Path.Combine(pf, "OpenAI Codex");
        }
        if (!string.IsNullOrEmpty(pf86))
        {
            yield return Path.Combine(pf86, "Codex");
            yield return Path.Combine(pf86, "OpenAI", "Codex");
        }
    }

    private static CodexInstallation? FromDirectory(string dir, string? versionHint)
    {
        string full;
        try { full = NormalizePath(dir); } catch { return null; }
        var inst = new CodexInstallation
        {
            Id = MakeDirId(full),
            Source = "Directory",
            Version = versionHint ?? "",
            CurrentUserRegistered = false,
        };
        HydrateLayout(inst, full);
        if (!File.Exists(inst.ExePath) || !File.Exists(inst.AsarPath) || !File.Exists(inst.WebviewAsarPath))
            return null;
        if (string.IsNullOrEmpty(inst.Version)) inst.Version = InferVersionFromName(Path.GetFileName(full));
        if (string.IsNullOrEmpty(inst.Version)) inst.Version = InferVersionFromName(full);
        string norm = full.TrimEnd('\\');
        bool inWindowsApps = norm.IndexOf(@"\WindowsApps\", StringComparison.OrdinalIgnoreCase) >= 0 ||
            norm.EndsWith(@"\WindowsApps", StringComparison.OrdinalIgnoreCase);
        string? family = inWindowsApps ? InferPackageFamilyFromPath(full) : null;
        if (!string.IsNullOrEmpty(family)) inst.PackageFamilyName = family;
        return inst;
    }

    private static string? InferPackageFamilyFromPath(string path)
    {
        string name = Path.GetFileName(NormalizePath(path));
        var parts = name.Split('_');
        if (parts.Length < 5 || parts[0].Length == 0 || parts[^1].Length == 0) return null;
        if (!parts[0].Contains('.')) return null;
        return parts[0] + "_" + parts[^1];
    }

    private static void HydrateLayout(CodexInstallation inst, string location)
    {
        inst.InstallLocation = NormalizePath(location);
        string appDir = Path.Combine(inst.InstallLocation, "app");
        if (File.Exists(Path.Combine(appDir, "ChatGPT.exe"))) inst.AppDir = appDir;
        else if (File.Exists(Path.Combine(inst.InstallLocation, "ChatGPT.exe"))) inst.AppDir = inst.InstallLocation;
        else inst.AppDir = appDir;
        inst.ExePath = Path.Combine(inst.AppDir, "ChatGPT.exe");
        inst.AsarPath = Path.Combine(inst.AppDir, "resources", "app.asar");
        inst.WebviewAsarPath = Path.Combine(inst.AppDir, "resources", "webview.asar");
    }

    private static string MakeDirId(string path)
        => "dir-" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(NormalizePath(path).ToLowerInvariant())))[..16].ToLowerInvariant();

    private static string InferVersionFromName(string text)
    {
        if (string.IsNullOrEmpty(text)) return "";
        var m = FolderVersionRegex.Match(text);
        if (m.Success) return m.Groups[1].Value;
        var generic = Regex.Match(text, @"(?<!\d)(\d{2}\.\d{4}\.\d{4,5}\.\d+)(?!\d)");
        return generic.Success ? generic.Groups[1].Value : "";
    }

    // ---------- State evaluation ----------

    private static void EvaluateCopyRecord(CodexInstallation inst, InstalledPatchRecord rec, PatchManifest? manifest)
    {
        var recManifest = PatchManifest.MatchById(rec.ManifestId) ?? manifest;
        inst.Manifest = recManifest;
        if (string.IsNullOrEmpty(inst.Version) && !string.IsNullOrEmpty(rec.Version)) inst.Version = rec.Version;

        bool copyOk = false;
        if (!string.IsNullOrEmpty(rec.CopyAppDir) && Directory.Exists(rec.CopyAppDir))
        {
            string copyAsar = Path.Combine(rec.CopyAppDir, "resources", "app.asar");
            string copyExe = Path.Combine(rec.CopyAppDir, "ChatGPT.exe");
            try
            {
                copyOk = File.Exists(copyAsar) && File.Exists(copyExe)
                    && string.Equals(AsarUtil.Sha256File(copyAsar), rec.PatchedAsarSha256, StringComparison.OrdinalIgnoreCase)
                    && string.Equals(AsarUtil.Sha256File(copyExe), rec.PatchedExeSha256, StringComparison.OrdinalIgnoreCase);
            }
            catch { copyOk = false; }
        }

        bool asarOrig = string.Equals(inst.AsarSha256, rec.OriginalAsarSha256, StringComparison.OrdinalIgnoreCase);
        bool exeOrig = string.Equals(inst.ExeSha256, rec.OriginalExeSha256, StringComparison.OrdinalIgnoreCase);
        bool sourceIntact = asarOrig && exeOrig;

        if (copyOk)
        {
            inst.State = InstallState.Injected;
            inst.Reason = sourceIntact
                ? "已注入（独立副本：原商店安装未改动，请用「Codex 插件版」快捷方式启动）"
                : "已注入（独立完整副本仍可用；原商店安装已更新/移除，请继续用「Codex 插件版」快捷方式）";
            return;
        }
        if (!sourceIntact)
        {
            inst.State = InstallState.Modified;
            inst.Reason = "独立副本缺失或不完整，且原商店安装已变化；请执行一键恢复清理后重新注入";
            return;
        }
        inst.State = InstallState.Ready;
        inst.Manifest = manifest ?? recManifest;
        inst.Reason = "受支持版本，可注入（独立副本缺失或不完整，重新注入可修复）";
    }

    private static void Evaluate(CodexInstallation inst, PatchState? state)
    {
        try
        {
            inst.Manifest = null;
            var rec = state?.Installs.FirstOrDefault(r =>
                string.Equals(NormalizePath(r.AsarPath), NormalizePath(inst.AsarPath), StringComparison.OrdinalIgnoreCase) ||
                string.Equals(r.Id, inst.Id, StringComparison.OrdinalIgnoreCase));

            if (rec != null && string.Equals(rec.Mode, CopyInjector.CopyMode, StringComparison.OrdinalIgnoreCase))
            {
                bool sourceFiles = File.Exists(inst.ExePath) && File.Exists(inst.AsarPath);
                inst.AsarSha256 = "";
                inst.ExeSha256 = "";
                if (sourceFiles)
                {
                    try
                    {
                        inst.AsarSha256 = AsarUtil.Sha256File(inst.AsarPath);
                        inst.ExeSha256 = AsarUtil.Sha256File(inst.ExePath);
                    }
                    catch { sourceFiles = false; }
                }
                var recManifest = PatchManifest.MatchById(rec.ManifestId) ?? PatchManifest.MatchByVersion(inst.Version);
                EvaluateCopyRecord(inst, rec, recManifest);
                return;
            }

            if (!File.Exists(inst.ExePath) || !File.Exists(inst.AsarPath) || !File.Exists(inst.WebviewAsarPath))
            {
                inst.State = InstallState.Invalid;
                inst.Reason = "关键文件缺失（app.asar / webview.asar / ChatGPT.exe）";
                return;
            }
            inst.AsarSha256 = AsarUtil.Sha256File(inst.AsarPath);
            inst.ExeSha256 = AsarUtil.Sha256File(inst.ExePath);

            var manifest = !string.IsNullOrEmpty(inst.Version)
                ? PatchManifest.MatchByVersion(inst.Version)
                : PatchManifest.All.FirstOrDefault(m =>
                    m.OriginalAsarSha256 == inst.AsarSha256 && m.OriginalExeSha256 == inst.ExeSha256);
            inst.Manifest = manifest ?? PatchManifest.MatchByVersion(inst.Version);

            if (rec != null)
            {
                var recManifest = PatchManifest.MatchById(rec.ManifestId);
                if (string.IsNullOrEmpty(inst.Version) && !string.IsNullOrEmpty(rec.Version)) inst.Version = rec.Version;
                bool asarPatched = string.Equals(inst.AsarSha256, rec.PatchedAsarSha256, StringComparison.OrdinalIgnoreCase);
                bool exePatched = string.Equals(inst.ExeSha256, rec.PatchedExeSha256, StringComparison.OrdinalIgnoreCase);
                bool asarOrig = string.Equals(inst.AsarSha256, rec.OriginalAsarSha256, StringComparison.OrdinalIgnoreCase);
                bool exeOrig = string.Equals(inst.ExeSha256, rec.OriginalExeSha256, StringComparison.OrdinalIgnoreCase);

                if (asarPatched && exePatched)
                {
                    inst.State = InstallState.Injected;
                    inst.Manifest = recManifest ?? manifest;
                    inst.Reason = "已注入（可一键恢复）";
                    return;
                }
                if ((asarPatched && exeOrig) || (asarOrig && exePatched))
                {
                    inst.State = InstallState.Modified;
                    inst.Reason = "上次注入未完整完成；可执行一键恢复后再重新注入";
                    return;
                }
                if (!(asarOrig && exeOrig))
                {
                    inst.State = InstallState.Modified;
                    inst.Reason = "文件已被外部修改（既不是原始版本也不是本工具的注入版本）";
                    return;
                }
                // else: stale record but files are original — fall through to normal evaluation.
            }

            if (manifest != null)
            {
                bool hashesMatch = inst.AsarSha256 == manifest.OriginalAsarSha256 && inst.ExeSha256 == manifest.OriginalExeSha256;
                bool versionOk = string.IsNullOrEmpty(inst.Version) || inst.Version == manifest.Version;
                if (hashesMatch && versionOk)
                {
                    inst.State = InstallState.Ready;
                    inst.Reason = "受支持版本，可注入";
                    return;
                }
                if (versionOk)
                {
                    inst.State = InstallState.UnsupportedBuild;
                    inst.Reason = "版本号匹配但文件哈希不匹配（可能被更新或修改过），已拒绝操作";
                    return;
                }
            }

            if (!string.IsNullOrEmpty(inst.Version) && PatchManifest.MatchByVersion(inst.Version) == null)
            {
                inst.State = InstallState.UnsupportedVersion;
                inst.Reason = $"仅支持 {string.Join(" / ", PatchManifest.All.Select(m => m.Version))}，检测到 {inst.Version}";
                return;
            }

            inst.State = InstallState.UnsupportedBuild;
            inst.Reason = string.IsNullOrEmpty(inst.Version)
                ? "未知版本且文件哈希不匹配，已拒绝操作"
                : "不受支持的构建";
        }
        catch (Exception ex)
        {
            inst.State = InstallState.Invalid;
            inst.Reason = "检查失败：" + ex.Message;
        }
    }
}
