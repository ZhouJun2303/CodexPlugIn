using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;

namespace CodexMonitor;

// A tray override applies until the next visibility transition. Automatic
// hiding never replaces a user's explicit choice to keep the card hidden.
struct CardVisibility
{
    bool _manualHidden, _automatic, _override;
    public readonly bool Visible => !_manualHidden && (!_automatic || _override);

    public void Automatic(bool hide)
    {
        if (hide != _automatic) _override = false;
        _automatic = hide;
    }

    public void Manual(bool show)
    {
        _manualHidden = !show;
        _override = show && _automatic;
    }
}

static class Program
{
    const uint StillActive = 259;
    const uint ProcessQueryLimited = 0x1000;
    const uint WmDestroy = 0x0002;
    const uint WmPaint = 0x000F;
    const uint WmErase = 0x0014;
    const uint WmTimer = 0x0113;
    const int RingTimer = 3;
    const uint RingFrameMs = 100;
    static readonly Stopwatch RingClock = new();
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
    const uint WmTrayMenu = 0x8002;
    const int HtTransparent = -1;
    const int HtClient = 1;
    const uint SwpNoMove = 0x0002;
    const uint SwpNoSize = 0x0001;
    const uint SwpNoZOrder = 0x0004;
    const uint SwpNoActivate = 0x0010;
    const int SwShowNoActivate = 4;
    static readonly IntPtr HwndTopmost = new(-1);
    const uint WmMouseMove = 0x0200;
    const uint WmMouseWheel = 0x020A;
    const uint WmCaptureChanged = 0x0215;
    const int MonitorDefaultToNearest = 2;

    const int BaseWidth = Surface.CardWidth;
    const int InitialHeight = 122;
    static Surface.HitKind _slider;
    static Surface.HitKind _pressed;
    static string _pressedId = "";
    static int _wheel;
    static IntPtr _hwnd;
    static IntPtr _focus = IntPtr.Zero;
    static int _focusArea;
    static int _dpi = 96;
    static int _parentPid;
    static string _dataDir = "";
    static SnapshotFile? _snapshot;
    static long _snapStamp = -1;
    static long _prefStamp = -1;
    static bool _stale;
    static ProgressStyle _style = ProgressStyle.Default;
    static Card? _card;
    static long _lastHeartbeat;
    static bool _released;
    static CardVisibility _visibility;
    static bool _cardVisible => _visibility.Visible;
    static IntPtr _trayHwnd;
    static long _trayClickTick;
    static long _trayMenuTick;
    static int _width = BaseWidth;
    static int _height = InitialHeight;

