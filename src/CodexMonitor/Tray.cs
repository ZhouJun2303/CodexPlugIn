using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;

namespace CodexMonitor;

static unsafe class Tray
{
    const int NimAdd = 0;
    const int NimModify = 1;
    const int NimDelete = 2;
    const int NifMessage = 1;
    const int NifIcon = 2;
    const int NifTip = 4;
    const int ImageIcon = 1;
    const int MfString = 0;
    const int MfGrayed = 1;
    const int TpmRightAlign = 0x0008;
    const int TpmBottomAlign = 0x0020;
    const int TpmReturnCmd = 0x0100;
    const int SmCxSmIcon = 49;
    const uint LrShared = 0x8000;
    const uint WsPopup = 0x80000000;
    const uint WsExToolWindow = 0x00000080;
    const int SwShowNoActivate = 4;
    public const uint CallbackMessage = 0x8001;
    const int IdShow = 1;
    const int IdHide = 2;
    const int TipLimit = 127;

    static bool _added;
    static string _tip = "";
    static IntPtr _icon;

    public static void Add(IntPtr hwnd)
    {
        var data = Create(hwnd, "Codex 悬浮监控");
        _added = Shell_NotifyIcon(NimAdd, ref data);
        if (_added) return;
        Shell_NotifyIcon(NimDelete, ref data);
        _added = Shell_NotifyIcon(NimAdd, ref data);
    }

    public static void Remove(IntPtr hwnd)
    {
        if (!_added) return;
        var data = Create(hwnd, _tip);
        Shell_NotifyIcon(NimDelete, ref data);
        _added = false;
        _tip = "";
    }

    public static void SetTip(IntPtr hwnd, string tip)
    {
        if (!_added) return;
        string next = Fit(tip);
        if (next == _tip) return;
        _tip = next;
        var data = Create(hwnd, next);
        data.uFlags = NifTip;
        Shell_NotifyIcon(NimModify, ref data);
    }

    public static void ShowMenu(IntPtr hwnd, bool cardVisible)
    {
        IntPtr menu = CreatePopupMenu();
        AppendMenu(menu, MfString | (cardVisible ? MfGrayed : 0), IdShow, "显示悬浮面板");
        AppendMenu(menu, MfString | (cardVisible ? 0 : MfGrayed), IdHide, "隐藏悬浮面板");
        GetCursorPos(out var point);
        SetForegroundWindow(hwnd);
        int command = TrackPopupMenu(menu, TpmRightAlign | TpmBottomAlign | TpmReturnCmd, point.X, point.Y, 0, hwnd, IntPtr.Zero);
        PostMessage(hwnd, 0, IntPtr.Zero, IntPtr.Zero);
        DestroyMenu(menu);
        if (command == IdShow) Program.ShowCard();
        else if (command == IdHide) Program.HideCard();
    }

    public static string ChooseEffort(IntPtr hwnd, string current)
    {
        string[] options = ["auto", "none", "low", "high", "max"];
        IntPtr menu = CreatePopupMenu();
        if (menu == IntPtr.Zero) return "";
        try
        {
            for (int i = 0; i < options.Length; i++)
                AppendMenu(menu, options[i] == current ? 8 : 0, i + 1, Surface.EffortLabel(options[i]));
            GetCursorPos(out var point);
            SetForegroundWindow(hwnd);
            int choice = TrackPopupMenu(menu, TpmReturnCmd, point.X, point.Y, 0, hwnd, IntPtr.Zero);
            return choice > 0 && choice <= options.Length ? options[choice - 1] : "";
        }
        finally { DestroyMenu(menu); }
    }

    public static int SelfTest()
    {
        int size = Marshal.SizeOf<NotifyIconData>();
        if (size != 976) return size == 0 ? 5 : size;
        IntPtr hwnd = IntPtr.Zero;
        try
        {
            hwnd = CreateProbeWindow();
            if (hwnd == IntPtr.Zero) return 6;
            Add(hwnd);
            if (!_added) return 7;
            SetTip(hwnd, "合计 1.0 tok/s · 1 个生成中");
            if (_tip != "合计 1.0 tok/s · 1 个生成中") return 8;
            return 0;
        }
        finally
        {
            if (hwnd != IntPtr.Zero)
            {
                Remove(hwnd);
                DestroyWindow(hwnd);
            }
        }
    }

    static NotifyIconData Create(IntPtr hwnd, string tip)
    {
        var data = new NotifyIconData
        {
            cbSize = Marshal.SizeOf<NotifyIconData>(),
            hwnd = hwnd,
            uID = 1,
            uFlags = NifMessage | NifIcon | NifTip,
            uCallbackMessage = (int)CallbackMessage,
            hIcon = LoadTrayIcon(),
        };
        WriteChars(data.szTip, 128, Fit(tip));
        return data;
    }

