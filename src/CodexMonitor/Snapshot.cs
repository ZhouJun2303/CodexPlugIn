using System.Text.Json;
using System.Text.Json.Serialization;

namespace CodexMonitor;

sealed class SnapshotFile
{
    public int Version { get; set; }
    public long UpdatedAt { get; set; }
    public string? CurrentThreadId { get; set; }
    public int? RunningCount { get; set; }
    public double? TotalRate { get; set; }
    public bool? TotalSampled { get; set; }
    public bool? TotalProvisional { get; set; }
    public List<SnapshotRow>? Rows { get; set; }
    public HudState? Hud { get; set; }
}

sealed class HudState
{
    public bool HideDesktop { get; set; }
    public string? Theme { get; set; }
    public string? BindingProviderId { get; set; }
    public string? DefaultProviderId { get; set; }
    public string? PendingProviderId { get; set; }
    public List<Provider>? Providers { get; set; }
    public Profile? CurrentProfile { get; set; }
    public Profile? DisplayProfile { get; set; }
    public bool DeepseekActive { get; set; }
    public string? DeepseekEffort { get; set; }
    public string? EffortNote { get; set; }
    public List<ThreadRef>? RecentThreads { get; set; }
}

sealed class ThreadRef { public string? Id { get; set; } }
sealed class Provider
{
    public string? Id { get; set; }
    public string? Name { get; set; }
}

class Profile
{
    public string? Model { get; set; }
    public string? ReasoningEffort { get; set; }
    public bool LastRequest { get; set; }
}

sealed class SnapshotRow : Profile
{
    public string? Id { get; set; }
    public string? Title { get; set; }
    public string? Provider { get; set; }
    public bool Running { get; set; }
    public bool? Sampled { get; set; }
    public bool Provisional { get; set; }
    public double? Rate { get; set; }
    public double Avg { get; set; }
    public double? Output { get; set; }
    public double? TotalTokens { get; set; }
    public double? TotalMs { get; set; }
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

enum MonitorLayout
{
    Card = 0,
    TopBar = 1,
}

readonly record struct ProgressStyle(bool Show, double Opacity, int HeightPx, double Background, bool Expanded)
{
    public static ProgressStyle Default { get; } = new(false, 0.36, 4, 0.96, true);
    public MonitorLayout Layout { get; init; } = MonitorLayout.Card;

    public static ProgressStyle Clamp(bool show, double opacity, double height, double background, bool expanded)
        => new(show,
            Math.Clamp(double.IsFinite(opacity) ? opacity : Default.Opacity, 0.1, 1),
            (int)Math.Clamp(double.IsFinite(height) ? Math.Round(height) : Default.HeightPx, 2, 14),
            Math.Clamp(double.IsFinite(background) ? background : Default.Background, 0.1, 1), expanded);
}

readonly record struct CardHeader(string Rate, string Count, string ThreadId, string Provider, string Draft,
    bool Dark, string Effort, string EffortNote, bool Stale, int Recent);

readonly record struct CardLine(string Id, string Title, string Provider, bool Current, bool AnimateRing, double Context,
    string Usage, string Rate, string Average, int Band, string Latency, string Totals, string Profile,
    double Mean, double[] Trend, double[] FirstTokens)
{
    public bool SameAs(CardLine other) =>
        this == (other with { Trend = Trend, FirstTokens = FirstTokens }) &&
        Trend.AsSpan().SequenceEqual(other.Trend) && FirstTokens.AsSpan().SequenceEqual(other.FirstTokens);
}

sealed record Card(CardHeader Header, List<CardLine> Rows)
{
    public string Tip => $"合计 {Header.Rate} tok/s · {Header.Count}";

    public bool SameAs(Card? other)
    {
        if (other == null || Header != other.Header || Rows.Count != other.Rows.Count) return false;
        for (int i = 0; i < Rows.Count; i++)
            if (!Rows[i].SameAs(other.Rows[i])) return false;
        return true;
    }

