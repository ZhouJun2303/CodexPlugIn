using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;

namespace CodexMonitor;

static class Program
{
    const uint StillActive = 259;
    const uint ProcessQueryLimited = 0x1000;
    const uint WmDestroy = 0x0002;
    const uint WmPaint = 0x000F;
    const uint WmErase = 0x0014;
    const uint WmTimer = 0x0113;
    const uint WmApp = 0x8000;
    const uint WmDataReady = WmApp + 1;
    const uint WmLButtonDown = 0x0201;
    const uint WmDpiChanged = 0x02E0;
    const uint WmExitSizeMove = 0x0232;
    const uint WmNcLButtonDown = 0x00A1;
    const int HtCaption = 2;
    const uint WsPopup = 0x80000000;
    const uint WsExTopmost = 0x00000008;
    const uint WsExToolWindow = 0x00000080;
    const uint WsExLayered = 0x00080000;
    const uint WsExNoRedirection = 0x00200000;
    const uint WmNcHitTest = 0x0084;
    const uint WmLButtonUp = 0x0202;
    const int HtTransparent = -1;
    const int HtClient = 1;
    const uint SwpNoMove = 0x0002;
    const uint SwpNoSize = 0x0001;
    const uint SwpNoZOrder = 0x0004;
    const uint SwpNoActivate = 0x0010;
    const int SwShowNoActivate = 4;
    static readonly IntPtr HwndTopmost = new(-1);
    const uint SrcCopy = 0x00CC0020;
    const uint DtLeft = 0x0000;
    const uint DtVCenter = 0x0004;
    const uint DtSingleLine = 0x0020;
    const uint DtEndEllipsis = 0x8000;
    const uint DtNoPrefix = 0x0800;
    const int DefaultCharset = 1;
    const int ClearTypeQuality = 5;
    const int FwNormal = 400;
    const int MonitorDefaultToNearest = 2;

    const int BaseWidth = 460;
    const int HeaderHeight = 36;
    const int RowHeight = 24;
    const int Pad = 12;

    static readonly object Gate = new();
    static IntPtr _hwnd;
    static IntPtr _focus = IntPtr.Zero;
    static int _focusArea;
    static int _dpi = 96;
    static IntPtr _parentHandle = IntPtr.Zero;
    static int _parentPid;
    static string _dataDir = "";
    static SnapshotFile? _snapshot;
    static SnapshotFile? _stagedSnapshot;
    static bool _hasStagedSnapshot;
    static ProgressStyle _stagedStyle = ProgressStyle.Default;
    static bool _hasStagedStyle;
    static bool _controlExit;
    static long _snapStamp = -1;
    static long _prefStamp = -1;
    static int _readInFlight;
    static bool _stale;
    static ProgressStyle _style = ProgressStyle.Default;
    static string _visual = "";
    static List<CardLine> _lines = [];
    static long _lastHeartbeat;
    static bool _released;
    static int _width = BaseWidth;
    static int _height = HeaderHeight + RowHeight + Pad;

