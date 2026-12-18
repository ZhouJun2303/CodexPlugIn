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
        if (overrideDirectories == null || overrideDirectories.Count == 0)
        {
            // Keep the retained directory visible even when the Store app was reinstalled.
            // It is not an AppX registration and must not share the Store ID or activation path.
            var retained = FindUnregisteredLayout(merged, WritablePackage.LayoutRoot);
            if (retained != null) merged.Add(retained);

            // Once the current user has a writable registered package (for example after migration),
            // ignore unregistered stale WindowsApps folder scans for the same package family.
            var registeredFamilies = merged
                .Where(i => i.CurrentUserRegistered && i.IsAppx && !string.IsNullOrEmpty(i.PackageFamilyName))
                .Select(i => i.PackageFamilyName)
                .ToHashSet(StringComparer.OrdinalIgnoreCase);
            if (registeredFamilies.Count > 0)
            {
                merged.RemoveAll(i => !i.CurrentUserRegistered &&
                    !string.IsNullOrEmpty(i.PackageFamilyName) && registeredFamilies.Contains(i.PackageFamilyName));
            }
        }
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
        if (merged.Any(i => i.IsUnregisteredLayout))
        {
            foreach (var store in merged.Where(i => i.Protected && i.State == InstallState.Ready &&
                         i.PackageFamilyName.Equals(WritablePackage.FamilyName, StringComparison.OrdinalIgnoreCase)))
            {
                store.State = InstallState.Protected;
                store.Reason = "已有独立目录，保留商店安装。请查看独立目录的校验结果。";
                store.UpdateControl = "保留商店更新策略";
            }
        }

        return merged
            .OrderByDescending(i => i.IsUnregisteredLayout)
            .ThenByDescending(i => i.CurrentUserRegistered)
            .ThenByDescending(i => ParseVersion(i.Version))
            .ThenBy(i => i.InstallLocation, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    internal static CodexInstallation? FindUnregisteredLayout(IEnumerable<CodexInstallation> known, string root)
    {
        if (!Directory.Exists(root) || known.Any(i => LegacyCopy.Same(i.InstallLocation, root))) return null;
        try
        {
            string version = WritablePackage.ReadLayoutVersion(root);
            var inst = FromDirectory(root, version);
            if (inst == null || !LegacyCopy.Same(inst.AppDir, Path.Combine(root, "app"))) return null;
            inst.Source = "UnregisteredLayout";
            inst.UpdateControl = "仅拦截目录版应用内更新，保留商店更新策略";
            return inst;
        }
        catch (Exception ex)
        {
            ModifierLog.Warn("未使用保留的可写目录：" + ex.Message);
            return null;
        }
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
$ProgressPreference = 'SilentlyContinue'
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
            psi.Environment["PSModulePath"] = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\Modules");
            using var proc = Process.Start(psi);
            if (proc == null) return list;
            var output = proc.StandardOutput.ReadToEndAsync();
            var error = proc.StandardError.ReadToEndAsync();
            if (!proc.WaitForExit(25000))
            {
                try { proc.Kill(true); } catch { }
                throw new TimeoutException("查询 AppX 注册超时");
            }
            if (proc.ExitCode != 0) throw new InvalidOperationException(error.GetAwaiter().GetResult().Trim());
            string trimmed = output.GetAwaiter().GetResult().Trim();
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
        => Evaluate(inst, state, forceCompat, WritablePackage.VerifyPublisher);

    internal static void Evaluate(CodexInstallation inst, PatchState? state, bool forceCompat, Action<string> verifyPublisher)
    {
        inst.Compatibility = "未评估";
        inst.AboutVersion = inst.HeaderSha256 = inst.ExeSha256 = inst.AsarSha256 = "";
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
            var pendingRecords = records.Where(r => r.Status == "pending").ToList();
            bool resumableReinject = pendingRecords.Count > 0 &&
                pendingRecords.All(r => r.Mode == "inplace" && r.Reinjecting);
            if (pendingRecords.Count > 0 && !resumableReinject)
            {
                Reject(InstallState.PendingRecovery, "检测到未完成的操作，请先取消注入并校验备份");
                return;
            }
            if (inst.IsWritablePackage && !inst.CurrentUserRegistered)
            {
                Reject(InstallState.Protected, "该可写包仅在其他账号下注册，不修改其安装文件");
                return;
            }
            if (!File.Exists(inst.ExePath) || !File.Exists(inst.AsarPath) || !File.Exists(inst.WebviewAsarPath))
            {
                Reject(InstallState.Invalid, "关键文件缺失或旧安装已移除");
                return;
            }
            inst.AsarSha256 = AsarUtil.Sha256File(inst.AsarPath);
            inst.ExeSha256 = AsarUtil.Sha256File(inst.ExePath);
            if (resumableReinject && rec != null)
            {
                bool validFiles =
                    (inst.AsarSha256 == rec.OriginalAsarSha256 || inst.AsarSha256 == rec.PatchedAsarSha256) &&
                    (inst.ExeSha256 == rec.OriginalExeSha256 || inst.ExeSha256 == rec.PatchedExeSha256);
                if (!validFiles)
                {
                    Reject(InstallState.PendingRecovery, "上次重新注入未完成，且安装文件已发生变化；请先取消注入并校验备份");
                    return;
                }
                inst.State = InstallState.Injected;
                inst.Reason = "检测到上次未完成的重新注入，可再次点击「重新注入」继续，或取消注入恢复原文件";
                return;
            }
            if (rec != null)
            {
                bool ours = rec.PatchedAsarSha256 == inst.AsarSha256 && rec.PatchedExeSha256 == inst.ExeSha256;
                if (ours)
                {
                    Reject(InstallState.Injected, "已注入，可取消注入并恢复原始文件");
                    if (inst.IsUnregisteredLayout)
                        inst.Reason += state?.Launch != null ? "。可从桌面或 Windows 搜索「Codex」启动。" : "。可点击「修复启动入口」创建快捷方式。";
                    return;
                }
                if (rec.Status != "pending")
                {
                    // A previous restore may have put the official files back but
                    // failed to remove patch-state.json (for example when CC Switch
                    // edited config.toml). Do not let that stale record block a
                    // reinstall or re-injection forever.
                    EvaluateOriginal(inst, forceCompat, verifyPublisher);
                    if (inst.State == InstallState.Ready)
                    {
                        inst.Reason = "检测到旧恢复记录，但当前文件已是可校验的官方版本；重新注入会更新恢复记录。";
                        return;
                    }
                }
                Reject(InstallState.Modified, "安装状态已变化，请检查恢复记录");
                return;
            }

            EvaluateOriginal(inst, forceCompat, verifyPublisher);
        }
        catch (Exception ex)
        {
            Reject(InstallState.Invalid, "兼容性检查失败：" + ex.Message);
        }
    }

    internal static void EvaluateOriginal(CodexInstallation inst, bool forceCompat, Action<string> verifyPublisher)
    {
        inst.Manifest = null;
        void Ready(PatchManifest verified, string compatibility)
        {
            inst.Manifest = verified;
            inst.Compatibility = compatibility;
            inst.State = InstallState.Ready;
            inst.Reason = inst.IsUnregisteredLayout
                ? "注入后自动创建「Codex」快捷方式并注册 codex://，保留商店版。"
                : inst.Protected
                ? "将复制到独立目录并设置「Codex」启动入口，保留商店版。"
                : inst.IsAppx
                    ? "可写注册包：可直接原地修改并保留原 Codex 入口"
                    : "可原地修改：注入时启用更新屏蔽策略并拦截应用内更新";
        }
        void Reject(InstallState status, string reason)
        {
            inst.State = status;
            inst.Reason = reason;
        }

        try
        {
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
            var manifest = string.IsNullOrEmpty(inst.Version) ? null : PatchManifest.MatchByVersion(inst.Version);
            // A writable registration keeps the original app content but raises the MSIX revision,
            // so fall back to the about-page version when the package revision no longer matches.
            manifest ??= PatchManifest.MatchByAboutVersion(inst.AboutVersion);
            if (manifest != null && (manifest.OriginalAsarSha256 != inst.AsarSha256 ||
                manifest.OriginalExeSha256 != inst.ExeSha256 || manifest.AboutVersion != inst.AboutVersion ||
                manifest.OriginalHeaderSha256 != inst.HeaderSha256 || manifest.OriginalAsarSize != bytes.LongLength ||
                manifest.OriginalExeSize != new FileInfo(inst.ExePath).Length))
            {
                Reject(InstallState.UnsupportedBuild, "已收录版本的文件或元数据不匹配，禁止强制覆盖");
                return;
            }
            bool sameSeries = PatchManifest.IsCompatibleVersion(inst.Version, inst.AboutVersion);
            if (manifest == null && !sameSeries && !forceCompat)
            {
                Reject(InstallState.UnsupportedVersion, $"仅自动兼容 {PatchManifest.CompatibleMajorVersion}.x，包版本与关于页版本的前两段需一致。可勾选只读评估查看归档检查结果。");
                return;
            }

            string? entry = json.GetProperty("main").GetString();
            var profile = manifest ?? PatchManifest.All.FirstOrDefault(m => m.MainEntryPath == entry &&
                Version.Parse(m.AboutVersion).Major == PatchManifest.CompatibleMajorVersion);
            if (json.GetProperty("name").GetString() != "openai-codex-electron" ||
                !Version.TryParse(inst.AboutVersion, out _) || profile == null || profile.MainEntryPath != entry ||
                layout.Find(profile.MainEntryPath) is not { Unpacked: false, Size: > 0 } main ||
                (json.TryGetProperty("type", out var type) && type.GetString() == "module") ||
                layout.Files.Any(f => f.Path.StartsWith(profile.PluginDir + "/", StringComparison.OrdinalIgnoreCase)) ||
                AsarUtil.ReadFileBytes(layout, main).AsSpan().IndexOf(".codex-plugin/bootstrap.js"u8) >= 0)
                throw new InvalidDataException("应用身份、主入口或归档布局不兼容");
            if (layout.Files.Any(f => !f.Unpacked &&
                (f.Node["integrity"]?["algorithm"]?.GetValue<string>() != "SHA256" ||
                 f.Node["integrity"]?["hash"]?.GetValue<string>()?.Length != 64)))
                throw new InvalidDataException("归档缺少完整性数据");
            if (!AsarValidator.ValidateStructure(bytes, out string error) || !AsarValidator.ValidateIntegrity(bytes, out error))
                throw new InvalidDataException(error);

            if (manifest != null)
            {
                Ready(manifest, "已收录，原文件哈希及归档完整性通过");
                return;
            }
            if (!sameSeries)
            {
                inst.Compatibility = "只读评估通过，归档和入口符合预期";
                Reject(InstallState.UnsupportedBuild, "超出自动兼容范围或包版本与关于页版本不一致，无法注入。");
                return;
            }

            // Keep the signed file open without write/delete sharing until the
            // publisher and its embedded ASAR digest have both been checked.
            using var exeFile = File.OpenRead(inst.ExePath);
            if (exeFile.Length > 256 * 1024 * 1024) throw new InvalidDataException("程序过大，无法核验");
            var exe = new byte[exeFile.Length];
            exeFile.ReadExactly(exe);
            if (AsarUtil.Sha256Hex(exe) != inst.ExeSha256) throw new IOException("检测期间程序发生变化");
            ExeIntegrity.ValidateBinding(exe, inst.HeaderSha256);
            verifyPublisher(inst.ExePath);
            Ready(profile.ForVerifiedBuild(inst, bytes.LongLength, exe.LongLength),
                $"同主版本兼容 · {PatchManifest.CompatibleMajorVersion}.x · OpenAI 签名、入口及归档校验通过，运行效果待验证");
        }
        catch (Exception ex)
        {
            Reject(InstallState.Invalid, "兼容性检查失败：" + ex.Message);
        }
    }
}