    public static SnapshotFile? Parse(string json)
    {
        var snap = JsonSerializer.Deserialize(json, SnapshotJsonContext.Default.SnapshotFile);
        if (snap == null || snap.Version != 1) return null;
        snap.Rows ??= [];
        return snap;
    }

    public static Card Compose(SnapshotFile? snap, long nowMs)
    {
        bool stale = snap == null || snap.UpdatedAt <= 0 || nowMs - snap.UpdatedAt > 5000;
        string id = snap?.CurrentThreadId ?? "";
        var hud = snap?.Hud;
        string Name(string? key) => hud?.Providers?.Find(p => p?.Id == key)?.Name ?? "";
        string provider = Name(string.IsNullOrEmpty(hud?.BindingProviderId) ? hud?.DefaultProviderId : hud.BindingProviderId);
        if (!string.IsNullOrEmpty(hud?.PendingProviderId)) provider += " · 待切换 " + Name(hud.PendingProviderId);
        Profile? profile = hud?.DisplayProfile ?? hud?.CurrentProfile;
        var rows = snap?.Rows ?? [];
        var lines = new List<CardLine>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        bool sampled = false, provisional = false;
        double total = 0;
        int count = 0;
        foreach (var row in rows)
        {
            if (row == null || string.IsNullOrEmpty(row.Id)) continue;
            bool current = row.Id == id;
            if (!current && (!row.Running || lines.Count >= 12)) continue;
            if (!seen.Add(row.Id)) continue;
            if (row.Running && !stale)
            {
                count++;
                if (row.Sampled != false && row.Rate is >= 0 && double.IsFinite(row.Rate.Value))
                {
                    sampled = true;
                    provisional |= row.Provisional;
                    total += row.Rate.Value;
                }
            }
            var line = RowLine(row, current, current ? profile : null, stale);
            if (current) lines.Insert(0, line);
            else lines.Add(line);
        }

        // The HUD list is authoritative, including an intentionally empty list.
        int recent = 0;
        foreach (var row in rows)
        {
            if (recent == 5) break;
            if (row == null || string.IsNullOrEmpty(row.Id) || row.Running || row.CompletedAt == null) continue;
            if (hud?.RecentThreads != null && !hud.RecentThreads.Exists(t => t?.Id == row.Id)) continue;
            if (!seen.Add(row.Id)) continue;
            lines.Add(RowLine(row, false, null, stale));
            recent++;
        }
        // Rows may be capped, with the current idle conversation occupying a slot.
        if (!stale && snap?.RunningCount is >= 0 && snap.TotalRate is >= 0 && double.IsFinite(snap.TotalRate.Value))
        {
            count = snap.RunningCount.Value;
            total = snap.TotalRate.Value;
            sampled = count > 0 && (snap.TotalSampled ?? (sampled || total > 0));
            provisional = snap.TotalProvisional ?? provisional;
        }
        string rate = sampled ? FormatRate(total, provisional) : count == 0 ? "—" : "…";
        string status = stale && snap != null ? "非实时" : count + " 个生成中";
        string draft = id.Length == 0 ? ProfileText(profile) : "";
        string effort = hud?.DeepseekActive == true ? hud.DeepseekEffort ?? "auto" : "";
        // The desktop overlay keeps a dark surface so light text stays readable at any opacity.
        const bool darkSurface = true;
        return new Card(new CardHeader(rate, status, id, provider, draft, darkSurface,
            effort, hud?.EffortNote ?? "", stale, recent), lines);
    }

