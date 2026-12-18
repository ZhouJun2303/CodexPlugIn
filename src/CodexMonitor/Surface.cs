using System.Runtime.InteropServices;

namespace CodexMonitor;

static class Surface
{
    const int CardAlpha = 204;
    const int AntialiasedQuality = 4;
    const uint BiRgb = 0;
    const uint UlwAlpha = 2;
    const byte AcSrcOver = 0;
    const byte AcSrcAlpha = 1;

    public enum HitKind { None, Row, Settings, Show, Opacity, Height }

    readonly record struct Hot(HitKind Kind, int Left, int Top, int Right, int Bottom, string Id);

    static IntPtr _dc;
    static IntPtr _dcOriginal;
    static IntPtr _dib;
    static IntPtr _font;
    static IntPtr _maskDc;
    static IntPtr _maskDcOriginal;
    static IntPtr _maskDib;
    static unsafe uint* _pixels;
    static unsafe uint* _mask;
    static int _width;
    static int _height;
    static int _maskWidth;
    static int _maskHeight;
    static int _dpi = 96;
    static Hot[] _hots = [];
    public static bool SettingsOpen { get; set; }

    public static bool AlphaSelfCheck()
    {
        const int size = 48;
        var pixels = new uint[size * size];
        FillRound(pixels, size, size, 10, Premul(28, 28, 32, CardAlpha));
        if (pixels[0] != 0) return false;
        uint center = pixels[(size / 2) * size + size / 2];
        if ((center >> 24) < 180) return false;
        Over(ref pixels[size / 2], 74, 222, 128, 92);
        uint mixed = pixels[size / 2];
        byte alpha = (byte)(mixed >> 24);
        return alpha > 40 && alpha < 250 && mixed != center;
    }

    public static bool TryHit(int x, int y, out HitKind kind, out string id, out double along)
    {
        kind = HitKind.None;
        id = "";
        along = 0;
        foreach (var hot in _hots)
        {
            if (x < hot.Left || x >= hot.Right || y < hot.Top || y >= hot.Bottom) continue;
            kind = hot.Kind;
            id = hot.Id;
            int span = Math.Max(1, hot.Right - hot.Left);
            along = Math.Clamp((x - hot.Left) / (double)span, 0, 1);
            return true;
        }
        return false;
    }

    public static int HeaderHeight => Scale(32);

    public static unsafe void Present(IntPtr hwnd, IReadOnlyList<CardLine> lines, ProgressStyle style, int dpi,
        ref int width, ref int height)
    {
        dpi = Math.Max(96, dpi);
        if (dpi != _dpi || _font == IntPtr.Zero)
        {
            _dpi = dpi;
            if (_font != IntPtr.Zero) DeleteObject(_font);
            _font = CreateFont(-Scale(15), 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, AntialiasedQuality, 0, "Segoe UI");
        }

        int nextWidth = Scale(460);
        int nextHeight = Measure(lines, style);
        width = nextWidth;
        height = nextHeight;
        if (!Ensure(nextWidth, nextHeight)) return;
        if (_pixels == null) return;
        Draw(lines, style);
        if (!GetWindowRect(hwnd, out var rect)) return;
        SetWindowPos(hwnd, IntPtr.Zero, rect.Left, rect.Top, nextWidth, nextHeight, 0x0004 | 0x0010);
        var origin = new Point { X = rect.Left, Y = rect.Top };
        var zero = new Point();
        var size = new Size { Cx = nextWidth, Cy = nextHeight };
        var blend = new BlendFunction { BlendOp = AcSrcOver, SourceConstantAlpha = 255, AlphaFormat = AcSrcAlpha };
        UpdateLayeredWindow(hwnd, IntPtr.Zero, ref origin, ref size, _dc, ref zero, 0, ref blend, UlwAlpha);
    }

    public static void Release()
    {
        if (_dc != IntPtr.Zero && _dcOriginal != IntPtr.Zero)
            SelectObject(_dc, _dcOriginal);
        if (_font != IntPtr.Zero) DeleteObject(_font);
        if (_dib != IntPtr.Zero) DeleteObject(_dib);
        if (_dc != IntPtr.Zero) DeleteDC(_dc);
        if (_maskDc != IntPtr.Zero && _maskDcOriginal != IntPtr.Zero)
            SelectObject(_maskDc, _maskDcOriginal);
        if (_maskDib != IntPtr.Zero) DeleteObject(_maskDib);
        if (_maskDc != IntPtr.Zero) DeleteDC(_maskDc);
        _font = _dib = _dc = _maskDib = _maskDc = IntPtr.Zero;
        _dcOriginal = _maskDcOriginal = IntPtr.Zero;
        unsafe
        {
            _pixels = null;
            _mask = null;
        }
        _width = _height = _maskWidth = _maskHeight = 0;
        _hots = [];
    }

