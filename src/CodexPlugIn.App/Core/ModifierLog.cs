using System.IO;
using System.Text;

namespace CodexPlugIn.Core;

public static class ModifierLog
{
    public static readonly string DataDir = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodexPlugIn");

    public static readonly string LogDir = Path.Combine(DataDir, "logs");
    public static readonly string LogFile = Path.Combine(LogDir, "modifier.log");
    private const long MaxLogBytes = 2 * 1024 * 1024;

    public static event Action<string>? Message;

    public static void Info(string message) => Write("INFO", message);
    public static void Warn(string message) => Write("WARN", message);
    public static void Error(string message) => Write("ERROR", message);

    private static void Write(string level, string message)
    {
        string line = $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} [{level}] {message}";
        try
        {
            Directory.CreateDirectory(LogDir);
            try
            {
                var info = new FileInfo(LogFile);
                if (info.Exists && info.Length > MaxLogBytes)
                {
                    string old = LogFile + ".1";
                    if (File.Exists(old)) File.Delete(old);
                    File.Move(LogFile, old);
                }
            }
            catch { /* rotation is best effort */ }
            File.AppendAllText(LogFile, line + Environment.NewLine, Encoding.UTF8);
        }
        catch { /* logging must never break the tool */ }

        try { Message?.Invoke(line); } catch { /* ignore listeners */ }
    }
}
