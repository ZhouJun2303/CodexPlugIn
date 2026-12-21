using System.Text;
using System.Text.Json;

namespace CodexMonitor;

static class DataFiles
{
    public static string DefaultDirectory()
        => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodexPlugIn");

    public static string SnapshotPath(string dir) => Path.Combine(dir, "monitor-snapshot.json");
    public static string ControlPath(string dir) => Path.Combine(dir, "monitor-control.json");
    public static string PreferencesPath(string dir) => Path.Combine(dir, "monitor-ui.json");
    public static string CommandPath(string dir) => Path.Combine(dir, "monitor-command.json");

    public static bool TryReadSnapshot(string path, out SnapshotFile? snapshot)
    {
        snapshot = null;
        try
        {
            if (!File.Exists(path)) return false;
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (stream.Length > 1_048_576) return false;
            using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
            snapshot = Card.Parse(reader.ReadToEnd());
            return snapshot != null;
        }
        catch (IOException) { return false; }
        catch (JsonException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    public static void WriteCommand(string path, string type, string threadId = "", string effort = "")
    {
        if (threadId.Length > 0 && !Guid.TryParseExact(threadId, "D", out _)) return;
        long seq = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() * 10 + (Interlocked.Increment(ref _commandSeq) % 10);
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            writer.WriteStartObject();
            writer.WriteNumber("version", 1);
            writer.WriteString("type", type);
            writer.WriteString("threadId", threadId);
            if (type == "effort") writer.WriteString("effort", effort);
            writer.WriteNumber("seq", seq);
            writer.WriteEndObject();
        }
        WriteAtomic(path, Encoding.UTF8.GetString(stream.ToArray()) + "\n");
    }

    static int _commandSeq;

    public static void WriteControl(string path, string display, int pid)
    {
        long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        string json = "{\"version\":1,\"display\":\"" + display + "\",\"pid\":" + pid + ",\"updatedAt\":" + now + "}\n";
        WriteAtomic(path, json);
    }

    public static ProgressStyle ReadProgress(string path)
    {
        try
        {
            if (!File.Exists(path)) return ProgressStyle.Default;
            using var doc = JsonDocument.Parse(File.ReadAllText(path));
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return ProgressStyle.Default;
            var root = doc.RootElement;
            var defaults = ProgressStyle.Default;
            bool Flag(string key, bool fallback)
            {
                if (!TryValue(root, key, out var item)) return fallback;
                return item.ValueKind switch
                {
                    JsonValueKind.True => true, JsonValueKind.False => false,
                    JsonValueKind.Number => item.TryGetInt32(out int n) && n == 1,
                    JsonValueKind.String when bool.TryParse(item.GetString(), out bool flag) => flag,
                    _ => fallback
                };
            }
            double Number(string key, double fallback) => TryNumber(root, key, out var n) ? n : fallback;
            var style = ProgressStyle.Clamp(Flag("showProgressBars", false), Number("progressOpacity", defaults.Opacity),
                Number("progressHeight", defaults.HeightPx), Number("backgroundOpacity", defaults.Background),
                Flag("expanded", true));
            if (TryValue(root, "layout", out var layout))
            {
                string value = layout.ValueKind == JsonValueKind.String ? layout.GetString() ?? "" : layout.ToString();
                style = style with { Layout = value.Equals("topbar", StringComparison.OrdinalIgnoreCase) || value == "1"
                    ? MonitorLayout.TopBar : MonitorLayout.Card };
            }
            return style;
        }
        catch (IOException) { return ProgressStyle.Default; }
        catch (JsonException) { return ProgressStyle.Default; }
        catch (UnauthorizedAccessException) { return ProgressStyle.Default; }
    }

    public static bool TryReadPosition(string path, out int left, out int top)
    {
        left = 0;
        top = 0;
        try
        {
            if (!File.Exists(path)) return false;
            using var doc = JsonDocument.Parse(File.ReadAllText(path));
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return false;
            if (!TryNumber(doc.RootElement, "left", out double x) || !TryNumber(doc.RootElement, "top", out double y))
                return false;
            if (!double.IsFinite(x) || !double.IsFinite(y)) return false;
            left = (int)Math.Round(x);
            top = (int)Math.Round(y);
            return true;
        }
        catch (IOException) { return false; }
        catch (JsonException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    static readonly object PreferenceLock = new();
    static ProgressStyle? _pendingStyle;
    static (int Left, int Top)? _pendingPosition;
    static volatile bool _saving;
    public static bool SavingPreferences => _saving;

    // Keep only the latest position and style, with one writer for the shared file.
    public static void SavePreferences(string dir, ProgressStyle? style = null, (int, int)? position = null)
    {
        lock (PreferenceLock)
        {
            _pendingStyle = style ?? _pendingStyle;
            _pendingPosition = position ?? _pendingPosition;
            if (_saving) return;
            _saving = true;
        }
        ThreadPool.QueueUserWorkItem(_ =>
        {
            string path = PreferencesPath(dir);
            while (true)
            {
                ProgressStyle? next;
                (int Left, int Top)? move;
                lock (PreferenceLock)
                {
                    next = _pendingStyle;
                    move = _pendingPosition;
                    if (move == null && next == null) { _saving = false; return; }
                    _pendingStyle = null;
                    _pendingPosition = null;
                }
                try
                {
                    if (next.HasValue) WriteProgress(path, next.Value);
                    if (move.HasValue) WritePosition(path, move.Value.Left, move.Value.Top);
                }
                catch (IOException) { /* keep the last good file */ }
                catch (UnauthorizedAccessException) { /* keep in-memory settings */ }
            }
        });
    }

    public static void WriteProgress(string path, ProgressStyle style)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream, new JsonWriterOptions { Indented = true }))
        {
            writer.WriteStartObject();
            try
            {
                if (File.Exists(path))
                {
                    using var doc = JsonDocument.Parse(File.ReadAllText(path));
                    if (doc.RootElement.ValueKind == JsonValueKind.Object)
                    {
                        foreach (var property in doc.RootElement.EnumerateObject())
                        {
                            if (IsProgressKey(property.Name)) continue;
                            property.WriteTo(writer);
                        }
                    }
                }
            }
            catch (IOException) { /* keep the new progress values */ }
            catch (JsonException) { /* a damaged preferences file is replaced */ }
            writer.WriteBoolean("showProgressBars", style.Show);
            writer.WriteNumber("progressOpacity", style.Opacity);
            writer.WriteNumber("progressHeight", style.HeightPx);
            writer.WriteNumber("backgroundOpacity", style.Background);
            writer.WriteBoolean("expanded", style.Expanded);
            writer.WriteString("layout", style.Layout == MonitorLayout.TopBar ? "topbar" : "card");
            writer.WriteEndObject();
        }
        WriteAtomic(path, Encoding.UTF8.GetString(stream.ToArray()) + "\n");
    }

