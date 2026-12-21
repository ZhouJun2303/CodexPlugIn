namespace CodexMonitor;

static unsafe partial class Surface
{
    public const int CardWidth = 424;
    const int Header = 44, Footer = 42, SliderLeft = 132, SliderWidth = 217;
    const int PageSize = 2;
    public static int HeaderHeight => Scale(Header);
    public static bool SettingsOpen { get; set; }
    public static bool RecentFolded { get; set; }
    public static int Offset { get; set; }
    public enum HitKind { None, Row, Settings, Fold, Recent, Previous, Next, Browse, Provider, Effort, Show, Reset, Background, Opacity, Height }
    readonly record struct Hot(HitKind Kind, int Left, int Top, int Right, int Bottom, string Id);
    static readonly List<Hot> Hots = [];
    static bool _dark;
    static uint Ink => _dark ? 0xf2f3f7u : 0x191b23u;
    static uint Muted => _dark ? 0xc3c7d2u : 0x535967u;
    static uint Track => _dark ? 0x535866u : 0xd6dbe6u;
    static uint Accent => _dark ? 0xaac6ffu : 0x315cd7u;
    static uint Green => _dark ? 0x4ade80u : 0x15803du;
    static uint Red => _dark ? 0xf87171u : 0xdc2626u;
    static uint Tone(double pct) => pct >= 90 ? Red : pct >= 80 ? (_dark ? 0xfb923cu : 0xce650bu) :
        pct >= 50 ? Green : pct >= 0 ? Accent : Muted;
    static uint BandColor(int band, bool latency = false) => band switch
    {
        1 => latency ? Red : Green, 2 => Accent, 3 => latency ? Green : Red, _ => Muted
    };

    static void Add(HitKind kind, int x, int y, int w, int h, string id = "")
        => Hots.Add(new Hot(kind, Scale(x), Scale(y), Scale(x + w), Scale(y + h), id));

    public static bool TryHit(int x, int y, out HitKind kind, out string id)
    {
        foreach (var hot in Hots)
        {
            if (x < hot.Left || x >= hot.Right || y < hot.Top || y >= hot.Bottom) continue;
            kind = hot.Kind;
            id = hot.Id;
            return true;
        }
        kind = HitKind.None;
        id = "";
        return false;
    }

    public static ProgressStyle Adjust(ProgressStyle style, HitKind slider, int x)
    {
        double t = Math.Clamp((x - Scale(SliderLeft)) / (double)Scale(SliderWidth), 0, 1);
        double alpha = Math.Round(0.1 + 0.9 * t, 2);
        return slider switch
        {
            HitKind.Background => style with { Background = alpha },
            HitKind.Opacity => style with { Opacity = alpha },
            HitKind.Height => style with { HeightPx = (int)Math.Round(2 + 12 * t) },
            _ => style
        };
    }

    static int RowHeight(CardLine row, ProgressStyle style) => 80 + (row.Totals.Length > 0 ? 19 : 0)
        + (row.Profile.Length > 0 ? 19 : 0) + (style.Show && row.Context >= 0 ? style.HeightPx + 7 : 0);

    static int VisibleCount(Card card) => card.Rows.Count - (RecentFolded ? card.Header.Recent : 0);

    static int SettingsHeight(ProgressStyle style) => !SettingsOpen ? 0 : style.Show ? 146 : 80;

    static int TopBarSlots(int width) => Math.Max(1, Math.Min(6, Math.Max(1, (width - 36) / 300)));

    static int MeasureTopBar(Card card, ProgressStyle style, int width)
    {
        int height = Header + SettingsHeight(style);
        if (!style.Expanded) return height;
        int count = VisibleCount(card);
        if (card.Header.Draft.Length > 0 || count == 0) height += 34;
        if (count > 0) height += 111;
        return height + (count > TopBarSlots(width) ? 30 : 0);
    }

    static int Measure(Card card, ProgressStyle style, int width)
    {
        if (style.Layout == MonitorLayout.TopBar) return MeasureTopBar(card, style, width);
        int height = Header + SettingsHeight(style);
        if (!style.Expanded) return height;
        var head = card.Header;
        int count = VisibleCount(card);
        Offset = Math.Clamp(Offset, 0, Math.Max(0, count - PageSize));
        if (head.Draft.Length > 0 || count == 0) height += 36;
        if (head.Recent > 0 && Offset + PageSize >= card.Rows.Count - head.Recent) height += 30;
        for (int i = Offset; i < Math.Min(count, Offset + PageSize); i++) height += RowHeight(card.Rows[i], style);
        if (head.Effort.Length > 0) height += 36;
        return height + Footer;
    }