    static CardLine RowLine(SnapshotRow row, bool current, Profile? profile, bool stale)
    {
        string title = string.IsNullOrWhiteSpace(row.Title) ? ShortId(row.Id) : row.Title.Trim();
        bool running = row.Running && !stale;
        bool live = running && row.Sampled != false && row.Rate is >= 0 && double.IsFinite(row.Rate.Value);
        int band = live && !row.Provisional ? Band(row.Rate!.Value, row.Avg) : 0;
        string mark = band switch { 1 => "↑ ", 2 => "≈ ", 3 => "↓ ", _ => "" };
        string status = row.CompletedAt != null ? "已完成" : stale && row.Running ? "非实时" : "空闲";
        string avg = row.Avg > 0 ? "均 " + FormatRate(row.Avg, false) : "均 —";
        string rate = live ? mark + FormatRate(row.Rate!.Value, row.Provisional) :
            running ? "…" : row.Avg > 0 ? avg : status;
        string cache = row.CacheHit is double hit ? (hit * 100).ToString("0.#") + "%" : "—";
        string usage = "缓存 " + cache;
        if (running && !live) usage += " · 等待采样";
        else if (row.Output is >= 0) usage += " · 输出 " + row.Output.Value.ToString("N0");
        string totals = row.TotalTokens is >= 0 ? "累计 " + FormatTokens(row.TotalTokens.Value) : "";
        if (row.TotalMs is >= 0) totals += (totals.Length == 0 ? "" : "    ") + "总耗时 " + FormatDuration(row.TotalMs.Value);
        var latency = Series(row.FirstTokenTrend, 32);
        if (latency.Length == 0 && row.FirstTokenMs is >= 0) latency = [row.FirstTokenMs.Value];
        return new CardLine(row.Id!, title, row.Provider ?? "", current, running && row.CompletedAt is not > 0,
            ContextPercent(row), usage, rate,
            running ? avg : row.Avg > 0 ? status : "", band, FirstTokenText(row), totals,
            ProfileText(profile ?? row), row.Avg, Series(row.Trend, 48), latency);
    }

    static double[] Series(List<double>? points, int limit) =>
        points?.TakeLast(limit).Where(n => double.IsFinite(n) && n >= 0).ToArray() ?? [];

    public static int Band(double rate, double mean)
        => mean <= 0 ? 0 : rate / mean > 1.1 ? 1 : rate / mean < 0.9 ? 3 : 2;

    static string ProfileText(Profile? profile)
    {
        string model = (profile?.Model ?? "").Trim();
        string effort = (profile?.ReasoningEffort ?? "").Trim();
        if (model.Length == 0 && effort.Length == 0) return "";
        bool last = profile!.LastRequest || (profile is SnapshotRow && model.Contains("deepseek", StringComparison.OrdinalIgnoreCase));
        return (model.Length == 0 ? "" : "模型 " + model + " · ") + (last ? "上次思考 " : "思考 ") +
            (effort.Length > 0 ? effort : "默认");
    }

    static string FormatTokens(double value)
    {
        double number = Math.Round(Math.Max(0, value), MidpointRounding.AwayFromZero);
        if (number < 1000) return Math.Round(number).ToString("0") + " tokens";
        string[] units = ["K", "M", "B", "T"];
        int unit = -1;
        while (number >= 1000 && unit < units.Length - 1)
        {
            number /= 1000;
            unit++;
        }
        if (number >= 999.5 && unit < units.Length - 1) { number /= 1000; unit++; }
        return number.ToString(number >= 100 ? "0" : "0.#") + units[unit] + " tokens";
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

    static double ContextPercent(SnapshotRow row)
    {
        if (row.ContextWindow is not double window || window <= 0 || row.ContextLeft is not double left) return -1;
        if (!double.IsFinite(left)) return -1;
        return Math.Round(Math.Clamp(100d * (window - left) / window, 0, 100), 1, MidpointRounding.AwayFromZero);
    }

    static string FirstTokenText(SnapshotRow row)
    {
        if (row.FirstTokenMs is not double ms || ms < 0 || !double.IsFinite(ms)) return "首字 —";
        if (ms < 1000) return "首字 " + Math.Round(ms).ToString("0") + " ms";
        return "首字 " + (ms / 1000d).ToString("0.00") + " s";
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