    static int Measure(IReadOnlyList<CardLine> lines, ProgressStyle style)
    {
        int y = Scale(6);
        foreach (var line in lines) y += RowHeight(line, style);
        if (SettingsOpen) y += SettingsHeight();
        return Math.Max(Scale(44), y + Scale(8));
    }

    static int SettingsHeight() => Scale(22) * 3 + Scale(18) * 2 + Scale(10);

    static int RowHeight(CardLine line, ProgressStyle style)
    {
        if (line.Header || (line.Detail.Length == 0 && line.Meta.Length == 0 && line.Right.Length == 0))
            return Scale(line.Header ? 32 : 22);
        int text = Scale(18);
        if (line.Detail.Length > 0) text += Scale(16);
        if (line.Meta.Length > 0) text += Scale(16);
        if (style.Show && line.ContextPercent >= 0) text += Scale(style.HeightPx) + Scale(3);
        return text;
    }

    static unsafe void Draw(IReadOnlyList<CardLine> lines, ProgressStyle style)
    {
        FillRound(_pixels, _width, _height, Scale(14), Premul(28, 28, 32, CardAlpha));
        var hots = new List<Hot>(lines.Count + 4);
        int y = Scale(6);
        int pad = Scale(12);
        int settingsWidth = Scale(52);
        for (int i = 0; i < lines.Count; i++)
        {
            var line = lines[i];
            int rowHeight = RowHeight(line, style);
            if (line.Header || (line.Detail.Length == 0 && line.Meta.Length == 0 && line.Right.Length == 0))
            {
                int textHeight = Scale(line.Header ? 32 : 22);
                int textRight = line.Header ? _width - pad - settingsWidth : _width - pad;
                DrawTextLine(line.Text, line.Color, pad, y, Math.Max(1, textRight - pad), textHeight);
                if (line.Header)
                {
                    DrawTextLine(SettingsOpen ? "关闭" : "设置", 0x00F1ECEC, _width - pad - settingsWidth, y, settingsWidth, textHeight);
                    hots.Add(new Hot(HitKind.Settings, _width - pad - settingsWidth, y, _width - pad, y + textHeight, ""));
                }
            }
            else
            {
                int lineH = Scale(18);
                int rateW = Scale(72);
                int sparkW = line.Trend is { Length: > 1 } ? Scale(64) : 0;
                int titleW = Math.Max(1, _width - pad * 2 - rateW - sparkW - Scale(8));
                DrawTextLine(line.Text, 0x00F1ECEC, pad, y, titleW, lineH);
                if (sparkW > 0) DrawSpark(line.Trend!, pad + titleW, y + Scale(2), sparkW, lineH - Scale(4), line.Color);
                DrawTextLine(line.Right, line.Color, _width - pad - rateW, y, rateW, lineH, right: true);
                int subY = y + lineH;
                if (line.Detail.Length > 0)
                {
                    DrawTextLine(line.Detail, 0x00A39A9A, pad, subY, _width - pad * 2, Scale(16));
                    subY += Scale(16);
                }
                if (line.Meta.Length > 0)
                    DrawTextLine(line.Meta, 0x00A39A9A, pad, subY, _width - pad * 2, Scale(16));
                if (line.Id.Length > 0)
                    hots.Add(new Hot(HitKind.Row, pad, y, _width - pad, y + rowHeight, line.Id));
                if (style.Show && line.ContextPercent >= 0)
                {
                    int barHeight = Math.Max(1, Scale(style.HeightPx));
                    DrawBar(pad, y + rowHeight - barHeight, _width - pad * 2, barHeight, line.ContextPercent, style.Opacity, 174, 198, 255, false);
                }
            }
            y += rowHeight;
        }
        if (SettingsOpen) DrawSettings(style, pad, y, hots);
        _hots = hots.ToArray();
    }