    static string Fit(string tip)
    {
        if (string.IsNullOrWhiteSpace(tip)) return "Codex 悬浮监控";
        return tip.Length <= TipLimit ? tip : tip.Substring(0, TipLimit);
    }

    static void WriteChars(char* dest, int capacity, string text)
    {
        int count = Math.Min(text.Length, capacity - 1);
        for (int i = 0; i < count; i++) dest[i] = text[i];
        dest[count] = '\0';
    }

    static IntPtr LoadTrayIcon()
    {
        if (_icon != IntPtr.Zero) return _icon;
        int size = GetSystemMetrics(SmCxSmIcon);
        if (size < 16) size = 16;
        _icon = LoadImage(GetModuleHandle(null), new IntPtr(32512), ImageIcon, size, size, LrShared);
        if (_icon == IntPtr.Zero) _icon = LoadIcon(IntPtr.Zero, new IntPtr(32512));
        return _icon;
    }

    static IntPtr CreateProbeWindow()
    {
        var wc = new WndClassEx
        {
            cbSize = (uint)Marshal.SizeOf<WndClassEx>(),
            lpfnWndProc = (IntPtr)(delegate* unmanaged[Stdcall]<IntPtr, uint, IntPtr, IntPtr, IntPtr>)&ProbeProc,
            hInstance = GetModuleHandle(null),
            lpszClassName = "CodexMonitorTrayProbe",
        };
        if (RegisterClassEx(ref wc) == 0) return IntPtr.Zero;
        IntPtr hwnd = CreateWindowEx(WsExToolWindow, wc.lpszClassName, "Codex", WsPopup,
            -32000, -32000, 0, 0, IntPtr.Zero, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
        if (hwnd != IntPtr.Zero) ShowWindow(hwnd, SwShowNoActivate);
        return hwnd;
    }

    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvStdcall)])]
    static IntPtr ProbeProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam)
        => DefWindowProc(hwnd, msg, wParam, lParam);

    // x64 NOTIFYICONDATAW through hBalloonIcon is 976 bytes. A shorter cbSize is rejected.
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct NotifyIconData
    {
        public int cbSize;
        public IntPtr hwnd;
        public int uID;
        public int uFlags;
        public int uCallbackMessage;
        public IntPtr hIcon;
        public fixed char szTip[128];
        public int dwState;
        public int dwStateMask;
        public fixed char szInfo[256];
        public int uVersion;
        public fixed char szInfoTitle[64];
        public int dwInfoFlags;
        public Guid guidItem;
        public IntPtr hBalloonIcon;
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
    struct Point { public int X, Y; }

    [DllImport("shell32", CharSet = CharSet.Unicode, EntryPoint = "Shell_NotifyIconW", ExactSpelling = true, SetLastError = true)]
    static extern bool Shell_NotifyIcon(int message, ref NotifyIconData data);

    [DllImport("user32", CharSet = CharSet.Unicode)]
    static extern IntPtr LoadImage(IntPtr instance, IntPtr name, uint type, int cx, int cy, uint load);

    [DllImport("user32", CharSet = CharSet.Unicode)]
    static extern IntPtr LoadIcon(IntPtr instance, IntPtr name);

    [DllImport("user32")]
    static extern int GetSystemMetrics(int index);

    [DllImport("kernel32", CharSet = CharSet.Unicode)]
    static extern IntPtr GetModuleHandle(string? name);

    [DllImport("user32", CharSet = CharSet.Unicode)]
    static extern IntPtr CreatePopupMenu();

    [DllImport("user32", CharSet = CharSet.Unicode)]
    static extern bool AppendMenu(IntPtr menu, int flags, int id, string text);

    [DllImport("user32")]
    static extern int TrackPopupMenu(IntPtr menu, int flags, int x, int y, int reserved, IntPtr hwnd, IntPtr rect);

    [DllImport("user32")]
    static extern bool DestroyMenu(IntPtr menu);

    [DllImport("user32")]
    static extern bool GetCursorPos(out Point point);

    [DllImport("user32")]
    static extern bool SetForegroundWindow(IntPtr hwnd);

    [DllImport("user32")]
    static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32", CharSet = CharSet.Unicode)]
    static extern ushort RegisterClassEx(ref WndClassEx wc);

    [DllImport("user32", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateWindowEx(
        uint exStyle, string className, string windowName, uint style,
        int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);

    [DllImport("user32")]
    static extern bool ShowWindow(IntPtr hwnd, int cmd);

    [DllImport("user32")]
    static extern bool DestroyWindow(IntPtr hwnd);

    [DllImport("user32")]
    static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
}