    static int Main(string[] args)
    {
        if (Has(args, "--self-test")) return Card.SelfTest();
        if (!TryParent(args, out _parentPid)) return 2;
        _parentHandle = OpenProcess(ProcessQueryLimited, false, (uint)_parentPid);
        if (_parentHandle == IntPtr.Zero || !ParentAlive()) return 2;
        _dataDir = ArgValue(args, "--data");
        if (string.IsNullOrWhiteSpace(_dataDir)) _dataDir = DataFiles.DefaultDirectory();

        using var mutex = new Mutex(true, @"Local\CodexMonitor.Single", out bool created);
        if (!created)
        {
            CloseHandle(_parentHandle);
            _parentHandle = IntPtr.Zero;
            return 0;
        }

        try
        {
            SetProcessDpiAwarenessContext(new IntPtr(-4));
            _dpi = 96;
            if (!CreateCardWindow()) return 3;
            PlaceInitial();
            ShowWindow(_hwnd, SwShowNoActivate);
            DataFiles.WriteControl(DataFiles.ControlPath(_dataDir), "external", Environment.ProcessId);
            Refresh(force: true);
            _lastHeartbeat = Environment.TickCount64;
            SetTimer(_hwnd, 1, 500, IntPtr.Zero);
            SetTimer(_hwnd, 2, 1000, IntPtr.Zero);

            while (GetMessage(out var message, IntPtr.Zero, 0, 0) > 0)
            {
                TranslateMessage(ref message);
                DispatchMessage(ref message);
            }
            return 0;
        }
        finally
        {
            if (_parentHandle != IntPtr.Zero)
            {
                CloseHandle(_parentHandle);
                _parentHandle = IntPtr.Zero;
            }
            Release("codex");
            try { mutex.ReleaseMutex(); } catch (ApplicationException) { /* not owned */ }
        }
    }

    static bool Has(string[] args, string name)
        => args.Any(arg => arg.Equals(name, StringComparison.OrdinalIgnoreCase));

    static string ArgValue(string[] args, string name)
    {
        for (int i = 0; i < args.Length - 1; i++)
            if (args[i].Equals(name, StringComparison.OrdinalIgnoreCase)) return args[i + 1];
        return "";
    }

    static bool TryParent(string[] args, out int pid)
    {
        pid = 0;
        string text = ArgValue(args, "--parent");
        return int.TryParse(text, out pid) && pid > 0;
    }

    static bool ParentAlive()
    {
        if (_parentHandle == IntPtr.Zero) return false;
        try
        {
            return GetExitCodeProcess(_parentHandle, out uint code) && code == StillActive;
        }
        catch (Exception) { return false; }
    }