    static void DrawSettings(ProgressStyle style, int pad, int y, List<Hot> hots)
    {
        int row = Scale(22);
        int track = Scale(18);
        int width = _width - pad * 2;
        string toggle = style.Show ? "半透明进度条  开" : "半透明进度条  关";
        DrawTextLine(toggle, 0x00F1ECEC, pad, y, width, row);
        hots.Add(new Hot(HitKind.Show, pad, y, pad + width, y + row, ""));
        y += row;
        int opacityPct = (int)Math.Round(style.Opacity * 100);
        DrawTextLine("不透明度 " + opacityPct + "%", 0x00A39A9A, pad, y, width, row);
        y += row;
        DrawBar(pad, y, width, track, (int)Math.Round((style.Opacity - 0.1) / 0.9 * 100), 0.9, 174, 198, 255, true);
        hots.Add(new Hot(HitKind.Opacity, pad, y - Scale(4), pad + width, y + track + Scale(4), ""));
        y += track + Scale(10);
        DrawTextLine("高度 " + style.HeightPx + " px", 0x00A39A9A, pad, y, width, row);
        y += row;
        DrawBar(pad, y, width, track, (int)Math.Round((style.HeightPx - 2) / 12d * 100), 0.9, 174, 198, 255, true);
        hots.Add(new Hot(HitKind.Height, pad, y - Scale(4), pad + width, y + track + Scale(4), ""));
    }

    static unsafe void DrawSpark(double[] values, int x, int y, int width, int height, uint color)
    {
        if (values.Length < 2 || width < 4 || height < 4) return;
        double peak = 0.01;
        foreach (var value in values) if (value > peak) peak = value;
        Rgb(color, out byte red, out byte green, out byte blue);
        for (int i = 1; i < values.Length; i++)
        {
            int x0 = x + (i - 1) * (width - 1) / (values.Length - 1);
            int x1 = x + i * (width - 1) / (values.Length - 1);
            int y0 = y + height - 1 - (int)Math.Round(height * Math.Clamp(values[i - 1], 0, peak) / peak);
            int y1 = y + height - 1 - (int)Math.Round(height * Math.Clamp(values[i], 0, peak) / peak);
            DrawSegment(x0, y0, x1, y1, red, green, blue);
        }
    }

    static unsafe void DrawSegment(int x0, int y0, int x1, int y1, byte red, byte green, byte blue)
    {
        int steps = Math.Max(Math.Abs(x1 - x0), Math.Abs(y1 - y0));
        if (steps == 0) steps = 1;
        for (int i = 0; i <= steps; i++)
        {
            int x = x0 + (x1 - x0) * i / steps;
            int y = y0 + (y1 - y0) * i / steps;
            if ((uint)x >= (uint)_width || (uint)y >= (uint)_height) continue;
            Over(ref _pixels[y * _width + x], red, green, blue, 220);
        }
    }

    static unsafe void DrawTextLine(string text, uint color, int x, int y, int width, int height, bool right = false)
    {
        if (width <= 0 || height <= 0 || text.Length == 0) return;
        EnsureMask(width, height);
        if (_mask == null || _maskDc == IntPtr.Zero) return;
        var white = CreateSolidBrush(0x00FFFFFF);
        var fill = new Rect { Left = 0, Top = 0, Right = width, Bottom = height };
        FillRect(_maskDc, ref fill, white);
        DeleteObject(white);
        SetBkMode(_maskDc, 2);
        SetBkColor(_maskDc, 0x00FFFFFF);
        SetTextColor(_maskDc, 0);
        IntPtr previousFont = SelectObject(_maskDc, _font);
        uint align = right ? 0x0002u : 0x0000u;
        DrawText(_maskDc, text, text.Length, ref fill, align | 0x0004 | 0x0020 | 0x8000 | 0x0800);
        if (previousFont != IntPtr.Zero) SelectObject(_maskDc, previousFont);
        Rgb(color, out byte red, out byte green, out byte blue);
        for (int row = 0; row < height; row++)
        {
            int destY = y + row;
            if ((uint)destY >= (uint)_height) continue;
            for (int col = 0; col < width; col++)
            {
                int destX = x + col;
                if ((uint)destX >= (uint)_width) continue;
                uint sample = _mask[row * _maskWidth + col];
                int gray = ((int)(sample & 0xFF) + (int)((sample >> 8) & 0xFF) + (int)((sample >> 16) & 0xFF)) / 3;
                int cover = 255 - gray;
                if (cover < 4) continue;
                Over(ref _pixels[destY * _width + destX], red, green, blue, (byte)cover);
            }
        }
    }

