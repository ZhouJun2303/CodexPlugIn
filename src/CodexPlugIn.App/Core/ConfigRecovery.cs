using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace CodexPlugIn.Core;

public static class ConfigRecovery
{
    public const string StartMark = "# >>> codex-plugin managed section >>>";
    public const string EndMark = "# <<< codex-plugin managed section <<<";
    private const string ProviderId = "codex_plugin";
    private const string SectionHeader = "[model_providers." + ProviderId + "]";

    private static readonly Regex TableRe = new(@"^[\s\uFEFF]*\[([^\[\]]+)\][\s\uFEFF]*(?:#.*)?$", RegexOptions.Compiled);
    private static readonly Regex AnyTableHeaderRe = new(@"^[\s\uFEFF]*(?:\[[^\[\]]+\]|\[\[[^\[\]]+\]\])\s*(?:#.*)?$", RegexOptions.Compiled);
    private static readonly Regex ProviderLineRe = new(@"^[\s\uFEFF]*(?:model_provider|""model_provider""|'model_provider')\s*=", RegexOptions.Compiled);
    private static readonly Regex TopLevelProviderRe = new(@"^[\s\uFEFF]*model_provider\s*=\s*[""']" + ProviderId + @"[""']", RegexOptions.Multiline | RegexOptions.Compiled);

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
        string? appliedHash = root.TryGetProperty("appliedHash", out var applied) && applied.ValueKind == JsonValueKind.String
            ? applied.GetString() : null;
        byte[] original = existed ? File.ReadAllBytes(Path.Combine(directory, "original-config.toml")) : [];
        if (root.TryGetProperty("originalHash", out var expected) && AsarUtil.Sha256Hex(original) != expected.GetString())
            throw new InvalidDataException("原始配置备份校验失败，已保留现场");
        string originalText = Encoding.UTF8.GetString(original);
        if (originalText.Contains(StartMark, StringComparison.Ordinal))
            throw new InvalidDataException("备份仍包含接管段");

        byte[] output;
        bool merged = false;
        if (appliedHash == null)
        {
            // v1 has no hashes. Only undo the exact managed form, never discard unrelated edits.
            string Normalize(string value) => string.Join("\n", value.TrimStart('\uFEFF').ReplaceLineEndings("\n")
                .Split('\n').Where(line => !Regex.IsMatch(line, @"^\s*model_provider\s*="))).TrimEnd();
            int marker = text.IndexOf(StartMark, StringComparison.Ordinal);
            if (!text.TrimEnd().EndsWith(EndMark, StringComparison.Ordinal) ||
                !text.Contains("model_provider = \"codex_plugin\"", StringComparison.Ordinal) ||
                Normalize(text[..marker]) != Normalize(originalText))
                throw new InvalidDataException("旧版配置包含额外修改，无法安全恢复");
            output = original;
        }
        else if (string.Equals(hash, appliedHash, StringComparison.OrdinalIgnoreCase))
        {
            output = original;
        }
        else
        {
            // Codex rewrites unrelated settings (e.g. computer-use pipe env) while running.
            // Rebuild the exact applied form from the intact managed block, then merge edits.
            string baseText = RecoverOverlay(text, originalText, appliedHash);
            output = AsarUtil.Utf8(baseText);
            merged = true;
        }

