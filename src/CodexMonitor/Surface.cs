using System.Runtime.InteropServices;

namespace CodexMonitor;

static unsafe partial class Surface
{
    const uint BiRgb = 0;
    const uint UlwAlpha = 2;
    const byte AcSrcAlpha = 1;
    static IntPtr _dc, _dib, _maskDc, _maskDib;
    static uint* _pixels, _mask;
    static int _width, _height, _maskWidth, _dpi = 96;
    static readonly Dictionary<(int Size, int Weight, bool Icon), IntPtr> Fonts = [];
    // Only the visible arcs change between snapshots. Keep the original background
    // for antialiased pixels so successive frames never accumulate opacity.
    readonly record struct RingPixel(int Index, uint Background, uint Tone, byte Alpha, double? Fraction);
    static readonly List<RingPixel> RingPixels = [];
    public static bool HasAnimatedRings => RingPixels.Count != 0;

    public static void Present(IntPtr hwnd, Card card, ProgressStyle style, int dpi,
        ref int width, ref int height, double elapsedMs = 0, int availableWidth = 0)
    {
        RingPixels.Clear();
        if (dpi != _dpi)
        {
            ReleaseBuffers();
            _dpi = Math.Max(96, dpi);
        }
        int logicalWidth = style.Layout == MonitorLayout.TopBar
            ? Math.Max(CardWidth, availableWidth > 0 ? availableWidth * 96 / Math.Max(96, _dpi) : CardWidth)
            : CardWidth;
        width = Scale(logicalWidth);
        height = Scale(Measure(card, style, logicalWidth));
        if (!Ensure(width, height)) return;
        Draw(card, style, logicalWidth);
        PaintRings(elapsedMs);
        PresentBuffer(hwnd);
    }

    static void PresentBuffer(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return;
        var zero = new Point();
        var size = new Size { Cx = _width, Cy = _height };
        var blend = new BlendFunction { SourceConstantAlpha = 255, AlphaFormat = AcSrcAlpha };
        // A null destination keeps the window at its current position during drags.
        UpdateLayeredWindow(hwnd, IntPtr.Zero, IntPtr.Zero, ref size, _dc, ref zero, 0, ref blend, UlwAlpha);
    }

    public static void Release()
    {
        ReleaseBuffers();
        Hots.Clear();
        SettingsOpen = RecentFolded = false;
        Offset = 0;
    }

    static void ReleaseBuffers()
    {
        RingPixels.Clear();
        // A selected bitmap or font cannot be deleted until it is detached.
        if (_dc != IntPtr.Zero) DeleteDC(_dc);
        if (_maskDc != IntPtr.Zero) DeleteDC(_maskDc);
        if (_dib != IntPtr.Zero) DeleteObject(_dib);
        if (_maskDib != IntPtr.Zero) DeleteObject(_maskDib);
        foreach (var font in Fonts.Values) DeleteObject(font);
        Fonts.Clear();
        _dib = _dc = _maskDib = _maskDc = IntPtr.Zero;
        _pixels = _mask = null;
        _width = _height = _maskWidth = 0;
    }

    static bool Ensure(int width, int height)
    {
        if (_pixels != null && _width == width && _height == height) return true;
        if (_dc == IntPtr.Zero) _dc = CreateCompatibleDC(IntPtr.Zero);
        if (_maskDc == IntPtr.Zero) _maskDc = CreateCompatibleDC(IntPtr.Zero);
        if (_dc == IntPtr.Zero || _maskDc == IntPtr.Zero) return false;
        if (_maskDib == IntPtr.Zero || _maskWidth != width)
        {
            if (_maskDib != IntPtr.Zero)
            {
                DeleteDC(_maskDc);
                _maskDc = CreateCompatibleDC(IntPtr.Zero);
                DeleteObject(_maskDib);
                _maskDib = IntPtr.Zero;
            }
            _maskDib = CreateBuffer(_maskDc, width, Scale(44), out var mask);
            if (_maskDib == IntPtr.Zero) return false;
            SelectObject(_maskDc, _maskDib);
            _mask = (uint*)mask;
            _maskWidth = width;
            SetBkMode(_maskDc, 2);
            SetTextColor(_maskDc, 0);
        }
        var next = CreateBuffer(_dc, width, height, out var bits);
        if (next == IntPtr.Zero) return false;
        SelectObject(_dc, next);
        if (_dib != IntPtr.Zero) DeleteObject(_dib);
        _dib = next;
        _pixels = (uint*)bits;
        _width = width;
        _height = height;
        return true;
    }

    enum Align { Left, Center, Right }

