using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;

namespace CodexPlugIn.Core;

/// <summary>
/// Store/MSIX installs under WindowsApps are protected by the Windows process trust label
/// (SYSTEM_PROCESS_TRUST_LABEL_ACE, e.g. S-1-19-512-4096), which denies WriteData/AddFile even
/// to elevated administrators who own the file. Instead of modifying the package in place we
/// mirror the app directory into a user-writable location, replace only ChatGPT.exe and
/// resources\app.asar with the patched files, and junction/symlink everything else.
/// </summary>
public static class CopyInjector
{
    public const string CopyMode = "copy";
    public const string InPlaceMode = "inplace";
    public const string ShortcutFileName = "Codex 插件版.lnk";
    public const string LaunchEnv = "CODEX_PLUGIN_COPY";
    public const string UserDataEnv = "CODEX_ELECTRON_USER_DATA_PATH";

    private static readonly HashSet<string> ProfileSkipDirs = new(StringComparer.OrdinalIgnoreCase)
    {
        "Cache", "Code Cache", "GPUCache", "GPUPersistentCache", "DawnGraphiteCache", "DawnWebGPUCache",
        "GraphiteDawnCache", "ShaderCache", "GrShaderCache", "Crashpad", "component_crx_cache",
        "extensions_crx_cache", "WasmTtsEngine", "WidevineCdm",
        "ActorSafetyLists", "AmountExtractionHeuristicRegexes", "CaptchaProviders", "CertificateRevocation",
        "Crowd Deny", "MEIPreload", "OnDeviceHeadSuggestModel", "OptGuidePredictionModels",
        "OptimizationGuideModelsManifest", "OptimizationHints", "OriginTrials", "PKIMetadata",
        "SSLErrorAssistant", "Safe Browsing", "SafetyTips", "Subresource Filter", "TrustTokenKeyCommitments",
        "ZxcvbnData", "segmentation_platform", "hyphen-data", "component_crx_cache", "extensions_crx_cache",
        "BrowserMetrics", "CodexCache", "CacheStorage", "Service Worker",
    };

