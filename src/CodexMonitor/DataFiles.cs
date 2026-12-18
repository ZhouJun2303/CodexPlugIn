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

    public static void WriteOpenThread(string path, string threadId)
    {
        if (!Guid.TryParse(threadId, out var id)) return;
        long seq = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() * 10 + (Interlocked.Increment(ref _commandSeq) % 10);
        string json = "{\"version\":1,\"type\":\"open-thread\",\"threadId\":\"" + id.ToString("D") + "\",\"seq\":" + seq + "}\n";
        WriteAtomic(path, json);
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
            bool show = root.TryGetProperty("showProgressBars", out var shown) &&
                (shown.ValueKind == JsonValueKind.True || shown.ValueKind == JsonValueKind.False) &&
                shown.GetBoolean();
            double opacity = 0.36;
            double height = 4;
            if (root.TryGetProperty("progressOpacity", out var opacityValue) && opacityValue.TryGetDouble(out double parsedOpacity))
                opacity = parsedOpacity;
            if (root.TryGetProperty("progressHeight", out var heightValue) && heightValue.TryGetDouble(out double parsedHeight))
                height = parsedHeight;
            return ProgressStyle.Clamp(show, opacity, height);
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
            writer.WriteEndObject();
        }
        WriteAtomic(path, Encoding.UTF8.GetString(stream.ToArray()) + "\n");
    }

    static bool IsProgressKey(string name)
        => name.Equals("showProgressBars", StringComparison.OrdinalIgnoreCase)
        || name.Equals("progressOpacity", StringComparison.OrdinalIgnoreCase)
        || name.Equals("progressHeight", StringComparison.OrdinalIgnoreCase);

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

    static bool TryNumber(JsonElement root, string name, out double value)
    {
        value = 0;
        if (!root.TryGetProperty(name, out var property)) return false;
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
