using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Security.Principal;

namespace CodexPlugIn.Core;

public static class Elevation
{
    public static bool IsElevated()
    {
        try
        {
            using var identity = WindowsIdentity.GetCurrent();
            return new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
        }
        catch { return false; }
    }

    public static bool NeedsAdmin(string[] args)
    {
        if (Environment.GetEnvironmentVariable("CODEXPLUGIN_NO_ELEVATE") == "1") return false;
        if (args.Length == 0) return true;
        foreach (var a in args)
        {
            if (a.Equals("--inject", StringComparison.OrdinalIgnoreCase) ||
                a.Equals("--restore", StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    public static bool TryRelaunchElevated(string[] args, bool wait, out int exitCode)
    {
        exitCode = 0;
        try
        {
            string exe = Environment.ProcessPath ?? "";
            if (exe.Length == 0) return false;
            bool viaHost = string.Equals(Path.GetFileNameWithoutExtension(exe), "dotnet", StringComparison.OrdinalIgnoreCase);
#pragma warning disable IL3000
            string entry = viaHost ? (Assembly.GetEntryAssembly()?.Location ?? "") : "";
#pragma warning restore IL3000
            if (viaHost && entry.Length == 0) return false;

            var parts = new List<string>();
            if (viaHost) parts.Add(QuoteArg(entry));
            foreach (var a in args) parts.Add(QuoteArg(a));

            var psi = new ProcessStartInfo
            {
                FileName = exe,
                Arguments = string.Join(" ", parts),
                UseShellExecute = true,
                Verb = "runas",
            };
            var proc = Process.Start(psi);
            if (proc == null) return false;
            if (wait)
            {
                proc.WaitForExit();
                exitCode = proc.ExitCode;
            }
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static string QuoteArg(string arg)
    {
        if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '"', '\n', '\v' }) < 0) return arg;
        var sb = new System.Text.StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\') { backslashes++; continue; }
            if (c == '"') { sb.Append('\\', backslashes * 2 + 1); sb.Append('"'); backslashes = 0; continue; }
            if (backslashes > 0) { sb.Append('\\', backslashes); backslashes = 0; }
            sb.Append(c);
        }
        if (backslashes > 0) sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
    }
}