    static void Icon(string glyph, int x, int y, int side, uint color, int size = 14)
        => Text(glyph, color, x, y, side, side, size, 400, Align.Center, true);

    static void Draw(Card card, ProgressStyle style, int width)
    {
        var head = card.Header;
        _dark = head.Dark;
        Hots.Clear();
        int opacity = (int)Math.Round(style.Background * 255);
        new Span<uint>(_pixels, _width * _height).Clear();
        Box(0, 0, width, (int)Math.Round(_height * 96d / _dpi), style.Layout == MonitorLayout.TopBar ? 0 : 14,
            _dark ? 0x1c1d21u : 0xffffffu, opacity, border: style.Layout != MonitorLayout.TopBar);
        if (style.Layout == MonitorLayout.TopBar)
        {
            DrawTopBar(card, style, width);
            return;
        }
        Text("合计", Muted, 17, 0, 31, Header, 13);
        Text(head.Rate + " tok/s", Ink, 50, 0, 175, Header, 15, 700);
        Text(head.Count, Muted, 220, 0, 96, Header, 12, 400, Align.Right);
        if (SettingsOpen) Box(355, 7, 30, 30, 8, Accent, 30);
        Icon("\uE72C", 322, 7, 30, Muted, 15);
        Icon("\uE713", 355, 7, 30, SettingsOpen ? Accent : Muted, 16);
        Icon(style.Expanded ? "\uE70E" : "\uE70D", 386, 7, 30, Muted, 12);
        Add(HitKind.Reset, 322, 4, 32, 36);
        Add(HitKind.Settings, 354, 4, 32, 36);
        Add(HitKind.Fold, 386, 4, 32, 36);
        int y = Header;
        if (SettingsOpen)
        {
            DrawSettings(style, y);
            y += SettingsHeight(style);
        }
        if (!style.Expanded) return;
        int count = VisibleCount(card);
        if (head.Draft.Length > 0 || count == 0)
        {
            Box(8, y, 408, 32, 9, Accent, 20);
            Text(head.Draft.Length > 0 ? head.Draft : "等待 Codex 数据", Muted, 18, y, 388, 32);
            y += 36;
        }
        int last = Math.Min(count, Offset + PageSize);
        int recentStart = card.Rows.Count - head.Recent;
        for (int i = Offset; i <= last; i++)
        {
            if (head.Recent > 0 && i == Math.Max(Offset, recentStart))
            {
                Text("最近完成 · " + head.Recent, Muted, 18, y, 320, 30);
                Icon(RecentFolded ? "\uE70D" : "\uE70E", 382, y, 30, Muted, 11);
                Add(HitKind.Recent, 8, y, 408, 30);
                y += 30;
            }
            if (i == last) break;
            var row = card.Rows[i];
            int height = RowHeight(row, style);
            DrawRow(row, y, height, style);
            y += height;
        }
        if (head.Effort.Length > 0)
        {
            Text("思考", Muted, 18, y, 32, 36);
            Box(55, y + 4, 93, 28, 7, Accent, 26);
            Text(EffortLabel(head.Effort), Ink, 66, y, 60, 36);
            Icon("\uE70D", 119, y + 4, 28, Muted, 10);
            Text(head.EffortNote, Muted, 155, y, 251, 36, 12, 400, Align.Right);
            if (!head.Stale) Add(HitKind.Effort, 52, y, 100, 36, head.ThreadId);
            y += 36;
        }
        Box(16, y + 2, 392, 1, 0, Muted, 46);
        Icon("\uE81E", 10, y + 7, 30, Muted);
        Text(head.Provider.Length > 0 ? head.Provider : "供应商", Ink, 41, y + 1,
            count > PageSize ? 136 : 230, 42, 12, 700);
        if (!head.Stale) Add(HitKind.Provider, 10, y + 3, count > PageSize ? 174 : 260, 36, head.ThreadId);
        if (count > PageSize)
        {
            Icon("\uE76B", 191, y + 7, 28, Offset > 0 ? Accent : Track, 11);
            Text($"{Offset + 1}–{last} / {count}", Muted, 217, y + 1, 65, 42, 11, 400, Align.Center);
            Icon("\uE76C", 280, y + 7, 28, last < count ? Accent : Track, 11);
            if (Offset > 0) Add(HitKind.Previous, 191, y + 7, 28, 28);
            if (last < count) Add(HitKind.Next, 280, y + 7, 28, 28);
        }
        Text("全部对话", Accent, 320, y + 1, 63, 42, 13, 400, Align.Right);
        Icon("\uE72A", 383, y + 7, 28, Accent, 13);
        Add(HitKind.Browse, 319, y + 3, 96, 36);
    }

