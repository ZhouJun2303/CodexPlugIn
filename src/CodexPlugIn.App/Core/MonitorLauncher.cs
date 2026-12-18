using System.Diagnostics;
using System.IO;
using System.Reflection;

namespace CodexPlugIn.Core;

internal static class MonitorLauncher
{
    public static bool Launch(out string error)
    {
        error = "";
        try
        {
            string exe = Environment.ProcessPath ?? "";
            if (exe.Length == 0)
            {
                error = "无法定位程序路径";
                return false;
            }
            string args = "--monitor";
#pragma warning disable IL3000
            string entry = Assembly.GetEntryAssembly()?.Location ?? "";
#pragma warning restore IL3000
            if (string.Equals(Path.GetFileNameWithoutExtension(exe), "dotnet", StringComparison.OrdinalIgnoreCase))
            {
                if (entry.Length == 0) { error = "无法定位程序入口"; return false; }
                args = "\"" + entry.Replace("\"", "\\\"") + "\" --monitor";
            }
            var process = Process.Start(new ProcessStartInfo
            {
                FileName = exe,
                Arguments = args,
                UseShellExecute = true,
            });
            if (process == null) { error = "无法启动独立监控窗口"; return false; }
            return true;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return false;
        }
    }
}