    // GDI draws into a reusable top-down DIB. Only glyph coverage is composited
    // onto the layered window, so background opacity never dims the text.
    static void Text(string text, uint color, int x, int y, int width, int height,
        int size = 12, int weight = 400, Align align = Align.Left, bool icon = false)
    {
        if (text.Length == 0 || width <= 0) return;
        if (!Fonts.TryGetValue((size, weight, icon), out var font))
        {
            font = CreateFont(-Scale(size), 0, 0, 0, weight, 0, 0, 0, 1, 0, 0, 5, 0,
                icon ? "Segoe MDL2 Assets" : "Microsoft YaHei UI");
            Fonts[(size, weight, icon)] = font;
        }
        int w = Math.Min(Scale(width), _width), h = Math.Min(Scale(height), Scale(44));
        var rect = new Rect { Right = w, Bottom = h };
        SelectObject(_maskDc, font);
        FillRect(_maskDc, ref rect, GetStockObject(0));
        DrawText(_maskDc, text, text.Length, ref rect, (uint)align | 0x0004 | 0x0020 | 0x8000 | 0x0800);
        GdiFlush();
        int left = Scale(x), top = Scale(y);
        if (align == Align.Center)
        {
            // Center the ink of digits and icons, independent of font ascenders.
            int minX = w, minY = h, maxX = -1, maxY = -1;
            for (int j = 0; j < h; j++)
            for (int i = 0; i < w; i++)
            {
                if ((_mask[j * _width + i] & 0xff00) > 0xc000) continue;
                minX = Math.Min(minX, i); maxX = Math.Max(maxX, i);
                minY = Math.Min(minY, j); maxY = Math.Max(maxY, j);
            }
            left += (w - 1 - minX - maxX) / 2;
            top += (h - 1 - minY - maxY) / 2;
        }
        for (int j = 0; j < h; j++)
        {
            if ((uint)(top + j) >= (uint)_height) continue;
            for (int i = 0; i < w; i++)
            {
                uint sample = _mask[j * _width + i] & 0xffffff;
                if (sample == 0xffffff || (uint)(left + i) >= (uint)_width) continue;
                int gray = (int)((sample & 255) + ((sample >> 8) & 255) + (sample >> 16)) / 3;
                Blend(left + i, top + j, color, 255 - gray);
            }
        }
    }

    static void Blend(int x, int y, uint rgb, int alpha)
    {
        if ((uint)x >= (uint)_width || (uint)y >= (uint)_height || alpha <= 0) return;
        ref uint pixel = ref _pixels[y * _width + x];
        pixel = Over(pixel, rgb, alpha);
    }

    static void Box(int x, int y, int width, int height, int radius, uint rgb, int alpha = 255, bool border = false)
    {
        int left = Scale(x), top = Scale(y), w = Scale(width), h = Scale(height);
        int r = Math.Min(Scale(radius), Math.Min(w, h) / 2);
        for (int j = 0; j < h; j++)
        for (int i = 0; i < w; i++)
        {
            int coverage = alpha;
            int dx = r - Math.Min(i, w - i - 1), dy = r - Math.Min(j, h - j - 1);
            if (dx > 0 && dy > 0)
                coverage = (int)(alpha * Math.Clamp(r + 0.5 - Math.Sqrt((dx - 0.5) * (dx - 0.5) + (dy - 0.5) * (dy - 0.5)), 0, 1));
            bool edge = border && (dx >= r || dy >= r ||
                (dx > 0 && dy > 0 && dx * dx + dy * dy >= r * r));
            Blend(left + i, top + j, edge ? Track : rgb, coverage);
        }
    }

    static void Ring(int x, int y, double percent, uint tone, bool animate)
    {
        int left = Scale(x), top = Scale(y), d = Scale(28);
        double radius = d / 2d - Scale(2);
        double thickness = d / 24d;
        for (int j = 0; j < d; j++)
        for (int i = 0; i < d; i++)
        {
            double dx = i + 0.5 - d / 2d, dy = j + 0.5 - d / 2d;
            double coverage = thickness + 0.5 - Math.Abs(Math.Sqrt(dx * dx + dy * dy) - radius);
            if (coverage <= 0 || (uint)(left + i) >= (uint)_width || (uint)(top + j) >= (uint)_height) continue;
            double angle = Math.Atan2(dx, -dy) / Math.Tau;
            if (angle < 0) angle++;
            if (percent < 0 && (int)(angle * 12) % 2 != 0) continue;
            bool filled = angle * 100 < percent;
            byte alpha = (byte)(255 * Math.Min(coverage, 1));
            // A displayed 0% can still have a subpixel arc. Keep the track pulsing.
            if (animate && (filled || percent < 1))
            {
                int index = (top + j) * _width + left + i;
                RingPixels.Add(new(index, _pixels[index], tone, alpha, filled ? angle * 100 / percent : null));
            }
            else Blend(left + i, top + j, filled ? tone : Track, alpha);
        }
        Text(percent < 0 ? "—" : Math.Floor(percent).ToString("0"), tone, x, y, 28, 28,
            percent >= 100 ? 10 : 11, 700, Align.Center);
    }

