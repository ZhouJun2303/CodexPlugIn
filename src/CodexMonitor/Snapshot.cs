using System.Text.Json;
using System.Text.Json.Serialization;

namespace CodexMonitor;

sealed class SnapshotFile
{
    public int Version { get; set; }
    public long UpdatedAt { get; set; }
    public string? CurrentThreadId { get; set; }
    public int RunningCount { get; set; }
    public double TotalRate { get; set; }
    public List<SnapshotRow>? Rows { get; set; }
}

sealed class SnapshotRow
{
    public string? Id { get; set; }
    public string? Title { get; set; }
    public string? Provider { get; set; }
    public string? Model { get; set; }
    public string? ReasoningEffort { get; set; }
    public bool Running { get; set; }
    public bool? Sampled { get; set; }
    public bool Provisional { get; set; }
    public double Rate { get; set; }
    public double Avg { get; set; }
    public double Output { get; set; }
    public double TotalTokens { get; set; }
    public double TotalMs { get; set; }
    public double? CacheHit { get; set; }
    public bool? CacheLast { get; set; }
    public List<double>? Trend { get; set; }
    public List<double>? FirstTokenTrend { get; set; }
    public double? ContextWindow { get; set; }
    public double? ContextLeft { get; set; }
    public double? FirstTokenMs { get; set; }
    public double? CompletedAt { get; set; }
}

[JsonSourceGenerationOptions(PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(SnapshotFile))]
sealed partial class SnapshotJsonContext : JsonSerializerContext;

readonly record struct CardLine(
    string Text, string Right, string Detail, string Meta, uint Color, bool Header,
    int ContextPercent, string Id, double[]? Trend);

readonly record struct ProgressStyle(bool Show, double Opacity, int HeightPx)
{
    public static ProgressStyle Default { get; } = new(false, 0.36, 4);

    public static ProgressStyle Clamp(bool show, double opacity, double height)
        => new(show,
            Math.Clamp(double.IsFinite(opacity) ? opacity : 0.36, 0.1, 1),
            (int)Math.Clamp(double.IsFinite(height) ? Math.Round(height) : 4, 2, 14));
}

static class Card
{
    const uint Text = 0x00F1ECEC;
    const uint Muted = 0x00A39A9A;
    const uint High = 0x008EC748;
    const uint Near = 0x0068C4E8;
    const uint Low = 0x006078E8;
    const uint Warn = 0x0050B0E8;
    const uint Danger = 0x006060E8;

    const string Sample = """
        {"version":1,"updatedAt":1,"currentThreadId":"abc","runningCount":1,"totalRate":12.5,"rows":[{"id":"abc","title":"Hello","provider":"Local","running":true,"sampled":true,"rate":12.5,"avg":10,"output":10,"totalTokens":1000,"totalMs":2000,"contextWindow":1000,"contextLeft":500,"firstTokenMs":400}]}
        """;

    public static int SelfTest()
    {
        var snap = JsonSerializer.Deserialize(Sample, SnapshotJsonContext.Default.SnapshotFile);
        var row = snap?.Rows?.FirstOrDefault(item => item.Id == snap.CurrentThreadId);
        if (snap == null || snap.Version != 1 || row?.Title != "Hello" || Math.Abs(row.Rate - 12.5) > 0.001)
            return 1;
        if (Math.Abs(ContextPercent(row) - 50) > 0.001) return 1;
        var lines = Compose(snap, 1);
        var hello = lines.First(line => line.Text.Contains("Hello", StringComparison.Ordinal));
        if (hello.ContextPercent != 50) return 1;
        if (!hello.Right.Contains("12.5", StringComparison.Ordinal) ||
            !hello.Meta.Contains("上下文 50%", StringComparison.Ordinal) ||
            !hello.Detail.Contains("均 10.0", StringComparison.Ordinal) ||
            !hello.Meta.Contains("首字 400 ms", StringComparison.Ordinal))
            return 1;
        return Surface.AlphaSelfCheck() ? 0 : 1;
    }

