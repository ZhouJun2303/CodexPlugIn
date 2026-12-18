namespace CodexMonitor;

static unsafe partial class Surface
{
    public static int SelfTest()
    {
        const string sample = """
            {"version":1,"updatedAt":1,"currentThreadId":"a","rows":[
            {"id":"a","title":"Hello","provider":"Local","running":true,"sampled":true,"provisional":true,"rate":12.5,
            "avg":10,"output":0,"totalTokens":100000,"totalMs":0,"contextWindow":1000,"contextLeft":461,
            "firstTokenMs":0,"trend":[10,12],"firstTokenTrend":[300,0]},
            {"id":"b","running":true,"sampled":false,"rate":15},
            {"id":"c","running":false,"completedAt":1}],
            "hud":{"theme":"light","deepseekActive":true,"deepseekEffort":"low","recentThreads":[{"id":"c"}]}}
            """;
        var visibility = new CardVisibility();
        visibility.Automatic(true);
        if (visibility.Visible) return 24;
        visibility.Manual(true);
        visibility.Automatic(true);
        if (!visibility.Visible) return 25;
        visibility.Automatic(false);
        visibility.Automatic(true);
        if (visibility.Visible) return 26;
        visibility.Automatic(false);
        if (!visibility.Visible) return 27;
        visibility.Manual(false);
        visibility.Automatic(true);
        visibility.Automatic(false);
        if (visibility.Visible) return 28;
        int width = 0, height = 0;
        try
        {
            var snap = Card.Parse(sample)!;
            var card = Card.Compose(snap, 1);
            var row = card.Rows[0];
            if (!card.Header.Dark || card.Header.Rate != "~12.5" || card.Header.Recent != 1 || row.Context != 53.9 ||
                row.Latency != "首字 0 ms" || row.Average != "均 10.0" || row.Totals != "累计 100K tokens    总耗时 0秒" ||
                card.Rows[1].Latency != "首字 —" || !card.SameAs(Card.Compose(Card.Parse(sample), 1))) return 11;
            snap.Rows![0].FirstTokenTrend![0]++;
            if (card.SameAs(Card.Compose(snap, 1))) return 12;
            snap.Rows[0].Trend = Enumerable.Repeat(1d, 100).ToList();
            snap.Rows[0].FirstTokenTrend = snap.Rows[0].Trend;
            snap.Rows[0].Sampled = false;
            snap.Hud!.RecentThreads = [];
            var waiting = Card.Compose(snap, 1);
            if (waiting.Rows.Count != 2 || waiting.Header.Rate != "…" || waiting.Rows[0].Trend.Length != 48 ||
                waiting.Rows[0].FirstTokens.Length != 32 || Card.Compose(snap, 6000).Header.Rate != "—") return 13;
            snap.Rows[0].Sampled = true;
            snap.Rows[0].Provisional = false;
            snap.Rows[0].Rate = 0;
            if (Card.Compose(snap, 1).Header.Rate != "0.0") return 14;
            var style = ProgressStyle.Default;
            void Render(Card value, int dpi = 96) => Present(IntPtr.Zero, value, style, dpi, ref width, ref height);
            Render(Card.Compose(null, 1));
            if (_pixels == null || _pixels[0] != 0 || !InsideCard(20, 20)) return 15;
            SettingsOpen = true;
            style = style with { Show = true };
            Render(card);
            bool Hit(int x, int y, HitKind expected) => TryHit(x, y, out var kind, out _) && kind == expected;
            if (!Hit(370, 20, HitKind.Settings) || !Hit(400, 20, HitKind.Fold) ||
                !Hit(170, 60, HitKind.Background) || !Hit(170, 130, HitKind.Opacity) ||
                !Hit(80, 220, HitKind.Row) || !Hit(361, height - 21, HitKind.Browse)) return 16;
            uint background = _pixels[20 * width + 210];
            style = Adjust(style, HitKind.Background, -10);
            Render(card);
            if (style.Background != 0.1 || _pixels[20 * width + 210] >> 24 != 26 ||
                background == _pixels[20 * width + 210] || Adjust(style, HitKind.Height, 999).HeightPx != 14 ||
                Adjust(style, HitKind.Opacity, 999).Opacity != 1) return 17;
            Offset = 1;
            Render(card, 144);
            if (!Hit(Scale(60), Scale(Header + SettingsHeight(style) + RowHeight(card.Rows[1], style) + 15), HitKind.Recent)) return 18;
            RecentFolded = true;
            Render(card, 144);
            if (Offset != 0 || Hots.Any(h => h.Id == "c")) return 19;
            SettingsOpen = false;
            style = style with { Expanded = false };
            Render(card);
            if (height != Header || Hots.Any(h => h.Kind == HitKind.Row)) return 20;
        }
        finally { Release(); }
        if (_pixels != null || _mask != null || Hots.Count != 0 || Fonts.Count != 0) return 21;
        var dir = Directory.CreateTempSubdirectory("codex-card-");
        try
        {
            var path = DataFiles.PreferencesPath(dir.FullName);
            File.WriteAllText(path, """{"Left":42,"Top":16,"ShowProgressBars":true,"ProgressOpacity":0.5,"other":9}""");
            var style = DataFiles.ReadProgress(path);
            if (!style.Show || style.Opacity != 0.5) return 22;
            style = style with { Background = 0.41, Expanded = false };
            DataFiles.WriteProgress(path, style);
            if (DataFiles.ReadProgress(path) != style || !DataFiles.TryReadPosition(path, out int x, out int y) ||
                x != 42 || y != 16 || !File.ReadAllText(path).Contains("other")) return 23;
        }
        finally { dir.Delete(true); }
        return 0;
    }
}
