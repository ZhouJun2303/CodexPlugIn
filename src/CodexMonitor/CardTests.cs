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
            if (_pixels == null || _pixels[0] != 0 || !InsideCard(20, 20) || HasAnimatedRings) return 15;
            int ringResult = TestRings(Card.Parse(sample)!);
            if (ringResult != 0) return ringResult;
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
            if (height != Header || Hots.Any(h => h.Kind == HitKind.Row) || HasAnimatedRings) return 20;
            style = style with { Expanded = true };
            Render(card);
            if (!HasAnimatedRings) return 38;
            style = style with { Layout = MonitorLayout.TopBar };
            snap = Card.Parse(sample)!;
            snap.RunningCount = 13;
            snap.TotalRate = 130;
            snap.TotalProvisional = false;
            var summary = Card.Compose(snap, 1);
            if (summary.Header.Count != "13 个生成中" || summary.Header.Rate != "130") return 39;
            snap.TotalRate = 0;
            snap.TotalSampled = false;
            if (Card.Compose(snap, 1).Header.Rate != "…") return 40;
            snap.TotalSampled = true;
            if (Card.Compose(snap, 1).Header.Rate != "0.0") return 41;
            var many = new Card(card.Header, Enumerable.Range(0, 8)
                .Select(i => card.Rows[0] with { Id = i.ToString() }).ToList());
            foreach (var (pixels, dpi) in new[] { (1280, 96), (1920, 96), (3840, 144) })
            {
                Offset = 1;
                RecentFolded = false;
                Present(IntPtr.Zero, many, style, dpi, ref width, ref height, 0, pixels);
                foreach (var kind in new[] { HitKind.Next, HitKind.Previous, HitKind.Recent })
                {
                    var button = Hots.Single(h => h.Kind == kind);
                    if (!Hit((button.Left + button.Right) / 2, (button.Top + button.Bottom) / 2, kind)
                        || !Hit(button.Left, button.Top, kind) || !Hit(button.Right - 1, button.Bottom - 1, kind)) return 42;
                }
                RecentFolded = true;
                Offset = 100;
                Present(IntPtr.Zero, many, style, dpi, ref width, ref height, 0, pixels);
                if (Hots.Any(h => h.Id == "7") || !Hots.Any(h => h.Id == "6") ||
                    !Hots.Any(h => h.Kind == HitKind.Reset)) return 43;
            }
        }
        finally { Release(); }
        if (_pixels != null || _mask != null || Hots.Count != 0 || Fonts.Count != 0 || HasAnimatedRings) return 21;
        var dir = Directory.CreateTempSubdirectory("codex-card-");
        try
        {
            var path = DataFiles.PreferencesPath(dir.FullName);
            File.WriteAllText(path, """{"Left":42,"Top":16,"ShowProgressBars":true,"ProgressOpacity":0.5,"other":9}""");
            var style = DataFiles.ReadProgress(path);
            if (!style.Show || style.Opacity != 0.5) return 22;
            style = style with { Background = 0.41, Expanded = false };
            DataFiles.WriteProgressAsync(path, style, HitKind.Background, HitKind.Fold).GetAwaiter().GetResult();
            if (DataFiles.ReadProgress(path) != style || !DataFiles.TryReadPosition(path, out int x, out int y) ||
                x != 42 || y != 16 || !File.ReadAllText(path).Contains("other")) return 23;
            File.WriteAllText(path, """{"layout":"topbar","progressOpacity":0.9,"Left":43}""");
            DataFiles.WriteProgressAsync(path, style, HitKind.Fold).GetAwaiter().GetResult();
            var saved = DataFiles.ReadProgress(path);
            if (saved.Layout != MonitorLayout.TopBar || saved.Opacity != 0.9 || saved.Expanded ||
                File.Exists(path + ".lock")) return 44;
        }
        finally { dir.Delete(true); }
        return 0;
    }

    static int TestRings(SnapshotFile snap)
    {
        int width = 0, height = 0;
        var row = snap.Rows![0];
        row.ContextLeft = 590; // 41% used
        void Render(double elapsed = 0, long now = 1) =>
            Present(IntPtr.Zero, Card.Compose(snap, now), ProgressStyle.Default, 96, ref width, ref height, elapsed);
        uint[] Region(int top, int inset = 0)
        {
            int side = 28 - 2 * inset;
            var pixels = new uint[side * side];
            for (int y = 0; y < side; y++)
                new ReadOnlySpan<uint>(_pixels + (top + inset + y) * width + 18 + inset, side)
                    .CopyTo(pixels.AsSpan(y * side));
            return pixels;
        }
        const int first = Header + 37;
        int second = first + RowHeight(Card.Compose(snap, 1).Rows[0], ProgressStyle.Default);
        Render();
        var start = Region(first);
        var digits = Region(first, 7);
        var unknown = Region(second);
        if (!HasAnimatedRings || !PaintRings(656)) return 29;
        var middle = Region(first);
        if (start.SequenceEqual(middle) || !digits.SequenceEqual(Region(first, 7)) ||
            unknown.SequenceEqual(Region(second)) || PaintRings(656)) return 30;
        row.Rate++;
        Render(656);
        if (!middle.SequenceEqual(Region(first))) return 31;
        PaintRings(1400);
        var full = Region(first);
        if (middle.SequenceEqual(full) || !digits.SequenceEqual(Region(first, 7))) return 32;
        PaintRings(1600);
        if (!start.SequenceEqual(Region(first)) || !unknown.SequenceEqual(Region(second))) return 33;
        Render(now: 6000);
        if (HasAnimatedRings || !full.SequenceEqual(Region(first))) return 34;
        row.Running = snap.Rows[1].Running = false;
        Render();
        if (HasAnimatedRings || PaintRings(800) || !full.SequenceEqual(Region(first))) return 35;
        row.Running = true;
        row.ContextLeft = row.ContextWindow;
        Render();
        var zero = Region(first);
        if (!PaintRings(800) || zero.SequenceEqual(Region(first))) return 36;
        row.ContextLeft = 999;
        Render();
        if (!PaintRings(800)) return 39;
        row.CompletedAt = 1;
        Render();
        if (HasAnimatedRings) return 37;
        return 0;
    }
}
