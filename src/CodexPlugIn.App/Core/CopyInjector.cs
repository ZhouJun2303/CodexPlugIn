using System.IO;
using System.Runtime.InteropServices;

namespace CodexPlugIn.Core;

// Recovery only. V2 never creates or launches an application copy.
internal static class LegacyCopy
{
    internal static bool Same(string a, string b) => Path.IsPathFullyQualified(a) && Path.IsPathFullyQualified(b)
        && string.Equals(PackageLocator.NormalizePath(a), PackageLocator.NormalizePath(b), StringComparison.OrdinalIgnoreCase);

    internal static void Restore(InstalledPatchRecord rec, Action<string> log)
    {
        string parent = Path.Combine(ModifierLog.DataDir, "app");
        string root = Path.Combine(parent, Injector.SafeDirName(rec.Id));
        string exe = Path.Combine(root, "app", "ChatGPT.exe");
        if (!Same(rec.CopyRoot, root) || !Same(rec.CopyExePath, exe) ||
            (Directory.Exists(parent) && File.GetAttributes(parent).HasFlag(FileAttributes.ReparsePoint)))
            throw new InvalidDataException("旧版副本路径异常，已保留现场");
        string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
        string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        var links = new[] {
            Path.Combine(desktop, "Codex 插件版.lnk"),
            Path.Combine(programs, "CodexPlugIn", "Codex 插件版.lnk"),
            Path.Combine(programs, "ChatGPT.lnk"),
            Path.Combine(desktop, "ChatGPT.lnk"),
        };
        foreach (string link in links.Where(File.Exists))
        {
            if (File.GetAttributes(link).HasFlag(FileAttributes.ReparsePoint)) continue;
            var shellType = Type.GetTypeFromProgID("WScript.Shell", true)!;
            dynamic shell = Activator.CreateInstance(shellType)!;
            try
            {
                dynamic shortcut = shell.CreateShortcut(link);
                try
                {
                    string target = shortcut.TargetPath;
                    string args = shortcut.Arguments;
                    bool oldLauncher = rec.Shortcuts?.Any(l => Same(l, link)) == true &&
                        Path.GetFileName(target).Equals("CodexPlugIn.exe", StringComparison.OrdinalIgnoreCase) &&
                        args == $"--launch --id \"{rec.Id}\"";
                    if (!oldLauncher && !Same(target, exe)) continue;
                }
                finally { Marshal.FinalReleaseComObject(shortcut); }
            }
            finally { Marshal.FinalReleaseComObject(shell); }
            File.Delete(link);
            log("已清理旧副本入口 " + link);
        }
        if (Directory.Exists(root))
        {
            DeleteTreeSafe(root);
            if (Directory.Exists(root)) throw new IOException("旧副本目录仍被占用");
        }
        log("已清理旧副本，保留供应商及用户数据");
    }

    /// <summary>Deletes a directory tree without following junctions or symlinks into their targets.</summary>
    public static void DeleteTreeSafe(string root)
    {
        if (string.IsNullOrWhiteSpace(root)) return;
        string extended = WritablePackage.ExtendedPath(root);
        if (!Directory.Exists(extended) && !File.Exists(extended)) return;
        try
        {
            if ((File.GetAttributes(extended) & FileAttributes.ReparsePoint) != 0)
            {
                Directory.Delete(extended, false);
                return;
            }
        }
        catch { return; }

        IEnumerable<string> entries;
        try { entries = Directory.EnumerateFileSystemEntries(extended).ToList(); }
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
        try { Directory.Delete(extended, false); } catch { }
    }
}