    static int Main(string[] args)
    {
        if (Has(args, "--test-card")) return Surface.SelfTest();
        if (Has(args, "--self-test"))
        {
            int card = Surface.SelfTest();
            if (card != 0) return card;
            if (!ParentAlive(Environment.ProcessId)) return 4;
            return Tray.SelfTest();
        }
        if (!TryParent(args, out _parentPid) || !ParentAlive(_parentPid)) return 2;
        _dataDir = ArgValue(args, "--data");
        if (string.IsNullOrWhiteSpace(_dataDir)) _dataDir = DataFiles.DefaultDirectory();

        using var mutex = new Mutex(true, @"Local\CodexMonitor.Single", out bool created);
        if (!created) return 0;

        try
        {
            SetProcessDpiAwarenessContext(new IntPtr(-4));
            _dpi = 96;
            if (!CreateCardWindow()) return 3;
            _style = DataFiles.ReadProgress(DataFiles.PreferencesPath(_dataDir));
            PlaceInitial();
            if (CreateTrayWindow()) Tray.Add(_trayHwnd);
            Refresh(force: true);
            if (_cardVisible) ShowWindow(_hwnd, SwShowNoActivate);
            DataFiles.WriteControl(DataFiles.ControlPath(_dataDir), "external", Environment.ProcessId);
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
            Tray.Remove(_trayHwnd == IntPtr.Zero ? _hwnd : _trayHwnd);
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

    static bool ParentAlive(int pid)
    {
        IntPtr handle = OpenProcess(ProcessQueryLimited, false, (uint)pid);
        if (handle == IntPtr.Zero) return Marshal.GetLastWin32Error() == 5;
        try
        {
            return GetExitCodeProcess(handle, out uint code) && code == StillActive;
        }
        finally { CloseHandle(handle); }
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
        _height = Scale(InitialHeight);
        _hwnd = CreateWindowEx(WsExTopmost | WsExToolWindow | WsExLayered, wc.lpszClassName, "Codex",
            WsPopup, 80, 80, _width, _height, IntPtr.Zero, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
        return _hwnd != IntPtr.Zero;
    }

    static bool CreateTrayWindow()
    {
        _trayHwnd = CreateWindowEx(WsExToolWindow, "CodexMonitorCard", "Codex",
            WsPopup, -32000, -32000, 0, 0, IntPtr.Zero, IntPtr.Zero, GetModuleHandle(null), IntPtr.Zero);
        if (_trayHwnd == IntPtr.Zero) return false;
        ShowWindow(_trayHwnd, SwShowNoActivate);
        return true;
    }

    static void PlaceInitial()
    {
        _dpi = Math.Max(96, (int)GetDpiForWindow(_hwnd));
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

    static void Refresh(bool force)
    {
        string snapPath = DataFiles.SnapshotPath(_dataDir);
        string prefPath = DataFiles.PreferencesPath(_dataDir);
        bool snapChanged = Touch(snapPath, ref _snapStamp);
        bool prefChanged = _slider == Surface.HitKind.None && !DataFiles.SavingPreferences &&
            Touch(prefPath, ref _prefStamp);
        if (snapChanged)
        {
            if (DataFiles.TryReadSnapshot(snapPath, out var next)) _snapshot = next;
            else if (!File.Exists(snapPath)) _snapshot = null;
        }
        var previous = _style;
        if (prefChanged)
            _style = DataFiles.ReadProgress(prefPath);
        long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        bool stale = _snapshot == null || _snapshot.UpdatedAt <= 0 || now - _snapshot.UpdatedAt > 5000;
        int dpi = (int)GetDpiForWindow(_hwnd);
        if (dpi >= 96 && dpi != _dpi)
        {
            _dpi = dpi;
            force = true;
        }
        if (!force && !snapChanged && !prefChanged && stale == _stale) return;
        _stale = stale;
        bool visible = _cardVisible;
        _visibility.Automatic(_snapshot?.Hud?.HideDesktop == true && !stale);
        if (visible != _cardVisible)
        {
            if (!_cardVisible) { EndSlider(); ShowWindow(_hwnd, 0); }
            force = true;
        }
        var card = Card.Compose(_snapshot, now);
        if (!force && previous == _style && card.SameAs(_card)) return;
        if (_card?.Header.ThreadId != card.Header.ThreadId) Surface.Offset = 0;
        _card = card;
        Tray.SetTip(_trayHwnd == IntPtr.Zero ? _hwnd : _trayHwnd, card.Tip);
        Redraw();
        if (previous.Layout == MonitorLayout.TopBar && _style.Layout == MonitorLayout.Card)
            PlaceInitial();
        if (!visible && _cardVisible) ShowWindow(_hwnd, SwShowNoActivate);
    }

    static void Redraw()
    {
        if (!_cardVisible || _card == null) { StopRings(); return; }
        int oldWidth = _width, oldHeight = _height;
        var work = WorkArea(_hwnd);
        int availableWidth = _style.Layout == MonitorLayout.TopBar ? Math.Max(1, work.Right - work.Left) : 0;
        Surface.Present(_hwnd, _card, _style, _dpi, ref _width, ref _height,
            RingClock.Elapsed.TotalMilliseconds, availableWidth);
        if (_style.Layout == MonitorLayout.TopBar && _slider == Surface.HitKind.None)
            SetWindowPos(_hwnd, HwndTopmost, work.Left, work.Top, _width, _height, SwpNoActivate);
        if (!Surface.HasAnimatedRings) StopRings();
        else if (!RingClock.IsRunning && SetTimer(_hwnd, RingTimer, RingFrameMs, IntPtr.Zero) != IntPtr.Zero)
            RingClock.Start();
        if (_slider == Surface.HitKind.None && (oldWidth != _width || oldHeight != _height)) Clamp();
    }

    static void StopRings()
    {
        if (!RingClock.IsRunning) return;
        KillTimer(_hwnd, RingTimer);
        RingClock.Reset();
    }

    public static void ShowCard()
    {
        _visibility.Manual(true);
        Refresh(force: true);
        ShowWindow(_hwnd, SwShowNoActivate);
    }

    public static void HideCard()
    {
        EndSlider();
        _visibility.Manual(false);
        StopRings();
        ShowWindow(_hwnd, 0);
    }

    static bool Touch(string path, ref long stamp)
    {
        long next = 0;
        try
        {
            if (File.Exists(path)) next = File.GetLastWriteTimeUtc(path).Ticks;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
        if (next == stamp) return false;
        stamp = next;
        return true;
    }

    static void Heartbeat()
    {
        if (!ParentAlive(_parentPid))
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
        DataFiles.SavePreferences(_dataDir, position: (rect.Left, rect.Top));
    }

    static void ResetPosition()
    {
        var work = WorkArea(_hwnd);
        int width = Math.Max(1, _width);
        int height = Math.Max(1, _height);
        int x = Math.Max(work.Left, work.Right - width - Scale(20));
        int y = Math.Max(work.Top, work.Bottom - height - Scale(20));
        SetWindowPos(_hwnd, HwndTopmost, x, y, width, height, SwpNoActivate);
        DataFiles.SavePreferences(_dataDir, position: (x, y));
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
        if (Surface.TryHit(point.X, point.Y, out _, out _))
            return new IntPtr(HtClient);
        if (_style.Layout == MonitorLayout.Card && point.Y < Surface.HeaderHeight) return new IntPtr(HtCaption);
        return new IntPtr(HtClient);
    }

    static void OnTray(IntPtr mouse)
    {
        int message = mouse.ToInt32() & 0xFFFF;
        long now = Environment.TickCount64;
        if (message == 0x0202)
        {
            if (now - _trayClickTick < 400) return;
            _trayClickTick = now;
            if (_cardVisible) HideCard();
            else ShowCard();
        }
        else if (message is 0x0205 or 0x007B)
        {
            if (now - _trayMenuTick < 400) return;
            _trayMenuTick = now;
            IntPtr owner = _trayHwnd == IntPtr.Zero ? _hwnd : _trayHwnd;
            PostMessage(owner, WmTrayMenu, IntPtr.Zero, IntPtr.Zero);
        }
    }

    static void Press(IntPtr packed)
    {
        int x = (short)packed.ToInt32(), y = (short)(packed.ToInt32() >> 16);
        if (!Surface.TryHit(x, y, out _pressed, out _pressedId)) return;
        if (_pressed is Surface.HitKind.Background or Surface.HitKind.Opacity or Surface.HitKind.Height)
        {
            _slider = _pressed;
            SetCapture(_hwnd);
            MoveSlider(x);
        }
    }

    static void MoveSlider(int x)
    {
        var next = Surface.Adjust(_style, _slider, x);
        if (next == _style) return;
        _style = next;
        Redraw();
    }

    static void EndSlider()
    {
        if (_slider == Surface.HitKind.None) return;
        var changed = _slider;
        _slider = _pressed = Surface.HitKind.None;
        if (GetCapture() == _hwnd) ReleaseCapture();
        DataFiles.SavePreferences(_dataDir, _style, changed: changed);
        Clamp();
    }

    static void OpenRow(IntPtr packed)
    {
        int x = (short)packed.ToInt32(), y = (short)(packed.ToInt32() >> 16);
        if (_slider != Surface.HitKind.None)
        {
            MoveSlider(x);
            EndSlider();
            return;
        }
        var pressed = _pressed;
        _pressed = Surface.HitKind.None;
        if (!Surface.TryHit(x, y, out var kind, out var id) || kind != pressed || id != _pressedId) return;
        string command = "", effort = "";
        switch (kind)
        {
            case Surface.HitKind.Reset:
                ResetPosition();
                break;
            case Surface.HitKind.Settings: Surface.SettingsOpen = !Surface.SettingsOpen; break;
            case Surface.HitKind.Fold:
                Surface.SettingsOpen = false;
                _style = _style with { Expanded = !_style.Expanded };
                break;
            case Surface.HitKind.Show: _style = _style with { Show = !_style.Show }; break;
            case Surface.HitKind.Recent:
                Surface.RecentFolded = !Surface.RecentFolded;
                if (!Surface.RecentFolded && _card != null)
                    Surface.Offset = Math.Max(0, _card.Rows.Count - _card.Header.Recent - 1);
                break;
            case Surface.HitKind.Previous: Surface.Offset--; break;
            case Surface.HitKind.Next: Surface.Offset++; break;
            case Surface.HitKind.Row: command = "open-thread"; break;
            case Surface.HitKind.Provider: command = "provider"; break;
            case Surface.HitKind.Browse: command = "browse"; break;
            case Surface.HitKind.Effort:
                effort = Tray.ChooseEffort(_hwnd, _card?.Header.Effort ?? "auto");
                if (effort.Length == 0 || id != _card?.Header.ThreadId || _released) return;
                command = "effort";
                break;
            default: return;
        }
        if (command.Length == 0)
        {
            Redraw();
            if (kind is Surface.HitKind.Fold or Surface.HitKind.Show)
                DataFiles.SavePreferences(_dataDir, _style, changed: kind);
            return;
        }
        try { DataFiles.WriteCommand(DataFiles.CommandPath(_dataDir), command, id, effort); }
        catch (IOException) { return; }
        catch (UnauthorizedAccessException) { return; }
        if (command != "effort") FocusParent();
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
            case WmLButtonDown:
                Press(lParam);
                return IntPtr.Zero;
            case WmMouseMove when _slider != Surface.HitKind.None:
                MoveSlider((short)lParam.ToInt32());
                return IntPtr.Zero;
            case WmCaptureChanged:
                EndSlider();
                return IntPtr.Zero;
            case WmMouseWheel when _style.Expanded && _slider == Surface.HitKind.None:
                _wheel += (short)(wParam.ToInt64() >> 16);
                if (Math.Abs(_wheel) >= 120)
                {
                    Surface.Offset -= _wheel / 120;
                    _wheel %= 120;
                    Redraw();
                }
                return IntPtr.Zero;
            case WmLButtonUp:
                OpenRow(lParam);
                return IntPtr.Zero;
            case Tray.CallbackMessage:
                OnTray(lParam);
                return IntPtr.Zero;
            case WmTrayMenu:
                Tray.ShowMenu(hwnd, _cardVisible);
                return IntPtr.Zero;
            case WmExitSizeMove:
                if (_style.Layout == MonitorLayout.TopBar) return IntPtr.Zero;
                Clamp();
                SavePosition();
                return IntPtr.Zero;
            case WmDpiChanged:
                if (hwnd != _hwnd) return IntPtr.Zero;
                _dpi = Math.Max(96, (int)(wParam.ToInt64() >> 16));
                Refresh(force: true);
                return IntPtr.Zero;
            case WmTimer:
                if (wParam == new IntPtr(1)) Refresh(force: false);
                else if (wParam == new IntPtr(2)) Heartbeat();
                else if (wParam == RingTimer && RingClock.IsRunning && _cardVisible)
                    Surface.AnimateRings(_hwnd, RingClock.Elapsed.TotalMilliseconds);
                return IntPtr.Zero;
            case WmDestroy:
                if (hwnd != _hwnd) return IntPtr.Zero;
                Tray.Remove(_trayHwnd == IntPtr.Zero ? hwnd : _trayHwnd);
                if (_trayHwnd != IntPtr.Zero) DestroyWindow(_trayHwnd);
                EndSlider();
                StopRings();
                _card = null;
                _snapshot = null;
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
    [DllImport("kernel32", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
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
    [DllImport("user32")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32")] static extern bool ScreenToClient(IntPtr hwnd, ref WinPoint point);
    [DllImport("user32")] static extern bool DestroyWindow(IntPtr hwnd);
    [DllImport("user32")] static extern IntPtr LoadCursor(IntPtr instance, IntPtr cursor);
    [DllImport("user32")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32")] static extern IntPtr SetTimer(IntPtr hwnd, IntPtr id, uint ms, IntPtr proc);
    [DllImport("user32")] static extern bool KillTimer(IntPtr hwnd, IntPtr id);
    [DllImport("user32")] static extern bool InvalidateRect(IntPtr hwnd, IntPtr rect, bool erase);
    [DllImport("user32")] static extern int GetMessage(out Msg message, IntPtr hwnd, uint min, uint max);
    [DllImport("user32")] static extern bool TranslateMessage(ref Msg message);
    [DllImport("user32")] static extern IntPtr DispatchMessage(ref Msg message);
    [DllImport("user32")] static extern void PostQuitMessage(int code);
    [DllImport("user32")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32")] static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32")] static extern IntPtr BeginPaint(IntPtr hwnd, ref PaintStruct ps);
    [DllImport("user32")] static extern bool EndPaint(IntPtr hwnd, ref PaintStruct ps);
    [DllImport("user32")] static extern int FillRect(IntPtr hdc, ref Rect rect, IntPtr brush);
    [DllImport("user32")] static extern IntPtr SetCapture(IntPtr hwnd);
    [DllImport("user32")] static extern IntPtr GetCapture();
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