    static void DrawTopBar(Card card, ProgressStyle style, int width)
    {
        var head = card.Header;
        Text("合计", Muted, 17, 0, 31, Header, 13);
        Text(head.Rate + " tok/s", Ink, 50, 0, 175, Header, 15, 700);
        if (width >= 560 || head.Recent == 0)
            Text(head.Count, Muted, 226, 0, Math.Min(150, width - (head.Recent > 0 ? 464 : 328)), Header, 12);
        int right = Math.Max(420, width);
        if (head.Recent > 0)
        {
            int x = Math.Min(380, right - 236);
            Box(x, 7, 128, 30, 7, Accent, 20);
            Text("最近完成 " + head.Recent, Muted, x + 10, 7, 91, 30, 12);
            Icon(RecentFolded ? "\uE70D" : "\uE70E", x + 99, 8, 26, Muted, 11);
            Add(HitKind.Recent, x, 4, 128, 36);
        }
        Icon("\uE713", right - 94, 7, 30, SettingsOpen ? Accent : Muted, 16);
        Icon(style.Expanded ? "\uE70E" : "\uE70D", right - 62, 7, 30, Muted, 12);
        Icon("\uE72C", right - 126, 7, 30, Muted, 15);
        Add(HitKind.Reset, right - 126, 4, 32, 36);
        Add(HitKind.Settings, right - 94, 4, 30, 36);
        Add(HitKind.Fold, right - 62, 4, 30, 36);
        int y = Header;
        if (SettingsOpen)
        {
            DrawSettings(style, y);
            y += SettingsHeight(style);
        }
        if (!style.Expanded) return;
        int count = VisibleCount(card);
        Offset = Math.Clamp(Offset, 0, Math.Max(0, count - TopBarSlots(width)));
        if (head.Draft.Length > 0 || count == 0)
        {
            Box(18, y, Math.Max(200, width - 36), 30, 7, Accent, 20);
            Text(head.Draft.Length > 0 ? head.Draft : "等待 Codex 数据", Muted, 28, y, Math.Max(180, width - 56), 30);
            y += 34;
        }
        if (count > 0)
        {
            int slots = TopBarSlots(width);
            int gap = 8;
            int cellWidth = Math.Max(220, (width - 36 - gap * (slots - 1)) / slots);
            int start = Offset;
            int end = Math.Min(count, start + slots);
            int recentStart = Math.Max(0, count - card.Header.Recent);
            for (int i = start; i < end; i++)
                DrawTopRow(card.Rows[i], 18 + (i - start) * (cellWidth + gap), y, cellWidth, style, i >= recentStart);
            if (count > slots)
            {
                int footer = y + 106;
                Text($"{start + 1}–{end} / {count}", Muted, width - 190, footer, 86, 30, 12, 400, Align.Right);
                Icon("\uE76B", width - 92, footer, 30, start > 0 ? Accent : Track, 12);
                Icon("\uE76C", width - 54, footer, 30, end < count ? Accent : Track, 12);
                if (start > 0) Add(HitKind.Previous, width - 94, footer, 34, 30);
                if (end < count) Add(HitKind.Next, width - 56, footer, 34, 30);
            }
        }
    }

    static void DrawTopRow(CardLine row, int x, int y, int width, ProgressStyle style, bool recent)
    {
        Box(x, y, width, 102, 10, row.Current ? Accent : Muted, row.Current ? 24 : 12);
        int left = x + 12;
        Text(row.Current ? "当前 · " + row.Title : recent ? "最近 · " + row.Title : row.Title,
            Ink, left, y + 8, width - 24, 22, 13, 700);
        Text(row.Provider, Muted, left, y + 31, width - 24, 18, 11, 400);
        Ring(left, y + 54, row.Context, Tone(row.Context), row.AnimateRing);
        Text(row.Usage, Muted, left + 36, y + 53, Math.Max(100, width - 150), 22, 11);
        Text(row.Rate, BandColor(row.Band), x + width - 112, y + 51, 100, 20, 14, 700, Align.Right);
        if (row.Totals.Length > 0) Text(row.Totals, Muted, left, y + 78, width - 24, 17, 10);
        Add(HitKind.Row, x, y, width, 102, row.Id);
    }

