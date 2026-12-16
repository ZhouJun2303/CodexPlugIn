using System.IO;
using System.Text.Json;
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

    private static string DataDirectory()
    {
        var home = PackageLocator.NormalizePath(CodexHome()).ToLowerInvariant();
        var primary = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex");
        if (string.Equals(home, primary, StringComparison.OrdinalIgnoreCase)) return ModifierLog.DataDir;
        return Path.Combine(ModifierLog.DataDir, "profiles", AsarUtil.Sha256Hex(Encoding.UTF8.GetBytes(home))[..24]);
    }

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
    public static bool RecoverIfNeeded(Action<string> log) => Recover(ConfigPath, DataDirectory(), log);

    internal static bool Recover(string path, string directory, Action<string> log)
    {
        if (!File.Exists(path)) return false;
        var current = File.ReadAllBytes(path);
        var text = Encoding.UTF8.GetString(current);
        if (!text.Contains(StartMark, StringComparison.Ordinal)) return false;
        if (!text.Contains(EndMark, StringComparison.Ordinal)) throw new InvalidDataException("接管段不完整，已保留配置");
        var snapshot = Path.Combine(directory, "overlay-state.json");
        if (!File.Exists(snapshot)) throw new InvalidDataException("缺少配置恢复记录，已保留配置");
        using var state = JsonDocument.Parse(File.ReadAllBytes(snapshot));
        var root = state.RootElement;
        var existed = root.GetProperty("existed").GetBoolean();
        string hash = AsarUtil.Sha256Hex(current);
        if (root.TryGetProperty("appliedHash", out var applied) && hash != applied.GetString())
            throw new InvalidDataException("配置已被外部编辑，未覆盖");
        byte[] original = existed ? File.ReadAllBytes(Path.Combine(directory, "original-config.toml")) : [];
        if (root.TryGetProperty("originalHash", out var expected) && AsarUtil.Sha256Hex(original) != expected.GetString())
            throw new InvalidDataException("原始配置备份校验失败，已保留现场");
        if (Encoding.UTF8.GetString(original).Contains(StartMark, StringComparison.Ordinal))
            throw new InvalidDataException("备份仍包含接管段");
        if (!root.TryGetProperty("appliedHash", out _))
        {
            // v1 has no hashes. Only undo the exact managed form, never discard unrelated edits.
            string Normalize(string value) => string.Join("\n", value.TrimStart('\uFEFF').ReplaceLineEndings("\n")
                .Split('\n').Where(line => !System.Text.RegularExpressions.Regex.IsMatch(line, @"^\s*model_provider\s*="))).TrimEnd();
            int marker = text.IndexOf(StartMark, StringComparison.Ordinal);
            if (!text.TrimEnd().EndsWith(EndMark, StringComparison.Ordinal) ||
                !text.Contains("model_provider = \"codex_plugin\"", StringComparison.Ordinal) ||
                Normalize(text[..marker]) != Normalize(Encoding.UTF8.GetString(original)))
                throw new InvalidDataException("旧版配置包含额外修改，无法安全恢复");
        }
        if (AsarUtil.Sha256File(path) != hash) throw new IOException("恢复时配置已变化");
        if (!existed)
        {
            File.Delete(path);
            log("已移除运行期间生成的配置");
            return true;
        }
        var temp = path + ".restore-" + Guid.NewGuid().ToString("N");
        try
        {
            File.WriteAllBytes(temp, original);
            File.Move(temp, path, true);
            if (AsarUtil.Sha256File(path) != AsarUtil.Sha256Hex(original)) throw new IOException("恢复后配置校验失败");
        }
        finally { if (File.Exists(temp)) File.Delete(temp); }
        log("已还原并校验原始配置");
        return true;
    }
}