    public static void AnimateRings(IntPtr hwnd, double elapsedMs)
    {
        if (PaintRings(elapsedMs)) PresentBuffer(hwnd);
    }

    static bool PaintRings(double elapsedMs)
    {
        if (!HasAnimatedRings) return false;
        // Match the HUD's 1.6 s cycle, holding the actual usage for the last 18%.
        double phase = elapsedMs % 1600 / 1600;
        double fill = .5 - .5 * Math.Cos(Math.PI * Math.Min(1, phase / .82));
        double pulse = .5 - .5 * Math.Cos(Math.Tau * phase);
        uint waitTone = Over(Track, Accent, (byte)(255 * pulse)) & 0xffffff;
        bool changed = false;
        foreach (var p in RingPixels)
        {
            uint next = p.Fraction is double fraction
                ? Over(p.Background, fraction < fill ? p.Tone : Track, p.Alpha)
                : Over(p.Background, waitTone, (byte)(p.Alpha * (.45 + .55 * pulse)));
            if (_pixels[p.Index] == next) continue;
            _pixels[p.Index] = next;
            changed = true;
        }
        return changed;
    }

    static void Chart(double[] points, double mean, int x, int y, int width, int height, bool latency)
    {
        if (points.Length == 0 && mean <= 0) return;
        double peak = Math.Max(0.01, mean * 1.25);
        foreach (var value in points) peak = Math.Max(peak, value);
        int left = Scale(x), w = Scale(width), h = Scale(height);
        double Y(double v) => Scale(y) + (h - 1) * (1 - v / peak);
        if (mean > 0)
            for (int i = 0; i < w; i++)
                if (i % Scale(5) < Scale(2)) Blend(left + i, (int)Y(mean), Muted, 155);
        if (points.Length == 0) return;
        int segments = points.Length - 1;
        int start = segments == 0 ? w - 1 : 0;
        int lastY = 0;
        uint color = Muted;
        for (int i = start; i < w; i++)
        {
            double t = (double)i * segments / (w - 1);
            int a = (int)t;
            double v = points[a] + (points[Math.Min(a + 1, segments)] - points[a]) * (t - a);
            color = BandColor(Card.Band(v, mean), latency);
            double py = Y(v);
            int iy = (int)py;
            if (i > start)
                for (int j = Math.Min(iy, lastY) + 1; j < Math.Max(iy, lastY); j++) Blend(left + i, j, color, 230);
            Blend(left + i, iy, color, (int)(255 * Math.Min(1, 1.2 - (py - iy))));
            Blend(left + i, iy + 1, color, (int)(255 * Math.Min(1, 0.2 + (py - iy))));
            lastY = iy;
        }
        Box(x + width - 2, (int)Math.Round(lastY * 96d / _dpi) - 2, 4, 4, 2, color);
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

    static uint Over(uint dst, uint rgb, int alpha)
    {
        if (alpha >= 255) return 0xff000000 | rgb;
        if (alpha <= 0) return dst;
        byte red = (byte)(rgb >> 16), green = (byte)(rgb >> 8), blue = (byte)rgb;
        int inv = 255 - alpha;
        byte nb = (byte)((blue * alpha + (dst & 0xFF) * inv) / 255);
        byte ng = (byte)((green * alpha + ((dst >> 8) & 0xFF) * inv) / 255);
        byte nr = (byte)((red * alpha + ((dst >> 16) & 0xFF) * inv) / 255);
        byte na = (byte)(alpha + ((dst >> 24) & 0xFF) * inv / 255);
        return (uint)(nb | (ng << 8) | (nr << 16) | (na << 24));
    }

    static int Scale(int value) => (value * _dpi + 48) / 96;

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
        IntPtr hwnd, IntPtr hdcDst, IntPtr origin, ref Size size, IntPtr hdcSrc, ref Point source,
        uint colorKey, ref BlendFunction blend, uint flags);
    [DllImport("user32")] static extern int FillRect(IntPtr hdc, ref Rect rect, IntPtr brush);
    [DllImport("gdi32")] static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32")] static extern IntPtr CreateDIBSection(IntPtr hdc, ref BitmapInfo info, uint usage, out IntPtr bits, IntPtr section, uint offset);
    [DllImport("gdi32")] static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
    [DllImport("gdi32")] static extern bool GdiFlush();
    [DllImport("gdi32")] static extern IntPtr GetStockObject(int obj);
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
