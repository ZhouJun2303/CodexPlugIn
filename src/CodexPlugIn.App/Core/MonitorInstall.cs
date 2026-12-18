using System.IO;

namespace CodexPlugIn.Core;

internal static class MonitorInstall
{
    public static bool TryCopy(out string message)
    {
        try
        {
            string? source = FindSource();
            if (source == null)
            {
                message = "未找到 CodexMonitor.exe，监控程序发布后请重新注入一次。";
                return false;
            }

            string destDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodexPlugIn");
            Directory.CreateDirectory(destDir);
            string dest = Path.Combine(destDir, "CodexMonitor.exe");
            if (SamePath(source, dest))
            {
                message = "CodexMonitor.exe 已在数据目录中。";
                return true;
            }

            string temp = dest + ".tmp-" + Environment.ProcessId + "-" + Guid.NewGuid().ToString("N");
            try
            {
                File.Copy(source, temp, overwrite: true);
                File.Move(temp, dest, overwrite: true);
            }
            finally
            {
                try { if (File.Exists(temp)) File.Delete(temp); } catch { /* best effort */ }
            }
            message = "已安装桌面监控程序 CodexMonitor.exe。";
            return true;
        }
        catch (Exception ex)
        {
            message = "安装 CodexMonitor.exe 失败：" + ex.Message;
            return false;
        }
    }

    private static string? FindSource()
    {
        string? processDir = null;
        string? processPath = Environment.ProcessPath;
        if (!string.IsNullOrEmpty(processPath))
            processDir = Path.GetDirectoryName(processPath);

        foreach (string? dir in new[] { processDir, AppContext.BaseDirectory })
        {
            if (string.IsNullOrEmpty(dir)) continue;
            string candidate = Path.Combine(dir, "CodexMonitor.exe");
            if (File.Exists(candidate)) return candidate;
        }
        return ExtractEmbedded();
    }

    private static string? ExtractEmbedded()
    {
        using var stream = typeof(MonitorInstall).Assembly.GetManifestResourceStream("codex-monitor/CodexMonitor.exe");
        if (stream == null || stream.Length == 0) return null;
        string dir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodexPlugIn");
        Directory.CreateDirectory(dir);
        string dest = Path.Combine(dir, "CodexMonitor.exe");
        string temp = dest + ".tmp-" + Environment.ProcessId + "-" + Guid.NewGuid().ToString("N");
        try
        {
            using (var file = File.Create(temp)) stream.CopyTo(file);
            File.Move(temp, dest, true);
        }
        finally
        {
            try { if (File.Exists(temp)) File.Delete(temp); } catch { /* best effort */ }
        }
        return dest;
    }

    private static bool SamePath(string left, string right)
        => string.Equals(Path.GetFullPath(left), Path.GetFullPath(right), StringComparison.OrdinalIgnoreCase);
}