    public static string EffortLabel(string effort) => effort switch
    {
        "none" => "关闭", "low" => "轻度", "high" => "高", "max" => "最大", _ => "自动"
    };

    static void DrawRow(CardLine row, int y, int height, ProgressStyle style)
    {
        if (row.Current)
        {
            Box(8, y, 408, height - 4, 10, Accent, 21);
            Box(17, y + 7, 38, 20, 6, Accent, 26);
            Text("当前", Accent, 17, y + 7, 38, 20, 11, 700, Align.Center);
        }
        int left = row.Current ? 62 : 18;
        int right = row.Provider.Length > 0 ? 244 : 406;
        Text(row.Title, Ink, left, y + 4, right - left, 26, 13, 700);
        Text(row.Provider, Muted, 251, y + 4, 155, 26, 12, 400, Align.Right);
        Ring(18, y + 37, row.Context, Tone(row.Context), row.AnimateRing);
        Text(row.Usage, Muted, 53, y + 35, 174, 32);
        var color = BandColor(row.Band);
        Chart(row.Trend, row.Mean, 235, y + 34, 78, 16, false);
        Text(row.Rate, color, 317, y + 26, 89, 19, 14, 700, Align.Right);
        Text(row.Average, color, 317, y + 44, 89, 17, 12, 400, Align.Right);
        Chart(row.FirstTokens, row.FirstTokens.Length == 0 ? 0 : row.FirstTokens.Average(), 235, y + 62, 78, 12, true);
        Text(row.Latency, Muted, 317, y + 60, 89, 18, 11, 400, Align.Right);
        int top = y + 74;
        if (row.Totals.Length > 0)
        {
            Text(row.Totals, Muted, 18, top, 388, 19);
            top += 19;
        }
        if (row.Profile.Length > 0) Text(row.Profile, Muted, 18, top, 388, 19);
        if (style.Show && row.Context >= 0)
        {
            int bar = y + height - style.HeightPx - 10;
            Box(18, bar, 388, style.HeightPx, 7, Muted, (int)(style.Opacity * 48));
            Box(18, bar, (int)Math.Round(388 * row.Context / 100), style.HeightPx, 7,
                Tone(row.Context), (int)Math.Round(style.Opacity * 255));
        }
        Add(HitKind.Row, 8, y, 408, height - 4, row.Id);
    }

    static void DrawSettings(ProgressStyle style, int y)
    {
        Box(8, y, 408, SettingsHeight(style) - 5, 10, Muted, 14);
        Slider(HitKind.Background, y + 4, "背景不透明度", style.Background.ToString("0%"), (style.Background - .1) / .9);
        Text("上下文进度条", Ink, 18, y + 37, 260, 34);
        Box(369, y + 44, 36, 20, 10, style.Show ? Accent : Track);
        Box(style.Show ? 387 : 371, y + 46, 16, 16, 8, 0xffffff);
        Add(HitKind.Show, 16, y + 37, 392, 34);
        if (!style.Show) return;
        Slider(HitKind.Opacity, y + 70, "进度条不透明度", style.Opacity.ToString("0%"), (style.Opacity - .1) / .9);
        Slider(HitKind.Height, y + 103, "进度条高度", style.HeightPx + " px", (style.HeightPx - 2) / 12d);
    }

    static void Slider(HitKind kind, int y, string label, string value, double ratio)
    {
        int length = (int)Math.Round(SliderWidth * ratio);
        Text(label, Ink, 18, y, 104, 33);
        Text(value, Ink, 356, y, 49, 33, 12, 400, Align.Right);
        Box(SliderLeft, y + 15, SliderWidth, 4, 2, Track);
        Box(SliderLeft, y + 15, length, 4, 2, Accent);
        Box(SliderLeft + length - 7, y + 10, 14, 14, 7, Accent);
        Add(kind, SliderLeft - 8, y, SliderWidth + 16, 33);
    }
}
