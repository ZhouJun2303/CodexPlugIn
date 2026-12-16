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

    public static List<CodexInstallation> Locate(PatchState? state, IReadOnlyList<string>? overrideDirectories = null, bool forceCompat = false)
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
            // Show pending or orphaned records separately for recovery.
            foreach (var rec in state.Installs)
            {
                if (rec.Mode != "copy" && rec.Status != "pending") continue;
                bool present = merged.Any(i =>
                    string.Equals(i.Id, rec.Id, StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(NormalizePath(i.AsarPath), NormalizePath(rec.AsarPath), StringComparison.OrdinalIgnoreCase));
                if (present) continue;
                merged.Add(new CodexInstallation
                {
                    Id = rec.Id,
                    Source = "RecoveryRecord",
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
        foreach (var inst in merged) Evaluate(inst, state, forceCompat);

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
            string key = NormalizePath(inst.ExePath);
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

    internal static void Evaluate(CodexInstallation inst, PatchState? state, bool forceCompat)
    {
        inst.Compatibility = "未评估";
        inst.IsKnownBuild = false;
        inst.Manifest = null;
        void Reject(InstallState status, string reason)
        {
            inst.State = status;
            inst.Reason = reason;
        }

        try
        {
            var records = state?.Installs.Where(r =>
                string.Equals(NormalizePath(r.AsarPath), NormalizePath(inst.AsarPath), StringComparison.OrdinalIgnoreCase) ||
                string.Equals(r.Id, inst.Id, StringComparison.OrdinalIgnoreCase)).ToList() ?? [];
            inst.LegacyCopy = records.Any(r => r.Mode == "copy");
            var rec = records.FirstOrDefault(r => r.Mode == "inplace");
            if (records.Any(r => r.Status == "pending"))
            {
                Reject(InstallState.PendingRecovery, "检测到未完成的操作，请先取消注入并校验备份");
                return;
            }
            if (!File.Exists(inst.ExePath) || !File.Exists(inst.AsarPath) || !File.Exists(inst.WebviewAsarPath))
            {
                Reject(InstallState.Invalid, "关键文件缺失或旧安装已移除");
                return;
            }
            inst.AsarSha256 = AsarUtil.Sha256File(inst.AsarPath);
            inst.ExeSha256 = AsarUtil.Sha256File(inst.ExePath);
            if (rec != null)
            {
                bool ours = rec.PatchedAsarSha256 == inst.AsarSha256 && rec.PatchedExeSha256 == inst.ExeSha256;
                Reject(ours ? InstallState.Injected : InstallState.Modified,
                    ours ? "旧版原地补丁，可取消注入。更新控制未验证" : "安装状态已变化，请检查恢复记录");
                return;
            }

            if (new FileInfo(inst.AsarPath).Length > 256 * 1024 * 1024)
                throw new InvalidDataException("归档超出兼容性检查范围");
            var bytes = File.ReadAllBytes(inst.AsarPath);
            if (AsarUtil.Sha256Hex(bytes) != inst.AsarSha256) throw new IOException("检测期间文件发生变化");
            var layout = AsarLayout.Parse(bytes);
            inst.HeaderSha256 = AsarUtil.Sha256Hex(layout.HeaderJson);
            var meta = layout.Find("package.json");
            if (meta == null || meta.Unpacked || meta.Size > 1048576) throw new InvalidDataException("缺少应用元数据");
            using var doc = JsonDocument.Parse(AsarUtil.ReadFileBytes(layout, meta));
            var json = doc.RootElement;
            inst.AboutVersion = json.GetProperty("version").GetString() ?? "";
            var manifest = string.IsNullOrEmpty(inst.Version)
                ? PatchManifest.All.FirstOrDefault(m => m.AboutVersion == inst.AboutVersion)
                : PatchManifest.MatchByVersion(inst.Version);
            if (manifest != null && (manifest.OriginalAsarSha256 != inst.AsarSha256 ||
                manifest.OriginalExeSha256 != inst.ExeSha256 || manifest.AboutVersion != inst.AboutVersion ||
                manifest.OriginalHeaderSha256 != inst.HeaderSha256 || manifest.OriginalAsarSize != bytes.LongLength ||
                manifest.OriginalExeSize != new FileInfo(inst.ExePath).Length))
            {
                Reject(InstallState.UnsupportedBuild, "已收录版本的文件或元数据不匹配，禁止强制覆盖");
                return;
            }
            if (manifest == null && !forceCompat)
            {
                Reject(InstallState.UnsupportedVersion, "版本未收录，可启用强制兼容评估");
                return;
            }

            string? entry = json.GetProperty("main").GetString();
            if (json.GetProperty("name").GetString() != "openai-codex-electron" ||
                !Version.TryParse(inst.AboutVersion, out _) || !PatchManifest.All.Any(m => m.MainEntryPath == entry) ||
                layout.Find(entry!) is not { Unpacked: false, Size: > 0 } ||
                layout.Files.Any(f => f.Path.StartsWith(".codex-plugin/", StringComparison.OrdinalIgnoreCase)))
                throw new InvalidDataException("应用身份、主入口或归档布局不兼容");
            if (layout.Files.Any(f => !f.Unpacked &&
                (f.Node["integrity"]?["algorithm"]?.GetValue<string>() != "SHA256" ||
                 f.Node["integrity"]?["hash"]?.GetValue<string>()?.Length != 64)))
                throw new InvalidDataException("归档缺少完整性数据");
            if (!AsarValidator.ValidateStructure(bytes, out string error) || !AsarValidator.ValidateIntegrity(bytes, out error))
                throw new InvalidDataException(error);

            inst.Manifest = manifest;
            inst.IsKnownBuild = manifest != null;
            inst.Compatibility = manifest != null ? "原始版本、文件哈希及归档完整性通过"
                : "归档和入口检查通过，未收录构建的来源及运行接口未验证";
            if (inst.Protected)
            {
                Reject(InstallState.Protected, "MSIX 受系统保护，禁止原地修改。无法验证商店及应用内更新控制");
                return;
            }
            if (manifest == null)
            {
                Reject(InstallState.UnsupportedBuild, inst.Compatibility);
                return;
            }
            // No verified application-specific update policy exists for the known builds.
            // A machine-wide Store setting is never an update-control guarantee.
            Reject(InstallState.UpdatesUnverified, inst.UpdateControl);
        }
        catch (Exception ex)
        {
            Reject(InstallState.Invalid, "兼容性检查失败：" + ex.Message);
        }
    }
}
