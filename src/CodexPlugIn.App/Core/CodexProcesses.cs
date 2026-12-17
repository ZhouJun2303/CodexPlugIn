using System.Diagnostics;
using System.IO;

namespace CodexPlugIn.Core;

public static class CodexProcesses
{
    public static List<Process> FindAppProcesses(IEnumerable<string>? knownExePaths = null)
    {
        var result = new List<Process>();
        var known = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (knownExePaths != null)
        {
            foreach (var p in knownExePaths)
                if (!string.IsNullOrWhiteSpace(p)) known.Add(PackageLocator.NormalizePath(p));
        }
        Process[] all;
        try { all = Process.GetProcessesByName("ChatGPT"); }
        catch { return result; }
        foreach (var proc in all)
        {
            bool include = true;
            try
            {
                string? path = proc.MainModule?.FileName;
                if (!string.IsNullOrEmpty(path))
                {
                    string norm = PackageLocator.NormalizePath(path);
                    bool knownPath = known.Contains(norm);
                    bool underWindowsApps = norm.IndexOf(@"\WindowsApps\OpenAI.Codex", StringComparison.OrdinalIgnoreCase) >= 0;
                    include = known.Count > 0 ? knownPath : underWindowsApps;
                    if (!include) { proc.Dispose(); continue; }
                }
            }
            catch
            {
                // Cannot inspect module (permissions); assume it is the Codex app since the name matches.
            }
            result.Add(proc);
        }
        return result;
    }

    public static bool IsAppRunning(IEnumerable<string>? knownExePaths = null)
    {
        var procs = FindAppProcesses(knownExePaths);
        try
        {
            bool any = procs.Any(p => { try { return !p.HasExited; } catch { return false; } });
            return any;
        }
        finally
        {
            foreach (var p in procs) p.Dispose();
        }
    }

    public static string? RunningMainExePath(IEnumerable<string>? knownExePaths = null)
    {
        var procs = FindAppProcesses(knownExePaths);
        try
        {
            foreach (var p in procs)
            {
                try
                {
                    if (p.MainWindowHandle != IntPtr.Zero)
                        return p.MainModule?.FileName;
                }
                catch { /* ignore */ }
            }
            foreach (var p in procs)
            {
                try { return p.MainModule?.FileName; } catch { /* ignore */ }
            }
            return null;
        }
        finally
        {
            foreach (var p in procs) p.Dispose();
        }
    }

    /// <summary>Asks every visible Codex window to close and waits up to timeoutMs. Returns remaining process count.</summary>
    public static int CloseAllGracefully(int timeoutMs = 10000, IEnumerable<string>? knownExePaths = null)
    {
        var procs = FindAppProcesses(knownExePaths);
        foreach (var p in procs)
        {
            try
            {
                if (p.MainWindowHandle != IntPtr.Zero) p.CloseMainWindow();
            }
            catch { /* ignore */ }
            finally { p.Dispose(); }
        }

        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            int alive = CountAlive(knownExePaths);
            if (alive == 0) return 0;
            Thread.Sleep(250);
        }
        return CountAlive(knownExePaths);
    }

    public static void KillAll(IEnumerable<string>? knownExePaths = null)
    {
        var procs = FindAppProcesses(knownExePaths);
        foreach (var p in procs)
        {
            try { p.Kill(true); } catch { /* ignore */ }
            finally { p.Dispose(); }
        }
    }

    /// <summary>Force-kills every Codex process and waits up to timeoutMs for them to exit. Returns remaining process count.</summary>
    public static int KillAllAndWait(int timeoutMs = 3000, IEnumerable<string>? knownExePaths = null)
    {
        KillAll(knownExePaths);
        var sw = Stopwatch.StartNew();
        while (true)
        {
            int alive = CountAlive(knownExePaths);
            if (alive == 0 || sw.ElapsedMilliseconds >= timeoutMs) return alive;
            Thread.Sleep(200);
        }
    }

    private static int CountAlive(IEnumerable<string>? knownExePaths = null)
    {
        var procs = FindAppProcesses(knownExePaths);
        int alive = 0;
        foreach (var p in procs)
        {
            try { if (!p.HasExited) alive++; }
            catch { /* ignore */ }
            finally { p.Dispose(); }
        }
        return alive;
    }
}
