using System.Diagnostics;
using System.IO;

namespace CodexPlugIn.Core;

internal static class MonitorInstall
{
    public static bool TryCopy(out string message)
    {
        try
        {
            // The panel keeps the old binary in memory until that process exits,
            // and a sibling CodexMonitor.exe next to the modifier can be older
            // than the copy embedded in this build.
            bool restarted = StopRunning();
            string? source = FindSource();
            if (source == null)
            {
                message = "未找到 CodexMonitor.exe，监控程序发布后请重新注入一次。";
                return false;
            }

            string destDir = DataDirectory();
            Directory.CreateDirectory(destDir);
            string dest = Path.Combine(destDir, "CodexMonitor.exe");
            if (!SamePath(source, dest))
            {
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
            }
            if (restarted)
                Relaunch(dest, destDir);
            long size = new FileInfo(dest).Length;
            message = "已更新桌面悬浮面板 CodexMonitor.exe（" + size + " 字节）并重新打开。";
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
        string? embedded = ExtractEmbedded();
        if (embedded != null) return embedded;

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
        return null;
    }

    private static bool StopRunning()
    {
        bool stopped = false;
        foreach (var process in Process.GetProcessesByName("CodexMonitor"))
        {
            try
            {
                if (process.Id == Environment.ProcessId) continue;
                process.Kill(entireProcessTree: true);
                process.WaitForExit(3000);
                stopped = true;
            }
            catch (Exception)
            {
                // A process that already exited still leaves the file replaceable.
            }
            finally
            {
                process.Dispose();
            }
        }
        return stopped;
    }

    private static void Relaunch(string exe, string dataDir)
    {
        int parent = CodexProcessId();
        if (parent <= 0) return;
        try
        {
            var start = new ProcessStartInfo
            {
                FileName = exe,
                UseShellExecute = false,
            };
            start.ArgumentList.Add("--parent");
            start.ArgumentList.Add(parent.ToString());
            start.ArgumentList.Add("--data");
            start.ArgumentList.Add(dataDir);
            Process.Start(start);
        }
        catch (Exception)
        {
            // Codex will start the panel again from its own switch.
        }
    }

    private static int CodexProcessId()
    {
        Process[] apps;
        try { apps = Process.GetProcessesByName("ChatGPT"); }
        catch (Exception) { return 0; }
        try
        {
            int chosen = 0;
            DateTime chosenStart = DateTime.MaxValue;
            bool chosenWindow = false;
            foreach (var app in apps)
            {
                bool window = false;
                bool hasStart = false;
                DateTime start = DateTime.MaxValue;
                try { window = app.MainWindowHandle != IntPtr.Zero; }
                catch (Exception) { continue; }
                try
                {
                    start = app.StartTime;
                    hasStart = true;
                }
                catch (Exception) { /* a windowed process can still be the UI host */ }
                bool better = chosen == 0
                    || (window && !chosenWindow)
                    || (window == chosenWindow && hasStart && start < chosenStart);
                if (!better) continue;
                chosen = app.Id;
                chosenWindow = window;
                if (hasStart) chosenStart = start;
            }
            return chosen;
        }
        finally
        {
            foreach (var app in apps) app.Dispose();
        }
    }

    private static string DataDirectory()
        => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodexPlugIn");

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