        if (AsarUtil.Sha256File(path) != hash) throw new IOException("恢复时配置已变化");
        if (!existed && output.Length == 0)
        {
            File.Delete(path);
            log("已移除运行期间生成的配置");
            return true;
        }
        var temp = path + ".restore-" + Guid.NewGuid().ToString("N");
        try
        {
            File.WriteAllBytes(temp, output);
            File.Move(temp, path, true);
            if (AsarUtil.Sha256File(path) != AsarUtil.Sha256Hex(output)) throw new IOException("恢复后配置校验失败");
        }
        finally { if (File.Exists(temp)) File.Delete(temp); }
        log(merged && !output.AsSpan().SequenceEqual(original) ? "已还原配置并保留外部修改，已校验" : "已还原并校验原始配置");
        return true;
    }

    private static string RecoverOverlay(string text, string original, string appliedHash)
    {
        InvalidDataException Conflict() => new("配置接管段或供应商已被外部修改，已保留配置");
        if (HasManagedSection(original)) throw new InvalidDataException("原始配置备份仍含接管内容");
        if (string.Equals(HashText(text), appliedHash, StringComparison.OrdinalIgnoreCase)) return original;

        var lines = SplitLines(text);
        int start = lines.IndexOf(StartMark);
        int lastStart = lines.LastIndexOf(StartMark);
        int end = lines.IndexOf(EndMark);
        int lastEnd = lines.LastIndexOf(EndMark);
        if (start < 0 || end <= start || start != lastStart || end != lastEnd ||
            start + 1 >= lines.Count || lines[start + 1] != SectionHeader) throw Conflict();
        string block = string.Join("\n", lines.GetRange(start, end - start + 1));
        if (!string.Equals(HashText(ComposeOverlay(original, block)), appliedHash, StringComparison.OrdinalIgnoreCase))
            throw Conflict();

        // After the end comment a bare key would still belong to our TOML table.
        var tail = lines.GetRange(end + 1, lines.Count - end - 1);
        string? first = tail.FirstOrDefault(line => TrimJs(line).Length > 0 && !TrimStartJs(line).StartsWith("#", StringComparison.Ordinal));
        if (first != null && !TrimStartJs(first).StartsWith("[", StringComparison.Ordinal)) throw Conflict();

        var before = SplitLines(original);
        int oldKey = FindProviderLine(before, Conflict);
        var prefix = lines.GetRange(0, start);
        if (prefix.Count > 0 && prefix[^1] == "") prefix.RemoveAt(prefix.Count - 1); // separator added by composeOverlay
        string currentProvider = TopLevelProviderToken(lines);
        bool ours = currentProvider.Trim('"', '\'').Equals(ProviderId, StringComparison.Ordinal);
        if (ours)
        {
            int key = FindProviderLine(prefix, Conflict);
            if (key < 0 || prefix[key] != "model_provider = \"" + ProviderId + "\"") throw Conflict();
            if (oldKey < 0) prefix.RemoveAt(key);
            else prefix[key] = before[oldKey];
        }
        // CC Switch can change the active provider while our managed block is
        // still present. Keep that external choice; only undo our own selector.
        if (original.Length == 0 && prefix.Count > 0 && prefix[0] == "") prefix.RemoveAt(0); // empty preamble before the inserted key
        string eol = text.Contains("\r\n", StringComparison.Ordinal) || original.Contains("\r\n", StringComparison.Ordinal) ? "\r\n" : "\n";
        var combined = new List<string>(prefix.Count + tail.Count);
        combined.AddRange(prefix);
        combined.AddRange(tail);
        string baseText = string.Join(eol, combined);
        if (tail.All(line => line.Length == 0) && prefix.Count > 0)
        {
            var trailing = Regex.Match(original, @"(?:\r?\n)+$");
            string suffix = trailing.Success ? trailing.Value : original.Length == 0 ? eol : "";
            baseText = string.Join(eol, prefix) + suffix;
        }

        var clean = SplitLines(baseText);
        if (clean.Any(line => TrimStartJs(line).StartsWith("[", StringComparison.Ordinal) && !AnyTableHeaderRe.IsMatch(line)))
            throw Conflict();
        if (HasManagedSection(baseText) || ContainsManagedTable(baseText)) throw Conflict();
        string expectedProvider = ours ? TopLevelProviderToken(before) : currentProvider;
        if (TopLevelProviderToken(clean) != expectedProvider) throw Conflict();
        return baseText;
    }

    private static bool ContainsManagedTable(string text)
    {
        foreach (var line in SplitLines(text))
        {
            var m = TableRe.Match(line);
            if (m.Success && IsManagedSection(m.Groups[1].Value)) return true;
        }
        return false;
    }

    private static string TopLevelProviderToken(List<string> lines)
    {
        int found = -1;
        for (int i = 0; i < lines.Count && !TrimStartJs(lines[i]).StartsWith("[", StringComparison.Ordinal); i++)
        {
            if (ProviderLineRe.IsMatch(lines[i]))
            {
                if (found >= 0) return "<duplicate>";
                found = i;
            }
        }
        if (found < 0) return "";
        string line = lines[found];
        int eq = line.IndexOf('=');
        return TrimJs(line[(eq + 1)..]);
    }

    private static int FindProviderLine(List<string> source, Func<InvalidDataException> conflict)
    {
        int found = -1;
        for (int i = 0; i < source.Count && !TrimStartJs(source[i]).StartsWith("[", StringComparison.Ordinal); i++)
        {
            if (ProviderLineRe.IsMatch(source[i]))
            {
                if (found >= 0) throw conflict();
                found = i;
            }
        }
        return found;
    }

    private static bool HasManagedSection(string text)
        => text.Contains(SectionHeader, StringComparison.Ordinal) ||
           text.Contains(StartMark, StringComparison.Ordinal) ||
           text.Contains(EndMark, StringComparison.Ordinal) ||
           TopLevelProviderRe.IsMatch(text);

    private static bool IsManagedSection(string name)
    {
        string n = TrimJs(name);
        return n == "model_providers." + ProviderId ||
               n.StartsWith("model_providers." + ProviderId + ".", StringComparison.Ordinal);
    }

    private static string RemoveManagedSectionRaw(string text)
    {
        var output = new List<string>();
        bool removing = false;
        foreach (var line in SplitLines(text))
        {
            string trimmed = TrimJs(line);
            if (trimmed == StartMark || trimmed == EndMark) continue;
            var m = TableRe.Match(line);
            if (m.Success) removing = IsManagedSection(m.Groups[1].Value);
            if (!removing) output.Add(line);
        }
        return string.Join("\n", output);
    }

    private static string SetTopLevelKey(string text, string key, string valueLiteral)
    {
        var lines = SplitLines(text);
        int firstHeader = lines.FindIndex(TableRe.IsMatch);
        if (firstHeader < 0) firstHeader = lines.Count;
        var keyRe = new Regex(@"^[\s\uFEFF]*" + Regex.Escape(key) + @"\s*=");
        for (int idx = 0; idx < firstHeader; idx++)
        {
            if (keyRe.IsMatch(lines[idx]))
            {
                lines[idx] = $"{key} = {valueLiteral}";
                return string.Join("\n", lines);
            }
        }
        int insertAt = 0;
        while (insertAt < firstHeader && (TrimJs(lines[insertAt]).Length == 0 || TrimStartJs(lines[insertAt]).StartsWith("#", StringComparison.Ordinal)))
            insertAt++;
        lines.Insert(insertAt, $"{key} = {valueLiteral}");
        return string.Join("\n", lines);
    }

    private static string ComposeOverlay(string text, string block)
    {
        string next = SetTopLevelKey(RemoveManagedSectionRaw(text), "model_provider", "\"" + ProviderId + "\"");
        int end = next.Length;
        while (end > 0 && next[end - 1] == '\n') end--;
        return next[..end] + "\n\n" + block + "\n";
    }

    private static List<string> SplitLines(string text)
        => text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n').ToList();

    private static bool IsJsSpace(char c) => char.IsWhiteSpace(c) || c == '\uFEFF';

    private static string TrimJs(string value)
    {
        int a = 0, b = value.Length;
        while (a < b && IsJsSpace(value[a])) a++;
        while (b > a && IsJsSpace(value[b - 1])) b--;
        return value[a..b];
    }

    private static string TrimStartJs(string value)
    {
        int a = 0;
        while (a < value.Length && IsJsSpace(value[a])) a++;
        return value[a..];
    }

    private static string HashText(string text) => AsarUtil.Sha256Hex(AsarUtil.Utf8(text));
}