    static unsafe void DrawBar(int x, int y, int width, int height, int percent, double opacity,
        byte red, byte green, byte blue, bool trackOnly)
    {
        if (width <= 0 || height <= 0) return;
        int fill = (int)Math.Round(width * Math.Clamp(percent, 0, 100) / 100d);
        byte barAlpha = (byte)Math.Clamp((int)Math.Round(opacity * 255), 26, 255);
        if (!trackOnly) BarRgb(percent, out red, out green, out blue);
        int radius = Math.Max(1, height / 2);
        for (int row = 0; row < height; row++)
        {
            int destY = y + row;
            if ((uint)destY >= (uint)_height) continue;
            for (int col = 0; col < width; col++)
            {
                if (!Inside(col, row, width, height, radius)) continue;
                int destX = x + col;
                if ((uint)destX >= (uint)_width) continue;
                ref uint pixel = ref _pixels[destY * _width + destX];
                Over(ref pixel, 38, 49, 62, 41);
                if (col < fill) Over(ref pixel, red, green, blue, barAlpha);
            }
        }
    }

    static unsafe bool Ensure(int width, int height)
    {
        width = Math.Max(1, width);
        height = Math.Max(1, height);
        if (_dib != IntPtr.Zero && _width == width && _height == height && _pixels != null) return true;
        if (_dc == IntPtr.Zero) _dc = CreateCompatibleDC(IntPtr.Zero);
        if (_dc == IntPtr.Zero) return false;
        IntPtr next = CreateBuffer(_dc, width, height, out IntPtr bits);
        if (next == IntPtr.Zero) return false;
        IntPtr previous = SelectObject(_dc, next);
        if (previous == IntPtr.Zero)
        {
            DeleteObject(next);
            return false;
        }
        if (_dcOriginal == IntPtr.Zero) _dcOriginal = previous;
        IntPtr old = _dib;
        _dib = next;
        if (old != IntPtr.Zero) DeleteObject(old);
        _pixels = (uint*)bits;
        _width = width;
        _height = height;
        return true;
    }

    static unsafe void EnsureMask(int width, int height)
    {
        width = Math.Max(1, width);
        height = Math.Max(1, height);
        if (_maskDib != IntPtr.Zero && _maskWidth >= width && _maskHeight >= height && _mask != null && _maskDc != IntPtr.Zero)
            return;
        if (_maskDc == IntPtr.Zero)
        {
            IntPtr screen = GetDC(IntPtr.Zero);
            _maskDc = CreateCompatibleDC(screen);
            ReleaseDC(IntPtr.Zero, screen);
        }
        if (_maskDc == IntPtr.Zero) return;
        IntPtr next = CreateBuffer(_maskDc, width, height, out IntPtr bits);
        if (next == IntPtr.Zero) return;
        IntPtr previous = SelectObject(_maskDc, next);
        if (previous == IntPtr.Zero)
        {
            DeleteObject(next);
            return;
        }
        if (_maskDcOriginal == IntPtr.Zero) _maskDcOriginal = previous;
        IntPtr old = _maskDib;
        _maskDib = next;
        if (old != IntPtr.Zero) DeleteObject(old);
        _mask = (uint*)bits;
        _maskWidth = width;
        _maskHeight = height;
    }

    static IntPtr CreateBuffer(IntPtr dc, int width, int height, out IntPtr bits)
    {
        var info = new BitmapInfo();
        info.Header.Size = 40;
        info.Header.Width = width;
        info.Header.Height = -height;
        info.Header.Planes = 1;
        info.Header.BitCount = 32;
        info.Header.Compression = BiRgb;
        return CreateDIBSection(dc, ref info, 0, out bits, IntPtr.Zero, 0);
    }

    static void FillRound(uint[] pixels, int width, int height, int radius, uint color)
    {
        for (int y = 0; y < height; y++)
        for (int x = 0; x < width; x++)
            pixels[y * width + x] = Inside(x, y, width, height, radius) ? color : 0;
    }

    static unsafe void FillRound(uint* pixels, int width, int height, int radius, uint color)
    {
        for (int y = 0; y < height; y++)
        for (int x = 0; x < width; x++)
            pixels[y * width + x] = Inside(x, y, width, height, radius) ? color : 0;
    }

    public static bool InsideCard(int x, int y)
        => _width > 0 && _height > 0 && Inside(x, y, _width, _height, Scale(14));

