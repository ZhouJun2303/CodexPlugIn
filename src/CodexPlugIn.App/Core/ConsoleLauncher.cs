using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;

namespace CodexPlugIn.Core;

/// <summary>
/// Runs the tool's own CLI in a visible cmd window so users can see progress and
/// elevation/injection output on a fresh distribution machine.
/// </summary>
public static class ConsoleLauncher
{
    public static async Task<int> RunVisibleAsync(IReadOnlyList<string> args, string title,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        string exe = Environment.ProcessPath ?? "";
        if (string.IsNullOrWhiteSpace(exe))
            throw new InvalidOperationException("无法确定当前可执行文件路径");
        string entry = "";
        if (string.Equals(Path.GetFileNameWithoutExtension(exe), "dotnet", StringComparison.OrdinalIgnoreCase))
        {
#pragma warning disable IL3000
            entry = Assembly.GetEntryAssembly()?.Location ?? "";
#pragma warning restore IL3000
            if (string.IsNullOrWhiteSpace(entry))
                throw new InvalidOperationException("无法确定当前程序入口");
        }

        var parts = new List<string>();
        if (!string.IsNullOrEmpty(entry)) parts.Add(entry);
        parts.AddRange(args);
        string argLine = BuildArgLine(parts);
        string safeTitle = SanitizeTitle(title);

        Directory.CreateDirectory(ModifierLog.LogDir);
        string batchPath = Path.Combine(ModifierLog.LogDir,
            $"console-{Environment.ProcessId}-{Guid.NewGuid():N}.cmd");
        string resultPath = Path.Combine(ModifierLog.LogDir,
            $"console-result-{Environment.ProcessId}-{Guid.NewGuid():N}.txt");
        cancellationToken.ThrowIfCancellationRequested();
        File.WriteAllText(batchPath, BuildBatchScript(safeTitle), Encoding.ASCII);
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = Path.Combine(Environment.SystemDirectory, "cmd.exe"),
                Arguments = $"/d /s /c \"\"{batchPath}\"\"",
                UseShellExecute = false,
                CreateNoWindow = false,
                WindowStyle = ProcessWindowStyle.Normal,
                WorkingDirectory = Path.GetDirectoryName(exe) ?? Environment.CurrentDirectory,
            };
            psi.Environment["CODEXPLUGIN_EXE"] = exe;
            psi.Environment["CODEXPLUGIN_ARGS"] = argLine;
            psi.Environment["CODEXPLUGIN_RESULT_FILE"] = resultPath;

            using var proc = new Process { StartInfo = psi };
            if (!proc.Start())
                throw new InvalidOperationException("无法启动 cmd 窗口");
            try
            {
                await proc.WaitForExitAsync(cancellationToken).ConfigureAwait(false);
                return ReadResultFile(resultPath) ?? proc.ExitCode;
            }
            catch (OperationCanceledException)
            {
                try { if (!proc.HasExited) proc.Kill(true); } catch { /* best effort */ }
                throw;
            }
        }
        finally
        {
            try { File.Delete(batchPath); } catch { /* best effort */ }
            try { File.Delete(resultPath); } catch { /* best effort */ }
        }
    }

    private static int? ReadResultFile(string path)
    {
        try
        {
            if (!File.Exists(path)) return null;
            return int.TryParse(File.ReadAllText(path).Trim(), out int code) ? code : null;
        }
        catch
        {
            return null;
        }
    }

    internal static string BuildArgLine(IEnumerable<string> args)
        => string.Join(" ", args.Select(QuoteArg));

    internal static string QuoteArg(string arg)
    {
        if (arg.Length == 0) return "\"\"";
        bool needsQuote = arg.Any(c => char.IsWhiteSpace(c) || c is '"' or '&' or '|' or '<' or '>' or '^' or '(' or ')' or '%' or '!' or ';' or ',');
        if (!needsQuote) return arg;
        var sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\') { backslashes++; continue; }
            if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
                continue;
            }
            if (backslashes > 0) { sb.Append('\\', backslashes); backslashes = 0; }
            sb.Append(c);
        }
        if (backslashes > 0) sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    internal static string BuildBatchScript(string title)
    {
        string safeTitle = SanitizeTitle(title);
        return string.Join("\r\n", new[]
        {
            "@echo off",
            "chcp 65001 >nul",
            "title " + safeTitle,
            "echo [CodexPlugIn] Starting, please keep this window open...",
            "echo.",
            "\"%CODEXPLUGIN_EXE%\" %CODEXPLUGIN_ARGS%",
            "set \"RC=%ERRORLEVEL%\"",
            "if defined CODEXPLUGIN_RESULT_FILE >\"%CODEXPLUGIN_RESULT_FILE%\" echo %RC%",
            "echo.",
            "if \"%RC%\"==\"0\" echo [CodexPlugIn] Operation completed (exit code 0).",
            "if not \"%RC%\"==\"0\" echo [CodexPlugIn] Operation failed (exit code %RC%). See the messages above.",
            "echo.",
            "pause",
            "exit /b %RC%",
            "",
        });
    }

    private static string SanitizeTitle(string title)
    {
        var chars = (title ?? "").Where(c => c < 128 && (char.IsLetterOrDigit(c) || c is ' ' or '-' or '_' or '.')).ToArray();
        string safe = new string(chars).Trim();
        return safe.Length == 0 ? "CodexPlugIn" : safe;
    }
}