    public static SnapshotFile? Parse(string json)
    {
        var snap = JsonSerializer.Deserialize(json, SnapshotJsonContext.Default.SnapshotFile);
        if (snap == null || snap.Version != 1) return null;
        snap.Rows ??= [];
        return snap;
    }

    public static List<CardLine> Compose(SnapshotFile? snap, long nowMs)
    {
        var lines = new List<CardLine>();
        if (snap == null)
        {
            lines.Add(new CardLine("Codex", "", "", "", Text, true, -1, "", null));
            lines.Add(new CardLine("等待 Codex 数据", "", "", "", Muted, false, -1, "", null));
            return lines;
        }

        bool stale = snap.UpdatedAt <= 0 || nowMs - snap.UpdatedAt > 5000;
        string header = "合计 " + FormatRate(snap.TotalRate, false) + " tok/s · " + snap.RunningCount + " 个生成中";
        if (stale) header += " · 非实时";
        lines.Add(new CardLine(header, "", "", "", Text, true, -1, "", null));

        var rows = snap.Rows ?? [];
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var current = rows.FirstOrDefault(row => row.Id == snap.CurrentThreadId && !string.IsNullOrEmpty(row.Id));
        if (current != null)
        {
            lines.Add(RowLine(current, true));
            seen.Add(current.Id!);
        }

        int running = 0;
        foreach (var row in rows)
        {
            if (string.IsNullOrEmpty(row.Id) || seen.Contains(row.Id) || !row.Running) continue;
            if (running++ >= 6) break;
            lines.Add(RowLine(row, false));
            seen.Add(row.Id);
        }

        int recent = 0;
        var recentLines = new List<CardLine>();
        foreach (var row in rows)
        {
            if (string.IsNullOrEmpty(row.Id) || seen.Contains(row.Id) || row.Running || row.CompletedAt == null) continue;
            if (recent++ >= 5) break;
            recentLines.Add(RowLine(row, false));
            seen.Add(row.Id);
        }
        if (recentLines.Count > 0)
        {
            lines.Add(new CardLine("最近完成 · " + recentLines.Count, "", "", "", Muted, false, -1, "", null));
            lines.AddRange(recentLines);
        }

        if (lines.Count == 1) lines.Add(new CardLine("等待 Codex 数据", "", "", "", Muted, false, -1, "", null));
        return lines;
    }

    static CardLine RowLine(SnapshotRow row, bool current)
    {
        string title = string.IsNullOrWhiteSpace(row.Title) ? ShortId(row.Id) : row.Title.Trim();
        if (current) title = "当前 " + title;
        string right;
        uint color;
        if (!row.Running)
        {
            right = "已完成";
            color = Muted;
        }
        else if (row.Sampled == false)
        {
            right = "…";
            color = Muted;
        }
        else
        {
            string mark = row.Provisional ? "" : BandMark(row);
            right = (mark.Length > 0 ? mark + " " : "") + FormatRate(row.Rate, row.Provisional);
            color = row.Provisional ? Muted : LineColor(row);
        }

        var detail = new List<string>();
        if (!string.IsNullOrWhiteSpace(row.Provider)) detail.Add(row.Provider.Trim());
        if (row.Avg > 0) detail.Add("均 " + FormatRate(row.Avg, false));
        string profile = ProfileText(row);
        if (profile.Length > 0) detail.Add(profile);

        var meta = new List<string>();
        string context = ContextText(row);
        if (context.Length > 0) meta.Add(context);
        if (row.CacheHit is double cache && double.IsFinite(cache))
            meta.Add("缓存 " + (cache * 100).ToString("0.0") + "%");
        if (row.Output > 0) meta.Add("输出 " + Math.Round(row.Output).ToString("0"));
        string first = FirstTokenText(row);
        if (first.Length > 0) meta.Add(first);
        if (row.TotalTokens > 0) meta.Add("累计 " + FormatTokens(row.TotalTokens));
        if (row.TotalMs > 0) meta.Add(FormatDuration(row.TotalMs));

        int percent = (int)Math.Round(ContextPercent(row));
        double[]? trend = row.Trend is { Count: > 1 } ? row.Trend.TakeLast(24).ToArray() : null;
        return new CardLine(title, right, string.Join(" · ", detail), string.Join(" · ", meta),
            color, false, percent, row.Id ?? "", trend);
    }

