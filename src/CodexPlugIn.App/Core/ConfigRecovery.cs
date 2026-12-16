using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace CodexPlugIn.Core;

public static class ConfigRecovery
{
    public const string StartMark = "# >>> codex-plugin managed section >>>";
    public const string EndMark = "# <<< codex-plugin managed section <<<";

    public static string CodexHome()
    {
        string? env = Environment.GetEnvironmentVariable("CODEX_HOME");
        if (!string.IsNullOrWhiteSpace(env)) return Path.GetFullPath(env.Trim());
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex");
    }

    public static string ConfigPath => Path.Combine(CodexHome(), "config.toml");

    public static bool HasOverlayMarker()
    {
        try
        {
            string path = ConfigPath;
            if (!File.Exists(path)) return false;
            string text = File.ReadAllText(path, Encoding.UTF8);
            return text.Contains(StartMark, StringComparison.Ordinal);
        }
        catch
        {
            return false;
        }
    }

    /// <summary>Removes a leftover runtime config.toml overlay (e.g. after an unclean exit or a Store update).</summary>
    public static bool RecoverIfNeeded(Action<string> log)
    {
        string path = ConfigPath;
        if (!File.Exists(path)) return false;
        string text;
        try { text = File.ReadAllText(path, Encoding.UTF8); }
        catch (Exception ex) { throw new InvalidOperationException("读取 config.toml 失败：" + ex.Message, ex); }
        if (!text.Contains(StartMark, StringComparison.Ordinal)) return false;

        string backupFile = Path.Combine(ModifierLog.DataDir, "original-config.toml");
        string overlayStateFile = Path.Combine(ModifierLog.DataDir, "overlay-state.json");
        bool existedBefore = true;
        try
        {
            if (File.Exists(overlayStateFile))
            {
                using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(overlayStateFile));
                if (doc.RootElement.TryGetProperty("existed", out var pe) && (pe.ValueKind == System.Text.Json.JsonValueKind.True || pe.ValueKind == System.Text.Json.JsonValueKind.False))
                    existedBefore = pe.GetBoolean();
            }
        }
        catch { /* default to backup-based restore */ }

        if (!existedBefore)
        {
            try
            {
                File.Delete(path);
                log("已删除被接管期间生成的 config.toml（注入前不存在）");
                return true;
            }
            catch (Exception ex) { throw new InvalidOperationException("删除 config.toml 失败：" + ex.Message, ex); }
        }

        string restoredText;
        if (File.Exists(backupFile))
        {
            restoredText = File.ReadAllText(backupFile, Encoding.UTF8);
        }
        else
        {
            restoredText = StripOverlay(text);
            log("未找到 original-config.toml，已从 config.toml 中移除接管段");
        }
        WriteAtomic(path, restoredText);
        log("已还原 ~/.codex/config.toml 中被接管的内容");
        return true;
    }

    private static string StripOverlay(string text)
    {
        var lines = text.Replace("\r\n", "\n").Split('\n').ToList();
        int start = lines.FindIndex(l => l.Trim() == StartMark);
        if (start >= 0)
        {
            int end = lines.FindIndex(start, l => l.Trim() == EndMark);
            if (end < 0) end = lines.Count - 1;
            lines.RemoveRange(start, end - start + 1);
        }
        lines.RemoveAll(l =>
        {
            string t = l.Trim();
            return t == "model_provider = \"codex_plugin\"" || t == "model_provider = 'codex_plugin'";
        });
        while (lines.Count > 0 && lines[^1].Trim().Length == 0) lines.RemoveAt(lines.Count - 1);
        string result = string.Join("\n", lines);
        if (text.EndsWith("\n", StringComparison.Ordinal) && result.Length > 0) result += "\n";
        return result;
    }

    private static void WriteAtomic(string path, string text)
    {
        string tmp = path + ".tmp-" + Environment.ProcessId;
        File.WriteAllText(tmp, text, new UTF8Encoding(false));
        File.Move(tmp, path, true);
    }
}
