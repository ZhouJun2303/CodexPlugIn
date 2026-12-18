using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace CodexPlugIn.Monitor;

internal sealed class MonitorThread
{
    public string Id { get; set; } = "";
    public string Title { get; set; } = "";
    public string ProviderId { get; set; } = "";
    public string BindingProviderId { get; set; } = "";
    public string Provider { get; set; } = "";
    public string Model { get; set; } = "";
    public string ReasoningEffort { get; set; } = "";
    public bool Running { get; set; }
    public bool Sampled { get; set; } = true;
    public bool Provisional { get; set; }
    public double Rate { get; set; }
    public double Avg { get; set; }
    public double Output { get; set; }
    public double TotalTokens { get; set; }
    public double TotalMs { get; set; }
    public double? ContextWindow { get; set; }
    public double? ContextLeft { get; set; }
    public double? CacheHit { get; set; }
    public bool? CacheLast { get; set; }
    public double? FirstTokenMs { get; set; }
    public double? CompletedAt { get; set; }
    public List<double> Trend { get; set; } = [];
    public List<double> FirstTokenTrend { get; set; } = [];

    [JsonIgnore]
    public double ContextPercent
    {
        get
        {
            if (!ContextWindow.HasValue || ContextWindow.Value <= 0 || !ContextLeft.HasValue) return 0;
            return Math.Clamp(100d * (ContextWindow.Value - ContextLeft.Value) / ContextWindow.Value, 0, 100);
        }
    }
}

internal sealed class MonitorSnapshot
{
    public int Version { get; set; }
    public long UpdatedAt { get; set; }
    public string CodexHome { get; set; } = "";
    public string CurrentThreadId { get; set; } = "";
    public int RunningCount { get; set; }
    public double TotalRate { get; set; }
    public List<MonitorThread> Rows { get; set; } = [];
    public JsonElement? Hud { get; set; }

    public bool IsFresh(DateTimeOffset now) => UpdatedAt > 0 && now.ToUnixTimeMilliseconds() - UpdatedAt < 5000;
}

internal sealed class MonitorPreferences
{
    public bool ShowProgressBars { get; set; }
    public double ProgressOpacity { get; set; } = 0.36;
    public double ProgressHeight { get; set; } = 4;
    public bool Expanded { get; set; } = true;
    public double? Left { get; set; }
    public double? Top { get; set; }

    public void Normalize()
    {
        ProgressOpacity = Math.Clamp(ProgressOpacity, 0.1, 1);
        ProgressHeight = Math.Clamp(ProgressHeight, 2, 14);
        if (Left.HasValue && !double.IsFinite(Left.Value)) Left = null;
        if (Top.HasValue && !double.IsFinite(Top.Value)) Top = null;
    }
}

internal sealed class MonitorPaths
{
    public string Snapshot { get; }
    public string Preferences { get; }
    public string Control { get; }

    public MonitorPaths(string? root = null)
    {
        string configured = Environment.GetEnvironmentVariable("CODEXPLUGIN_MONITOR_DATA") ?? "";
        string dir = root
            ?? (!string.IsNullOrWhiteSpace(configured)
                ? Path.GetFullPath(configured)
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodexPlugIn"));
        Snapshot = Path.Combine(dir, "monitor-snapshot.json");
        Preferences = Path.Combine(dir, "monitor-ui.json");
        Control = Path.Combine(dir, "monitor-control.json");
    }
}

internal static class MonitorDataStore
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true,
    };

    private static string ReadTextShared(string path)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        return reader.ReadToEnd();
    }

    public static MonitorSnapshot? LoadSnapshot(string path)
    {
        try
        {
            if (!File.Exists(path)) return null;
            var value = JsonSerializer.Deserialize<MonitorSnapshot>(ReadTextShared(path), JsonOptions);
            if (value == null || value.Version != 1) return null;
            value.Rows = (value.Rows ?? [])
                .Where(row => !string.IsNullOrWhiteSpace(row.Id))
                .Take(16)
                .ToList();
            foreach (var row in value.Rows)
            {
                row.Title ??= "";
                row.Provider ??= "";
                row.ProviderId ??= "";
                row.BindingProviderId ??= "";
                row.Model ??= "";
                row.ReasoningEffort ??= "";
                row.Trend ??= [];
                row.FirstTokenTrend ??= [];
            }
            value.CodexHome ??= "";
            value.CurrentThreadId ??= "";
            if (value.Hud.HasValue && value.Hud.Value.ValueKind != JsonValueKind.Object) value.Hud = null;
            return value;
        }
        catch (IOException) { return null; }
        catch (JsonException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
    }

    public static MonitorPreferences LoadPreferences(string path)
    {
        try
        {
            var value = File.Exists(path)
                ? JsonSerializer.Deserialize<MonitorPreferences>(ReadTextShared(path), JsonOptions)
                : null;
            var preferences = value ?? new MonitorPreferences();
            preferences.Normalize();
            return preferences;
        }
        catch (IOException) { return new MonitorPreferences(); }
        catch (JsonException) { return new MonitorPreferences(); }
        catch (UnauthorizedAccessException) { return new MonitorPreferences(); }
    }

    public static MonitorPreferences UpdatePreferences(string path, Action<MonitorPreferences> update)
    {
        var value = LoadPreferences(path);
        update(value);
        value.Normalize();
        SavePreferences(path, value);
        return value;
    }

    public static bool SavePreferences(string path, MonitorPreferences value)
    {
        try
        {
            value.Normalize();
            string? dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            string temp = path + ".tmp-" + Environment.ProcessId;
            File.WriteAllText(temp, JsonSerializer.Serialize(value, JsonOptions));
            File.Move(temp, path, true);
            return true;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    public static bool WriteOwnership(string path, string display, int processId)
    {
        try
        {
            string? dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            var payload = new
            {
                version = 1,
                display,
                pid = processId,
                updatedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            };
            string temp = path + ".tmp-" + Environment.ProcessId;
            File.WriteAllText(temp, JsonSerializer.Serialize(payload, JsonOptions));
            File.Move(temp, path, true);
            return true;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }
}