    static bool IsProgressKey(string name)
        => name.Equals("showProgressBars", StringComparison.OrdinalIgnoreCase)
        || name.Equals("progressOpacity", StringComparison.OrdinalIgnoreCase)
        || name.Equals("progressHeight", StringComparison.OrdinalIgnoreCase)
        || name.Equals("backgroundOpacity", StringComparison.OrdinalIgnoreCase)
        || name.Equals("expanded", StringComparison.OrdinalIgnoreCase)
        || name.Equals("layout", StringComparison.OrdinalIgnoreCase);

    public static void WritePosition(string path, int left, int top)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream, new JsonWriterOptions { Indented = true }))
        {
            writer.WriteStartObject();
            try
            {
                if (File.Exists(path))
                {
                    using var doc = JsonDocument.Parse(File.ReadAllText(path));
                    if (doc.RootElement.ValueKind == JsonValueKind.Object)
                    {
                        foreach (var property in doc.RootElement.EnumerateObject())
                        {
                            if (property.NameEquals("left") || property.NameEquals("Left") ||
                                property.NameEquals("top") || property.NameEquals("Top"))
                                continue;
                            property.WriteTo(writer);
                        }
                    }
                }
            }
            catch (IOException) { /* rewrite the position keys only */ }
            catch (JsonException) { /* a damaged preferences file is replaced with the keys we own */ }
            writer.WriteNumber("left", left);
            writer.WriteNumber("top", top);
            writer.WriteEndObject();
        }
        WriteAtomic(path, Encoding.UTF8.GetString(stream.ToArray()) + "\n");
    }

    static bool TryValue(JsonElement root, string name, out JsonElement property)
        => root.TryGetProperty(name, out property) ||
           root.TryGetProperty(char.ToUpperInvariant(name[0]) + name[1..], out property);

    static bool TryNumber(JsonElement root, string name, out double value)
    {
        value = 0;
        if (!TryValue(root, name, out var property)) return false;
        if (property.ValueKind == JsonValueKind.Number && property.TryGetDouble(out value)) return true;
        return property.ValueKind == JsonValueKind.String && double.TryParse(property.GetString(), out value);
    }

    static void WriteAtomic(string path, string text)
    {
        string? dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        string temp = path + ".tmp-" + Environment.ProcessId;
        File.WriteAllText(temp, text);
        File.Move(temp, path, true);
    }
}
