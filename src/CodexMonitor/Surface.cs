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

    readonly record struct RowSpan(int Top, int Bottom, string Id);

    static IntPtr _dc;
    static IntPtr _dib;
    static IntPtr _font;
    static IntPtr _maskDc;
    static IntPtr _maskDib;
    static unsafe uint* _pixels;
    static unsafe uint* _mask;
    static int _width;
    static int _height;
    static int _maskWidth;
    static int _maskHeight;
    static int _dpi = 96;
    static RowSpan[] _rows = [];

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

    public static string Hit(int y)
    {
        foreach (var row in _rows)
        {
            if (y >= row.Top && y < row.Bottom && row.Id.Length > 0) return row.Id;
        }
        return "";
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

        int nextWidth = Scale(380);
        int nextHeight = Measure(lines, style);
        width = nextWidth;
        height = nextHeight;
        Ensure(nextWidth, nextHeight);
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
        if (_font != IntPtr.Zero) DeleteObject(_font);
        if (_dib != IntPtr.Zero) DeleteObject(_dib);
        if (_dc != IntPtr.Zero) DeleteDC(_dc);
        if (_maskDib != IntPtr.Zero) DeleteObject(_maskDib);
        if (_maskDc != IntPtr.Zero) DeleteDC(_maskDc);
        _font = _dib = _dc = _maskDib = _maskDc = IntPtr.Zero;
        unsafe { _pixels = null; _mask = null; }
        _width = _height = _maskWidth = _maskHeight = 0;
        _rows = [];
    }

    static int Measure(IReadOnlyList<CardLine> lines, ProgressStyle style)
    {
        int y = Scale(6);
        foreach (var line in lines) y += RowHeight(line, style);
        return Math.Max(Scale(44), y + Scale(8));
    }

    static int RowHeight(CardLine line, ProgressStyle style)
    {
        int text = Scale(line.Header ? 32 : 22);
        if (!style.Show || line.ContextPercent < 0) return text;
        return text + Scale(style.HeightPx) + Scale(3);
    }

    static unsafe void Draw(IReadOnlyList<CardLine> lines, ProgressStyle style)
    {
        FillRound(_pixels, _width, _height, Scale(14), Premul(28, 28, 32, CardAlpha));
        var rows = new RowSpan[lines.Count];
        int y = Scale(6);
        int pad = Scale(12);
        for (int i = 0; i < lines.Count; i++)
        {
            var line = lines[i];
            int textHeight = Scale(line.Header ? 32 : 22);
            int rowHeight = RowHeight(line, style);
            DrawTextLine(line, pad, y, _width - pad * 2, textHeight);
            if (style.Show && line.ContextPercent >= 0)
            {
                int barHeight = Math.Max(1, Scale(style.HeightPx));
                DrawBar(pad, y + textHeight, _width - pad * 2, barHeight, line.ContextPercent, style.Opacity);
            }
            rows[i] = new RowSpan(y, y + rowHeight, line.Header ? "" : line.Id);
            y += rowHeight;
        }
        _rows = rows;
    }

    static unsafe void DrawTextLine(CardLine line, int x, int y, int width, int height)
    {
        if (width <= 0 || height <= 0 || line.Text.Length == 0) return;
        EnsureMask(width, height);
        if (_mask == null) return;
        for (int i = 0; i < width * height; i++) _mask[i] = 0x00FFFFFF;
        var rect = new Rect { Left = 0, Top = 0, Right = width, Bottom = height };
        SetBkMode(_maskDc, 1);
        SetTextColor(_maskDc, 0);
        SelectObject(_maskDc, _font);
        DrawText(_maskDc, line.Text, line.Text.Length, ref rect, 0x0000 | 0x0004 | 0x0020 | 0x8000 | 0x0800);
        Rgb(line.Color, out byte red, out byte green, out byte blue);
        for (int row = 0; row < height; row++)
        {
            int destY = y + row;
            if ((uint)destY >= (uint)_height) continue;
            for (int col = 0; col < width; col++)
            {
                int destX = x + col;
                if ((uint)destX >= (uint)_width) continue;
                byte sample = (byte)(_mask[row * width + col] & 0xFF);
                byte cover = (byte)(255 - sample);
                if (cover < 8) continue;
                Over(ref _pixels[destY * _width + destX], red, green, blue, cover);
            }
        }
    }

    static unsafe void DrawBar(int x, int y, int width, int height, int percent, double opacity)
    {
        if (width <= 0 || height <= 0) return;
        int fill = (int)Math.Round(width * Math.Clamp(percent, 0, 100) / 100d);
        byte barAlpha = (byte)Math.Clamp((int)Math.Round(opacity * 255), 26, 255);
        BarRgb(percent, out byte red, out byte green, out byte blue);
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

    static unsafe void Ensure(int width, int height)
    {
        if (_dib != IntPtr.Zero && _width == width && _height == height && _pixels != null) return;
        if (_dib != IntPtr.Zero) DeleteObject(_dib);
        if (_dc == IntPtr.Zero) _dc = CreateCompatibleDC(IntPtr.Zero);
        _dib = CreateBuffer(_dc, width, height, out IntPtr bits);
        SelectObject(_dc, _dib);
        _pixels = (uint*)bits;
        _width = width;
        _height = height;
    }

    static unsafe void EnsureMask(int width, int height)
    {
        if (_maskDib != IntPtr.Zero && _maskWidth >= width && _maskHeight >= height && _mask != null) return;
        if (_maskDib != IntPtr.Zero) DeleteObject(_maskDib);
        if (_maskDc == IntPtr.Zero) _maskDc = CreateCompatibleDC(IntPtr.Zero);
        _maskDib = CreateBuffer(_maskDc, width, height, out IntPtr bits);
        SelectObject(_maskDc, _maskDib);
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
    [DllImport("gdi32")] static extern IntPtr CreateCompatibleDC(IntPtr hdc);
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