    public static bool IsWindowsAppsInstall(CodexInstallation inst)
    {
        string loc = inst.InstallLocation ?? "";
        return inst.IsAppx
            || loc.IndexOf(@"\WindowsApps\", StringComparison.OrdinalIgnoreCase) >= 0
            || loc.EndsWith(@"\WindowsApps", StringComparison.OrdinalIgnoreCase);
    }

    public static string CopyRootFor(string installId)
        => Path.Combine(ModifierLog.DataDir, "app", Injector.SafeDirName(installId));

    public static string CopyAppDirFor(string copyRoot) => Path.Combine(copyRoot, "app");

    public static string ProfileDir => Path.Combine(ModifierLog.DataDir, "profile");

    // ---------- mirror ----------

    public static void CreateMirror(string sourceAppDir, string destAppDir, byte[] patchedAsar, byte[] patchedExe, Action<string> log)
    {
        if (!Directory.Exists(sourceAppDir))
            throw new DirectoryNotFoundException("找不到原始 Codex 应用目录：" + sourceAppDir);
        AclHelper.EnablePrivileges();
        DeleteTreeSafe(destAppDir);
        if (Directory.Exists(destAppDir))
            throw new IOException("无法清理旧的独立副本目录（可能有进程占用）：" + destAppDir);
        Directory.CreateDirectory(destAppDir);

        int linked = 0, copied = 0;
        foreach (var entry in Directory.EnumerateFileSystemEntries(sourceAppDir))
        {
            string name = Path.GetFileName(entry);
            string dest = Path.Combine(destAppDir, name);
            if (IsDirectory(entry))
            {
                if (string.Equals(name, "resources", StringComparison.OrdinalIgnoreCase))
                {
                    Directory.CreateDirectory(dest);
                    foreach (var rentry in Directory.EnumerateFileSystemEntries(entry))
                    {
                        string rname = Path.GetFileName(rentry);
                        string rdest = Path.Combine(dest, rname);
                        if (IsDirectory(rentry)) LinkOrCopyDirectory(rentry, rdest, log, ref linked, ref copied);
                        else if (string.Equals(rname, "app.asar", StringComparison.OrdinalIgnoreCase)) File.WriteAllBytes(rdest, patchedAsar);
                        else if (string.Equals(rname, "webview.asar", StringComparison.OrdinalIgnoreCase))
                        {
                            // Electron/Codex fail to load asar archives through file symlinks;
                            // webview.asar must be a real copy like app.asar.
                            File.Copy(rentry, rdest, true);
                            copied++;
                        }
                        else LinkOrCopyFile(rentry, rdest, ref linked, ref copied);
                    }
                }
                else
                {
                    LinkOrCopyDirectory(entry, dest, log, ref linked, ref copied);
                }
            }
            else if (string.Equals(name, "ChatGPT.exe", StringComparison.OrdinalIgnoreCase))
            {
                File.WriteAllBytes(dest, patchedExe);
            }
            else
            {
                // Top-level loader/SxS files (manifest, chrome_elf.dll, chrome.dll, *.pak, ...) are copied
                // as real files; Chrome refuses to start/load some of them when they are symlinks.
                File.Copy(entry, dest, true);
                copied++;
            }
        }
        log($"已创建独立副本（链接 {linked} 项，复制 {copied} 项）：{destAppDir}");
    }

    private static bool IsDirectory(string path)
    {
        try { return (File.GetAttributes(path) & FileAttributes.Directory) != 0; }
        catch { return false; }
    }

    private static void LinkOrCopyFile(string src, string dest, ref int linked, ref int copied)
    {
        try
        {
            File.CreateSymbolicLink(dest, src);
            linked++;
            return;
        }
        catch { /* fall back to copy when symlinks are unavailable */ }
        try { if (File.Exists(dest) || Directory.Exists(dest)) File.Delete(dest); } catch { }
        File.Copy(src, dest, true);
        copied++;
    }

    private static void LinkOrCopyDirectory(string src, string dest, Action<string> log, ref int linked, ref int copied)
    {
        if (TryCreateJunction(src, dest) || TryCreateDirectorySymlink(src, dest))
        {
            linked++;
            return;
        }
        Directory.CreateDirectory(dest);
        foreach (var entry in Directory.EnumerateFileSystemEntries(src))
        {
            string name = Path.GetFileName(entry);
            string child = Path.Combine(dest, name);
            if (IsDirectory(entry)) LinkOrCopyDirectory(entry, child, log, ref linked, ref copied);
            else LinkOrCopyFile(entry, child, ref linked, ref copied);
        }
        copied++;
    }

    private static bool TryCreateJunction(string target, string link)
    {
        try
        {
            var psi = new ProcessStartInfo("cmd.exe")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            psi.ArgumentList.Add("/c");
            psi.ArgumentList.Add("mklink");
            psi.ArgumentList.Add("/J");
            psi.ArgumentList.Add(link);
            psi.ArgumentList.Add(target);
            using var proc = Process.Start(psi);
            if (proc == null) return false;
            proc.StandardOutput.ReadToEnd();
            proc.StandardError.ReadToEnd();
            proc.WaitForExit(15000);
            return proc.ExitCode == 0 && Directory.Exists(link);
        }
        catch { return false; }
    }

    private static bool TryCreateDirectorySymlink(string target, string link)
    {
        try
        {
            Directory.CreateSymbolicLink(link, target);
            return Directory.Exists(link);
        }
        catch { return false; }
    }

    /// <summary>Deletes a directory tree without following junctions or symlinks into their targets.</summary>
    public static void DeleteTreeSafe(string root)
    {
        if (string.IsNullOrWhiteSpace(root) || !Directory.Exists(root)) return;
        try
        {
            if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0)
            {
                Directory.Delete(root, false);
                return;
            }
        }
        catch { return; }

        IEnumerable<string> entries;
        try { entries = Directory.EnumerateFileSystemEntries(root).ToList(); }
        catch { return; }

        foreach (var entry in entries)
        {
            FileAttributes attrs;
            try { attrs = File.GetAttributes(entry); } catch { continue; }
            try
            {
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    if ((attrs & FileAttributes.Directory) != 0) Directory.Delete(entry, false);
                    else File.Delete(entry);
                }
                else if ((attrs & FileAttributes.Directory) != 0)
                {
                    DeleteTreeSafe(entry);
                }
                else
                {
                    try { File.SetAttributes(entry, FileAttributes.Normal); } catch { }
                    File.Delete(entry);
                }
            }
            catch { /* best effort; caller verifies */ }
        }
        try { Directory.Delete(root, false); } catch { }
    }

    // ---------- profile (Store Electron user-data copy) ----------

    public static string? ResolvePackageProfileDir(string? packageFamilyName)
    {
        if (string.IsNullOrWhiteSpace(packageFamilyName)) return null;
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string baseDir = Path.Combine(local, "Packages", packageFamilyName, "LocalCache", "Roaming", "Codex");
        if (!Directory.Exists(baseDir)) return null;
        // Store Electron profile lives in Roaming\Codex\web\Codex (the "web" build flavor), not directly in Codex.
        foreach (var candidate in new[] { Path.Combine(baseDir, "web", "Codex"), baseDir })
        {
            try
            {
                if (Directory.Exists(candidate) && File.Exists(Path.Combine(candidate, "Local State")))
                    return candidate;
            }
            catch { }
        }
        return IsNonEmptyDirectory(Path.Combine(baseDir, "web", "Codex")) ? Path.Combine(baseDir, "web", "Codex") : null;
    }

    public static string EnsureProfile(string? packageFamilyName, Action<string> log)
    {
        string dest = ProfileDir;
        try
        {
            if (IsNonEmptyDirectory(dest)) return dest;
            string? source = ResolvePackageProfileDir(packageFamilyName);
            Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
            if (source == null)
            {
                Directory.CreateDirectory(dest);
                log("未找到商店版界面配置目录，独立副本将使用全新界面配置启动。");
                return dest;
            }
            string tmp = dest + ".tmp-" + Environment.ProcessId;
            DeleteTreeSafe(tmp);
            Directory.CreateDirectory(tmp);
            int files = 0;
            CopyProfileTree(source, tmp, ref files);
            if (IsNonEmptyDirectory(dest))
            {
                DeleteTreeSafe(tmp);
                return dest;
            }
            Directory.Move(tmp, dest);
            log($"已复制商店版界面配置（{files} 个文件，保留登录状态与界面设置）");
        }
        catch (Exception ex)
        {
            log("准备界面配置目录失败（将使用默认配置）：" + ex.Message);
            try { if (!Directory.Exists(dest)) Directory.CreateDirectory(dest); } catch { }
        }
        return dest;
    }

    private static bool IsNonEmptyDirectory(string dir)
    {
        try { return Directory.Exists(dir) && Directory.EnumerateFileSystemEntries(dir).Any(); }
        catch { return false; }
    }

    private static void CopyProfileTree(string source, string dest, ref int files)
    {
        Directory.CreateDirectory(dest);
        foreach (var entry in Directory.EnumerateFileSystemEntries(source))
        {
            string name = Path.GetFileName(entry);
            if (ProfileSkipDirs.Contains(name)) continue;
            if (name.StartsWith("Singleton", StringComparison.OrdinalIgnoreCase) ||
                name.Equals("LOCK", StringComparison.OrdinalIgnoreCase) ||
                name.Equals("lockfile", StringComparison.OrdinalIgnoreCase)) continue;
            FileAttributes attrs;
            try { attrs = File.GetAttributes(entry); } catch { continue; }
            if ((attrs & FileAttributes.ReparsePoint) != 0) continue;
            if ((attrs & FileAttributes.Directory) != 0)
            {
                try { CopyProfileTree(entry, Path.Combine(dest, name), ref files); } catch { /* skip unreadable */ }
            }
            else
            {
                try
                {
                    File.Copy(entry, Path.Combine(dest, name), true);
                    files++;
                }
                catch { /* skip locked/unreadable */ }
            }
        }
    }

    // ---------- shortcuts & launch ----------

    public static List<string> CreateShortcuts(string installId, string copyExePath, Action<string> log)
    {
        var created = new List<string>();
        string exe = Environment.ProcessPath ?? "";
        if (exe.Length == 0)
        {
            log("无法确定 CodexPlugIn.exe 路径，跳过快捷方式创建。");
            return created;
        }
        string arguments = $"--launch --id \"{installId}\"";
        if (string.Equals(Path.GetFileName(exe), "dotnet.exe", StringComparison.OrdinalIgnoreCase))
        {
#pragma warning disable IL3000
            string entry = Assembly.GetEntryAssembly()?.Location ?? "";
#pragma warning restore IL3000
            if (entry.Length > 0) arguments = $"\"{entry}\" {arguments}";
        }
        string icon = File.Exists(copyExePath) ? copyExePath + ",0" : "";
        var folders = new List<string>();
        string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
        if (!string.IsNullOrWhiteSpace(desktop)) folders.Add(desktop);
        if (!string.IsNullOrWhiteSpace(programs)) folders.Add(Path.Combine(programs, "CodexPlugIn"));

        foreach (var folder in folders)
        {
            try
            {
                Directory.CreateDirectory(folder);
                string lnk = Path.Combine(folder, ShortcutFileName);
                CreateShortcutFile(lnk, exe, arguments, Path.GetDirectoryName(exe) ?? "", icon);
                if (File.Exists(lnk)) created.Add(lnk);
                log("已创建快捷方式：" + lnk);
            }
            catch (Exception ex)
            {
                log("创建快捷方式失败（" + folder + "）：" + ex.Message);
            }
        }
        return created;
    }

    private static void CreateShortcutFile(string lnkPath, string target, string arguments, string workingDir, string iconLocation)
    {
        var shellType = Type.GetTypeFromProgID("WScript.Shell")
            ?? throw new InvalidOperationException("WScript.Shell COM 组件不可用");
        object shell = Activator.CreateInstance(shellType)
            ?? throw new InvalidOperationException("无法创建 WScript.Shell");
        try
        {
            object shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath })
                ?? throw new InvalidOperationException("无法创建快捷方式对象");
            void Set(string name, string value)
                => shortcut.GetType().InvokeMember(name, BindingFlags.SetProperty, null, shortcut, new object[] { value });
            Set("TargetPath", target);
            Set("Arguments", arguments);
            Set("WorkingDirectory", workingDir);
            if (!string.IsNullOrEmpty(iconLocation)) Set("IconLocation", iconLocation);
            Set("Description", "Codex 桌面端插件版");
            shortcut.GetType().InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
        }
        finally
        {
            try { Marshal.FinalReleaseComObject(shell); } catch { }
        }
    }

    /// <summary>Starts the patched copy directly (call from a non-elevated process, e.g. --launch).</summary>
    public static bool LaunchDirect(InstalledPatchRecord rec, out string message)
    {
        string exe = !string.IsNullOrEmpty(rec.CopyExePath)
            ? rec.CopyExePath
            : Path.Combine(CopyAppDirFor(rec.CopyRoot), "ChatGPT.exe");
        if (!File.Exists(exe))
        {
            message = "独立副本不存在或已被删除：" + exe + "（请重新执行一键注入）";
            return false;
        }
        try
        {
            var psi = new ProcessStartInfo(exe)
            {
                UseShellExecute = false,
                WorkingDirectory = Path.GetDirectoryName(exe) ?? "",
            };
            psi.Environment[LaunchEnv] = "1";
            if (!string.IsNullOrEmpty(rec.ProfileDir) && Directory.Exists(rec.ProfileDir))
            {
                psi.Environment[UserDataEnv] = rec.ProfileDir;
                psi.ArgumentList.Add("--user-data-dir=" + rec.ProfileDir);
            }
            Process.Start(psi);
            message = "已启动 Codex 插件版：" + exe;
            return true;
        }
        catch (Exception ex)
        {
            message = "启动 Codex 插件版失败：" + ex.Message;
            return false;
        }
    }

    /// <summary>
    /// Launches through the created shortcut (via explorer.exe) so the copy runs at medium integrity
    /// even when the caller (elevated GUI/CLI) is running as administrator.
    /// </summary>
    public static bool LaunchViaEntry(InstalledPatchRecord rec, Action<string> log, out string message)
    {
        string? lnk = rec.Shortcuts?.FirstOrDefault(File.Exists);
        if (!string.IsNullOrEmpty(lnk))
        {
            try
            {
                Process.Start(new ProcessStartInfo("explorer.exe", "\"" + lnk + "\"") { UseShellExecute = true });
                message = "已通过快捷方式启动 Codex 插件版：" + lnk;
                return true;
            }
            catch (Exception ex)
            {
                log("通过快捷方式启动失败，改为直接启动：" + ex.Message);
            }
        }
        return LaunchDirect(rec, out message);
    }
}