    static unsafe bool CreateCardWindow()
    {
        var wc = new WndClassEx
        {
            cbSize = (uint)Marshal.SizeOf<WndClassEx>(),
            lpfnWndProc = (IntPtr)(delegate* unmanaged[Stdcall]<IntPtr, uint, IntPtr, IntPtr, IntPtr>)&WndProc,
            hInstance = GetModuleHandle(null),
            hCursor = LoadCursor(IntPtr.Zero, new IntPtr(32512)),
            lpszClassName = "CodexMonitorCard",
        };
        if (RegisterClassEx(ref wc) == 0) return false;
        _width = Scale(BaseWidth);
        _height = Scale(HeaderHeight + RowHeight + Pad);
        _hwnd = CreateWindowEx(WsExTopmost | WsExToolWindow | WsExLayered, wc.lpszClassName, "Codex",
            WsPopup, 80, 80, _width, _height, IntPtr.Zero, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
        return _hwnd != IntPtr.Zero;
    }

    static void PlaceInitial()
    {
        _dpi = Math.Max(96, (int)GetDpiForWindow(_hwnd));
        _width = Scale(BaseWidth);
        _height = Scale(HeaderHeight + RowHeight + Pad);
        if (DataFiles.TryReadPosition(DataFiles.PreferencesPath(_dataDir), out int left, out int top))
            SetWindowPos(_hwnd, HwndTopmost, left, top, _width, _height, SwpNoActivate);
        else
        {
            var work = WorkArea(_hwnd);
            int x = Math.Max(work.Left, work.Right - _width - Scale(20));
            int y = work.Top + Scale(24);
            SetWindowPos(_hwnd, HwndTopmost, x, y, _width, _height, SwpNoActivate);
        }
        Clamp();
    }

    static void Refresh(bool force, bool schedule = true)
    {
        if (schedule) QueueRead();
        long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        bool stale = _snapshot == null || _snapshot.UpdatedAt <= 0 || now - _snapshot.UpdatedAt > 5000;
        int dpi = (int)GetDpiForWindow(_hwnd);
        if (dpi >= 96 && dpi != _dpi)
        {
            _dpi = dpi;
            force = true;
        }
        _stale = stale;
        var lines = Card.Compose(_snapshot, now);
        var signature = new System.Text.StringBuilder();
        foreach (var line in lines)
            signature.Append(line.Text).Append('|').Append(line.Right).Append('|').Append(line.Detail).Append('|')
                .Append(line.Meta).Append('|').Append(line.ContextPercent).Append('|').Append(line.Id).Append('\n');
        signature.Append(_style.Show).Append(':').Append(_style.Opacity).Append(':').Append(_style.HeightPx).Append(':')
            .Append(_dpi).Append(':').Append(_stale);
        string visual = signature.ToString();
        if (!force && visual == _visual) return;
        _visual = visual;
        _lines = lines;
        Surface.Present(_hwnd, lines, _style, _dpi, ref _width, ref _height);
        Clamp();
    }

    static bool TryStamp(string path, out long stamp, out bool exists)
    {
        stamp = 0;
        exists = false;
        try
        {
            if (!File.Exists(path)) return true;
            stamp = File.GetLastWriteTimeUtc(path).Ticks;
            exists = true;
            return true;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    static void QueueRead()
    {
        if (Interlocked.CompareExchange(ref _readInFlight, 1, 0) != 0) return;
        ThreadPool.QueueUserWorkItem(_ =>
        {
            try { ReadFilesOnWorker(); }
            catch (IOException) { /* retry on the next timer tick */ }
            catch (UnauthorizedAccessException) { /* retry on the next timer tick */ }
            catch (Exception) { /* keep the window responsive; retry next tick */ }
            finally { Interlocked.Exchange(ref _readInFlight, 0); }
        });
    }

    static void ReadFilesOnWorker()
    {
        string snapPath = DataFiles.SnapshotPath(_dataDir);
        string prefPath = DataFiles.PreferencesPath(_dataDir);
        bool changed = false;
        if (TryStamp(snapPath, out long snapStamp, out bool snapExists))
        {
            if (snapExists)
            {
                if (snapStamp != _snapStamp)
                {
                    var state = DataFiles.ReadSnapshot(snapPath, out var next);
                    if (state == DataFiles.ReadState.Ok)
                    {
                        lock (Gate) { _stagedSnapshot = next; _hasStagedSnapshot = true; }
                        _snapStamp = snapStamp;
                        changed = true;
                    }
                    else if (state == DataFiles.ReadState.Missing)
                    {
                        lock (Gate) { _stagedSnapshot = null; _hasStagedSnapshot = true; }
                        _snapStamp = 0;
                        changed = true;
                    }
                }
            }
            else if (_snapStamp != 0)
            {
                lock (Gate) { _stagedSnapshot = null; _hasStagedSnapshot = true; }
                _snapStamp = 0;
                changed = true;
            }
        }
        if (TryStamp(prefPath, out long prefStamp, out bool prefExists))
        {
            if (prefExists)
            {
                if (prefStamp != _prefStamp)
                {
                    var state = DataFiles.ReadProgress(prefPath, out var style);
                    if (state == DataFiles.ReadState.Ok)
                    {
                        lock (Gate) { _stagedStyle = style; _hasStagedStyle = true; }
                        _prefStamp = prefStamp;
                        changed = true;
                    }
                    else if (state == DataFiles.ReadState.Missing)
                    {
                        lock (Gate) { _stagedStyle = ProgressStyle.Default; _hasStagedStyle = true; }
                        _prefStamp = 0;
                        changed = true;
                    }
                }
            }
            else if (_prefStamp != 0)
            {
                lock (Gate) { _stagedStyle = ProgressStyle.Default; _hasStagedStyle = true; }
                _prefStamp = 0;
                changed = true;
            }
        }
        if (DataFiles.ReadControlDisplay(DataFiles.ControlPath(_dataDir)) == "codex")
        {
            lock (Gate)
            {
                if (!_controlExit) { _controlExit = true; changed = true; }
            }
        }
        if (changed) PostMessage(_hwnd, WmDataReady, IntPtr.Zero, IntPtr.Zero);
    }

    static void ApplyStaged()
    {
        bool changed = false;
        bool exit;
        lock (Gate)
        {
            exit = _controlExit;
            if (_hasStagedSnapshot)
            {
                _snapshot = _stagedSnapshot;
                _stagedSnapshot = null;
                _hasStagedSnapshot = false;
                changed = true;
            }
            if (_hasStagedStyle)
            {
                _style = _stagedStyle;
                _hasStagedStyle = false;
                changed = true;
            }
        }
        if (exit)
        {
            Release("codex");
            DestroyWindow(_hwnd);
            return;
        }
        if (changed) Refresh(force: false, schedule: false);
    }

    static void Heartbeat()
    {
        bool controlExit;
        lock (Gate) { controlExit = _controlExit; }
        if (controlExit || !ParentAlive())
        {
            Release("codex");
            DestroyWindow(_hwnd);
            return;
        }
        long tick = Environment.TickCount64;
        if (tick - _lastHeartbeat < 2000) return;
        _lastHeartbeat = tick;
        DataFiles.WriteControl(DataFiles.ControlPath(_dataDir), "external", Environment.ProcessId);
    }

    static void Release(string display)
    {
        if (_released || string.IsNullOrEmpty(_dataDir)) return;
        _released = true;
        try { DataFiles.WriteControl(DataFiles.ControlPath(_dataDir), display, Environment.ProcessId); }
        catch (IOException) { /* the in-Codex card returns when the heartbeat expires */ }
        catch (UnauthorizedAccessException) { /* same */ }
    }

    static void SavePosition()
    {
        if (!GetWindowRect(_hwnd, out var rect)) return;
        try { DataFiles.WritePosition(DataFiles.PreferencesPath(_dataDir), rect.Left, rect.Top); }
        catch (IOException) { /* keep the last saved position */ }
        catch (UnauthorizedAccessException) { /* keep the last saved position */ }
    }

    static void Clamp()
    {
        if (!GetWindowRect(_hwnd, out var rect)) return;
        var work = WorkArea(_hwnd);
        int width = Math.Max(1, rect.Right - rect.Left);
        int height = Math.Max(1, rect.Bottom - rect.Top);
        int x = Math.Clamp(rect.Left, work.Left, Math.Max(work.Left, work.Right - width));
        int y = Math.Clamp(rect.Top, work.Top, Math.Max(work.Top, work.Bottom - height));
        if (x != rect.Left || y != rect.Top)
            SetWindowPos(_hwnd, HwndTopmost, x, y, width, height, SwpNoActivate);
    }

    static Rect WorkArea(IntPtr hwnd)
    {
        IntPtr monitor = MonitorFromWindow(hwnd, MonitorDefaultToNearest);
        var info = new MonitorInfo { cbSize = Marshal.SizeOf<MonitorInfo>() };
        if (monitor != IntPtr.Zero && GetMonitorInfo(monitor, ref info)) return info.rcWork;
        return new Rect { Left = 0, Top = 0, Right = GetSystemMetrics(0), Bottom = GetSystemMetrics(1) };
    }

    static int Scale(int value) => Math.Max(1, value * _dpi / 96);

    static IntPtr HitTest(IntPtr packed)
    {
        int value = packed.ToInt32();
        var point = new WinPoint { X = (short)(value & 0xFFFF), Y = (short)((value >> 16) & 0xFFFF) };
        ScreenToClient(_hwnd, ref point);
        if (!Surface.InsideCard(point.X, point.Y)) return new IntPtr(HtTransparent);
        if (Surface.TryHit(point.X, point.Y, out var kind, out _, out _) && kind == Surface.HitKind.Settings)
            return new IntPtr(HtClient);
        if (point.Y < Surface.HeaderHeight) return new IntPtr(HtCaption);
        return new IntPtr(HtClient);
    }

    static void OpenRow(IntPtr packed)
    {
        int value = packed.ToInt32();
        int x = (short)(value & 0xFFFF);
        int y = (short)((value >> 16) & 0xFFFF);
        if (!Surface.TryHit(x, y, out var kind, out var id, out double along)) return;
        try
        {
            if (kind == Surface.HitKind.Settings)
            {
                Surface.SettingsOpen = !Surface.SettingsOpen;
                Refresh(force: true);
                return;
            }
            if (kind == Surface.HitKind.Show)
            {
                _style = new ProgressStyle(!_style.Show, _style.Opacity, _style.HeightPx);
                DataFiles.WriteProgress(DataFiles.PreferencesPath(_dataDir), _style);
                Refresh(force: true);
                return;
            }
            if (kind == Surface.HitKind.Opacity)
            {
                _style = ProgressStyle.Clamp(_style.Show, 0.1 + along * 0.9, _style.HeightPx);
                DataFiles.WriteProgress(DataFiles.PreferencesPath(_dataDir), _style);
                Refresh(force: true);
                return;
            }
            if (kind == Surface.HitKind.Height)
            {
                _style = ProgressStyle.Clamp(_style.Show, _style.Opacity, 2 + along * 12);
                DataFiles.WriteProgress(DataFiles.PreferencesPath(_dataDir), _style);
                Refresh(force: true);
                return;
            }
            if (kind != Surface.HitKind.Row || id.Length == 0) return;
            DataFiles.WriteOpenThread(DataFiles.CommandPath(_dataDir), id);
        }
        catch (IOException) { return; }
        catch (UnauthorizedAccessException) { return; }
        FocusParent();
    }

    static unsafe void FocusParent()
    {
        _focus = IntPtr.Zero;
        _focusArea = 0;
        EnumWindows((IntPtr)(delegate* unmanaged[Stdcall]<IntPtr, IntPtr, byte>)&OnEnumWindow, IntPtr.Zero);
        if (_focus == IntPtr.Zero) return;
        ShowWindow(_focus, 9);
        SetForegroundWindow(_focus);
    }

    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvStdcall)])]
    static byte OnEnumWindow(IntPtr hwnd, IntPtr param)
    {
        GetWindowThreadProcessId(hwnd, out uint pid);
        if (pid != (uint)_parentPid || !IsWindowVisible(hwnd) || GetWindow(hwnd, 4) != IntPtr.Zero) return 1;
        if (!GetWindowRect(hwnd, out var rect)) return 1;
        int area = Math.Max(0, rect.Right - rect.Left) * Math.Max(0, rect.Bottom - rect.Top);
        if (area > _focusArea)
        {
            _focusArea = area;
            _focus = hwnd;
        }
        return 1;
    }

    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvStdcall)])]
    static IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        try
        {
            return Dispatch(hwnd, msg, wParam, lParam);
        }
        catch (Exception)
        {
            return DefWindowProc(hwnd, msg, wParam, lParam);
        }
    }

    static IntPtr Dispatch(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        switch (msg)
        {
            case WmErase:
                return new IntPtr(1);
            case WmNcHitTest:
                return HitTest(lParam);
            case WmLButtonUp:
                OpenRow(lParam);
                return IntPtr.Zero;
            case WmExitSizeMove:
                Clamp();
                SavePosition();
                return IntPtr.Zero;
            case WmDpiChanged:
                _dpi = Math.Max(96, (int)(wParam.ToInt64() >> 16));
                Refresh(force: true);
                return IntPtr.Zero;
            case WmDataReady:
                ApplyStaged();
                return IntPtr.Zero;
            case WmTimer:
                if (wParam == new IntPtr(1)) Refresh(force: false);
                else Heartbeat();
                return IntPtr.Zero;
            case WmDestroy:
                Surface.Release();
                Release("codex");
                PostQuitMessage(0);
                return IntPtr.Zero;
        }
        return DefWindowProc(hwnd, msg, wParam, lParam);
    }

    [StructLayout(LayoutKind.Sequential)]
    struct WinPoint
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WndClassEx
    {
        public uint cbSize;
        public uint style;
        public IntPtr lpfnWndProc;
        public int cbClsExtra;
        public int cbWndExtra;
        public IntPtr hInstance;
        public IntPtr hIcon;
        public IntPtr hCursor;
        public IntPtr hbrBackground;
        public string? lpszMenuName;
        public string lpszClassName;
        public IntPtr hIconSm;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Rect
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct PaintStruct
    {
        public IntPtr hdc;
        public int fErase;
        public int left;
        public int top;
        public int right;
        public int bottom;
        public int fRestore;
        public int fIncUpdate;
        public long reserved0, reserved1, reserved2, reserved3, reserved4, reserved5;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct MonitorInfo
    {
        public int cbSize;
        public Rect rcMonitor;
        public Rect rcWork;
        public uint flags;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Msg
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public int x;
        public int y;
    }

    [DllImport("kernel32")] static extern IntPtr GetModuleHandle(string? name);
    [DllImport("kernel32")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("user32")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern ushort RegisterClassEx(ref WndClassEx wc);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowEx(
        uint exStyle, string className, string windowName, uint style,
        int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32")] static extern bool EnumWindows(IntPtr callback, IntPtr param);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32")] static extern bool ScreenToClient(IntPtr hwnd, ref WinPoint point);
    [DllImport("user32")] static extern bool DestroyWindow(IntPtr hwnd);
    [DllImport("user32")] static extern IntPtr LoadCursor(IntPtr instance, IntPtr cursor);
    [DllImport("user32")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32")] static extern IntPtr SetTimer(IntPtr hwnd, IntPtr id, uint ms, IntPtr proc);
    [DllImport("user32")] static extern bool InvalidateRect(IntPtr hwnd, IntPtr rect, bool erase);
    [DllImport("user32")] static extern int GetMessage(out Msg message, IntPtr hwnd, uint min, uint max);
    [DllImport("user32")] static extern bool TranslateMessage(ref Msg message);
    [DllImport("user32")] static extern IntPtr DispatchMessage(ref Msg message);
    [DllImport("user32")] static extern void PostQuitMessage(int code);
    [DllImport("user32")] static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32")] static extern IntPtr BeginPaint(IntPtr hwnd, ref PaintStruct ps);
    [DllImport("user32")] static extern bool EndPaint(IntPtr hwnd, ref PaintStruct ps);
    [DllImport("user32")] static extern int FillRect(IntPtr hdc, ref Rect rect, IntPtr brush);
    [DllImport("user32")] static extern bool ReleaseCapture();
    [DllImport("user32")] static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
    [DllImport("user32")] static extern int GetSystemMetrics(int index);
    [DllImport("gdi32")] static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32")] static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int width, int height);
    [DllImport("gdi32")] static extern IntPtr CreateSolidBrush(uint color);
    [DllImport("gdi32")] static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
    [DllImport("gdi32")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32")] static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32")] static extern bool BitBlt(IntPtr dest, int x, int y, int w, int h, IntPtr src, int sx, int sy, uint rop);
    [DllImport("gdi32", CharSet = CharSet.Unicode)] static extern IntPtr CreateFont(
        int height, int width, int escapement, int orientation, int weight,
        uint italic, uint underline, uint strike, uint charset, uint outPrecision,
        uint clipPrecision, uint quality, uint pitch, string face);
    [DllImport("user32", CharSet = CharSet.Unicode, EntryPoint = "DrawTextW")] static extern int DrawText(IntPtr hdc, string text, int count, ref Rect rect, uint format);
    [DllImport("gdi32")] static extern uint SetTextColor(IntPtr hdc, uint color);
    [DllImport("gdi32")] static extern int SetBkMode(IntPtr hdc, int mode);
}