    static bool Inside(int x, int y, int width, int height, int radius)
    {
        if ((uint)x >= (uint)width || (uint)y >= (uint)height) return false;
        int left = x < radius ? radius : x >= width - radius ? width - radius - 1 : x;
        int top = y < radius ? radius : y >= height - radius ? height - radius - 1 : y;
        if (left == x && top == y) return true;
        int dx = x - left;
        int dy = y - top;
        return dx * dx + dy * dy <= radius * radius;
    }

    static uint Premul(byte red, byte green, byte blue, int alpha)
    {
        byte a = (byte)Math.Clamp(alpha, 0, 255);
        return (uint)((blue * a / 255) | ((green * a / 255) << 8) | ((red * a / 255) << 16) | (a << 24));
    }

    static void Over(ref uint pixel, byte red, byte green, byte blue, byte alpha)
    {
        if (alpha == 0) return;
        uint dst = pixel;
        int inv = 255 - alpha;
        byte nb = (byte)((blue * alpha + (dst & 0xFF) * inv) / 255);
        byte ng = (byte)((green * alpha + ((dst >> 8) & 0xFF) * inv) / 255);
        byte nr = (byte)((red * alpha + ((dst >> 16) & 0xFF) * inv) / 255);
        byte na = (byte)(alpha + ((dst >> 24) & 0xFF) * inv / 255);
        pixel = (uint)(nb | (ng << 8) | (nr << 16) | (na << 24));
    }

    static void Rgb(uint colorref, out byte red, out byte green, out byte blue)
    {
        red = (byte)(colorref & 0xFF);
        green = (byte)((colorref >> 8) & 0xFF);
        blue = (byte)((colorref >> 16) & 0xFF);
    }

    static void BarRgb(int percent, out byte red, out byte green, out byte blue)
    {
        if (percent >= 90) { red = 248; green = 113; blue = 113; }
        else if (percent >= 80) { red = 251; green = 146; blue = 60; }
        else if (percent >= 50) { red = 74; green = 222; blue = 128; }
        else { red = 174; green = 198; blue = 255; }
    }

    static int Scale(int value) => Math.Max(1, value * _dpi / 96);

    [StructLayout(LayoutKind.Sequential)]
    struct Point { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct Size { public int Cx, Cy; }

    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct BlendFunction
    {
        public byte BlendOp;
        public byte BlendFlags;
        public byte SourceConstantAlpha;
        public byte AlphaFormat;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BitmapInfo
    {
        public BitmapHeader Header;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BitmapHeader
    {
        public uint Size;
        public int Width;
        public int Height;
        public ushort Planes;
        public ushort BitCount;
        public uint Compression;
        public uint SizeImage;
        public int XPelsPerMeter;
        public int YPelsPerMeter;
        public uint ClrUsed;
        public uint ClrImportant;
    }

    [DllImport("user32")] static extern bool UpdateLayeredWindow(
        IntPtr hwnd, IntPtr hdcDst, ref Point origin, ref Size size, IntPtr hdcSrc, ref Point source,
        uint colorKey, ref BlendFunction blend, uint flags);
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32")] static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32")] static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
    [DllImport("user32")] static extern int FillRect(IntPtr hdc, ref Rect rect, IntPtr brush);
    [DllImport("gdi32")] static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32")] static extern IntPtr CreateSolidBrush(uint color);
    [DllImport("gdi32")] static extern uint SetBkColor(IntPtr hdc, uint color);
    [DllImport("gdi32")] static extern IntPtr CreateDIBSection(IntPtr hdc, ref BitmapInfo info, uint usage, out IntPtr bits, IntPtr section, uint offset);
    [DllImport("gdi32")] static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
    [DllImport("gdi32")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32")] static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32", CharSet = CharSet.Unicode)] static extern IntPtr CreateFont(
        int height, int width, int escapement, int orientation, int weight,
        uint italic, uint underline, uint strike, uint charset, uint outPrecision,
        uint clipPrecision, uint quality, uint pitch, string face);
    [DllImport("gdi32")] static extern uint SetTextColor(IntPtr hdc, uint color);
    [DllImport("gdi32")] static extern int SetBkMode(IntPtr hdc, int mode);
    [DllImport("user32", CharSet = CharSet.Unicode, EntryPoint = "DrawTextW")]
    static extern int DrawText(IntPtr hdc, string text, int count, ref Rect rect, uint format);
}