    static string BandMark(SnapshotRow row)
    {
        if (!(row.Avg > 0) || !double.IsFinite(row.Rate)) return "";
        double ratio = row.Rate / row.Avg;
        if (ratio > 1.1) return "↑";
        if (ratio < 0.9) return "↓";
        return "≈";
    }

    static string ProfileText(SnapshotRow row)
    {
        string model = (row.Model ?? "").Trim();
        string effort = (row.ReasoningEffort ?? "").Trim();
        if (model.Length == 0 && effort.Length == 0) return "";
        if (model.Length > 0 && effort.Length > 0) return "模型 " + model + " · 思考 " + effort;
        return model.Length > 0 ? "模型 " + model : "思考 " + effort;
    }

    static string FormatTokens(double value)
    {
        double number = Math.Max(0, value);
        if (number < 1000) return Math.Round(number).ToString("0") + " tokens";
        string[] units = ["K", "M", "B", "T"];
        int unit = -1;
        while (number >= 1000 && unit < units.Length - 1)
        {
            number /= 1000;
            unit++;
        }
        string text = number >= 100 ? number.ToString("0") : number.ToString("0.0");
        return text.TrimEnd('0').TrimEnd('.') + units[unit] + " tokens";
    }

    static string FormatDuration(double ms)
    {
        if (!double.IsFinite(ms) || ms < 0) return "";
        int seconds = (int)Math.Floor(ms / 1000);
        if (seconds < 60) return Math.Max(seconds, ms > 0 ? 1 : 0) + "秒";
        int hours = seconds / 3600;
        seconds -= hours * 3600;
        int minutes = seconds / 60;
        seconds -= minutes * 60;
        if (hours > 0) return hours + "小时" + (minutes > 0 ? minutes + "分" : "");
        return minutes + "分" + (seconds > 0 ? seconds + "秒" : "");
    }

    static uint LineColor(SnapshotRow row)
    {
        double context = ContextPercent(row);
        if (context >= 90) return Danger;
        if (context >= 80) return Warn;
        if (!(row.Avg > 0) || !double.IsFinite(row.Rate)) return Muted;
        double ratio = row.Rate / row.Avg;
        if (ratio > 1.1) return High;
        if (ratio < 0.9) return Low;
        return Near;
    }

    static double ContextPercent(SnapshotRow row)
    {
        if (row.ContextWindow is not double window || window <= 0 || row.ContextLeft is not double left) return -1;
        if (!double.IsFinite(left)) return -1;
        return Math.Clamp(100d * (window - left) / window, 0, 100);
    }

    static string ContextText(SnapshotRow row)
    {
        double percent = ContextPercent(row);
        if (percent < 0) return "";
        return "上下文 " + Math.Round(percent).ToString("0") + "%";
    }

    static string FirstTokenText(SnapshotRow row)
    {
        if (row.FirstTokenMs is not double ms || ms < 0 || !double.IsFinite(ms)) return "";
        if (ms < 1000) return "首字 " + Math.Round(ms).ToString("0") + " ms";
        return "首字 " + (ms / 1000d).ToString("0.0") + " s";
    }

    static string FormatRate(double value, bool provisional)
    {
        if (!double.IsFinite(value) || value < 0) value = 0;
        string text = value >= 100 ? Math.Round(value).ToString("0") : value.ToString("0.0");
        return provisional ? "~" + text : text;
    }

    static string ShortId(string? id)
    {
        string text = id ?? "";
        return text.Length > 8 ? text[..8] : text;
    }
}
