using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Drawing = System.Drawing;
using Forms = System.Windows.Forms;

namespace CodexPlugIn.Monitor;

public partial class MonitorWindow : Window
{
    private const int WmNclButtonDown = 0xA1;
    private const int HtCaption = 0x2;
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    private readonly MonitorPaths _paths = new();
    private MonitorPreferences _preferences;
    private readonly DispatcherTimer _refreshTimer = new() { Interval = TimeSpan.FromMilliseconds(500) };
    private readonly DispatcherTimer _heartbeatTimer = new() { Interval = TimeSpan.FromSeconds(2) };
    private readonly DispatcherTimer _saveTimer = new() { Interval = TimeSpan.FromMilliseconds(300) };
    private Forms.NotifyIcon? _tray;
    private MonitorSnapshot? _snapshot;
    private string _displayMode = "external";
    private bool _webReady;
    private bool _allowClose;
    private bool _rendered;
    private int _updateEpoch;

    public MonitorWindow()
    {
        InitializeComponent();
        _preferences = MonitorDataStore.LoadPreferences(_paths.Preferences);
        RestorePosition();
        _refreshTimer.Tick += (_, _) =>
        {
            RefreshSnapshot();
            RefreshPreferences();
        };
        _heartbeatTimer.Tick += (_, _) => KeepOwnershipFresh();
        _saveTimer.Tick += (_, _) => SavePosition();
        Loaded += OnLoaded;
        LocationChanged += (_, _) => ScheduleSave();
        Closing += OnWindowClosing;
        Closed += OnWindowClosed;
    }

    private async void OnLoaded(object? sender, RoutedEventArgs e)
    {
        CreateTray();
        SetDisplayMode("external");
        try
        {
            Task init = InitializeWebViewAsync();
            if (await Task.WhenAny(init, Task.Delay(TimeSpan.FromSeconds(15))) != init)
                throw new TimeoutException("WebView2 初始化超时，请确认已安装 Microsoft Edge WebView2 Runtime。");
            await init;
            _refreshTimer.Start();
            _heartbeatTimer.Start();
            RefreshSnapshot();
        }
        catch (Exception ex)
        {
            _refreshTimer.Stop();
            _heartbeatTimer.Stop();
            SetDisplayMode("codex");
            MessageBox.Show("无法初始化独立监控界面：" + ex.Message, "Codex 输出监控", MessageBoxButton.OK, MessageBoxImage.Warning);
            ExitMonitor();
        }
    }

    private async Task InitializeWebViewAsync()
    {
        string profile = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodexPlugIn", "WebView2");
        var environment = await CoreWebView2Environment.CreateAsync(null, profile);
        await MonitorView.EnsureCoreWebView2Async(environment);
        var core = MonitorView.CoreWebView2;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.IsZoomControlEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.WebMessageReceived += OnWebMessageReceived;
        core.NavigationCompleted += (_, _) =>
        {
            _webReady = true;
            SendState();
        };

        string baseCss = ReadResource("plugin-runtime/ui.css").TrimStart('\uFEFF');
        string css = ReadResource("monitor-ui/monitor.css").TrimStart('\uFEFF');
        string hudJs = ReadResource("plugin-runtime/hud.js").TrimStart('\uFEFF');
        string js = ReadResource("monitor-ui/monitor.js").TrimStart('\uFEFF');
        string html = ReadResource("monitor-ui/monitor.html")
            .Replace("/*__BASE_CSS__*/", baseCss)
            .Replace("/*__MONITOR_CSS__*/", css)
            .Replace("/*__HUD_JS__*/", hudJs)
            .Replace("/*__MONITOR_JS__*/", js);
        MonitorView.NavigateToString(html);
    }

    private static string ReadResource(string name)
    {
        var assembly = Assembly.GetExecutingAssembly();
        using Stream stream = assembly.GetManifestResourceStream(name)
            ?? throw new InvalidOperationException("缺少界面资源：" + name);
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    }

    private void CreateTray()
    {
        if (_tray != null) return;
        Drawing.Icon icon = Drawing.Icon.ExtractAssociatedIcon(Environment.ProcessPath ?? "") ?? Drawing.SystemIcons.Application;
        var menu = new Forms.ContextMenuStrip();
        menu.Items.Add("在桌面显示监控", null, (_, _) => OnUi(ShowExternal));
        menu.Items.Add("切回 Codex 内显示", null, (_, _) => OnUi(SwitchToCodex));
        menu.Items.Add("半透明进度条设置", null, (_, _) => OnUi(ShowSettings));
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("退出桌面监控", null, (_, _) => OnUi(ExitMonitor));
        _tray = new Forms.NotifyIcon
        {
            Icon = icon,
            Text = "Codex 输出监控",
            ContextMenuStrip = menu,
            Visible = true,
        };
        _tray.DoubleClick += (_, _) => OnUi(ShowExternal);
    }

    private static void OnUi(Action action)
    {
        System.Windows.Application.Current.Dispatcher.BeginInvoke(action);
    }

    private void RefreshSnapshot()
    {
        var next = MonitorDataStore.LoadSnapshot(_paths.Snapshot);
        bool changed = !_rendered || (next == null
            ? _snapshot != null
            : _snapshot == null || next.UpdatedAt != _snapshot.UpdatedAt || next.Rows.Count != _snapshot.Rows.Count ||
              next.CurrentThreadId != _snapshot.CurrentThreadId || next.Hud.HasValue != _snapshot.Hud.HasValue);
        if (changed)
        {
            _snapshot = next;
            _rendered = true;
            SendState();
        }
    }

    private void RefreshPreferences()
    {
        var saved = MonitorDataStore.LoadPreferences(_paths.Preferences);
        bool changed = saved.ShowProgressBars != _preferences.ShowProgressBars ||
            Math.Abs(saved.ProgressOpacity - _preferences.ProgressOpacity) > 0.0001 ||
            Math.Abs(saved.ProgressHeight - _preferences.ProgressHeight) > 0.0001 ||
            saved.Expanded != _preferences.Expanded;
        if (!changed) return;
        _preferences.ShowProgressBars = saved.ShowProgressBars;
        _preferences.ProgressOpacity = saved.ProgressOpacity;
        _preferences.ProgressHeight = saved.ProgressHeight;
        _preferences.Expanded = saved.Expanded;
        SendState();
    }

    private void SendState()
    {
        if (!_webReady || MonitorView.CoreWebView2 == null) return;
        var payload = new
        {
            type = "snapshot",
            snapshot = _snapshot,
            prefs = _preferences,
            mode = _displayMode,
            now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        };
        MonitorView.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(payload, JsonOptions));
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var document = JsonDocument.Parse(e.WebMessageAsJson);
            var root = document.RootElement;
            string type = root.TryGetProperty("type", out var typeValue) ? typeValue.GetString() ?? "" : "";
            switch (type)
            {
                case "ready":
                    SendState();
                    break;
                case "drag":
                    BeginNativeDrag();
                    break;
                case "size":
                    ResizeFromContent(root);
                    break;
                case "prefs":
                    ApplyPreferences(root);
                    break;
                case "settings-open":
                    // A settings row is part of the monitor's overall height.
                    break;
                case "display-codex":
                    SwitchToCodex();
                    break;
                case "display-external":
                    SetDisplayMode("external");
                    SendState();
                    break;
                case "open-codex":
                    OpenCodex();
                    break;
            }
        }
        catch { /* Ignore malformed WebView messages. */ }
    }

    private void ApplyPreferences(JsonElement root)
    {
        _preferences = MonitorDataStore.UpdatePreferences(_paths.Preferences, preferences =>
        {
            if (root.TryGetProperty("showProgressBars", out var show) && (show.ValueKind == JsonValueKind.True || show.ValueKind == JsonValueKind.False))
                preferences.ShowProgressBars = show.GetBoolean();
            if (root.TryGetProperty("progressOpacity", out var opacity) && opacity.TryGetDouble(out double opacityValue))
                preferences.ProgressOpacity = opacityValue;
            if (root.TryGetProperty("progressHeight", out var height) && height.TryGetDouble(out double heightValue))
                preferences.ProgressHeight = heightValue;
            if (root.TryGetProperty("folded", out var folded) && (folded.ValueKind == JsonValueKind.True || folded.ValueKind == JsonValueKind.False))
                preferences.Expanded = !folded.GetBoolean();
        });
    }

    private void ResizeFromContent(JsonElement root)
    {
        if (!root.TryGetProperty("width", out var widthValue) || !widthValue.TryGetDouble(out double width) ||
            !root.TryGetProperty("height", out var heightValue) || !heightValue.TryGetDouble(out double height)) return;
        double nextWidth = Math.Clamp(width, 380, 520);
        double nextHeight = Math.Clamp(height, 44, 680);
        if (Math.Abs(Width - nextWidth) < 1 && Math.Abs(Height - nextHeight) < 1) return;
        int epoch = ++_updateEpoch;
        Width = nextWidth;
        Height = nextHeight;
        Dispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle, new Action(() =>
        {
            if (epoch == _updateEpoch) ClampPosition();
        }));
    }

    private void BeginNativeDrag()
    {
        var handle = new WindowInteropHelper(this).Handle;
        ReleaseCapture();
        SendMessage(handle, WmNclButtonDown, HtCaption, 0);
        ScheduleSave();
    }

    private void ShowExternal()
    {
        SetDisplayMode("external");
        if (!IsVisible) Show();
        Activate();
        SendState();
    }

    internal void ShowFromExternal() => ShowExternal();

    private void SwitchToCodex()
    {
        SetDisplayMode("codex");
        Hide();
    }

    private void SetDisplayMode(string mode)
    {
        _displayMode = mode == "external" ? "external" : "codex";
        MonitorDataStore.WriteOwnership(_paths.Control, _displayMode, Environment.ProcessId);
    }

    private void KeepOwnershipFresh()
    {
        if (_displayMode == "external" && IsVisible)
            MonitorDataStore.WriteOwnership(_paths.Control, "external", Environment.ProcessId);
    }

    private void ShowSettings()
    {
        ShowExternal();
        if (_webReady && MonitorView.CoreWebView2 != null)
            _ = MonitorView.CoreWebView2.ExecuteScriptAsync("window.monitorOpenSettings && window.monitorOpenSettings()");
    }

    private static void OpenCodex()
    {
        try { Process.Start(new ProcessStartInfo("codex://") { UseShellExecute = true }); }
        catch { /* Codex protocol may not be registered on this profile. */ }
    }

    private void RestorePosition()
    {
        WindowStartupLocation = WindowStartupLocation.Manual;
        var area = Forms.Screen.PrimaryScreen?.WorkingArea ?? new Drawing.Rectangle(0, 0, 1920, 1080);
        Left = _preferences.Left ?? area.Right - Width - 20;
        Top = _preferences.Top ?? area.Top + 24;
        ClampPosition();
    }

    private void ClampPosition()
    {
        var point = new Drawing.Point((int)Math.Round(Left), (int)Math.Round(Top));
        var area = Forms.Screen.FromPoint(point).WorkingArea;
        Left = Math.Clamp(Left, area.Left - 8, Math.Max(area.Left - 8, area.Right - Math.Min(Width, 120)));
        Top = Math.Clamp(Top, area.Top - 8, Math.Max(area.Top - 8, area.Bottom - 48));
    }

    private void ScheduleSave()
    {
        _saveTimer.Stop();
        _saveTimer.Start();
    }

    private void SavePosition()
    {
        _saveTimer.Stop();
        if (!double.IsFinite(Left) || !double.IsFinite(Top)) return;
        _preferences = MonitorDataStore.UpdatePreferences(_paths.Preferences, preferences =>
        {
            preferences.Left = Left;
            preferences.Top = Top;
        });
    }

    private void OnWindowClosing(object? sender, CancelEventArgs e)
    {
        SavePosition();
        SetDisplayMode("codex");
        if (_allowClose) return;
        e.Cancel = true;
        Hide();
    }

    private void OnWindowClosed(object? sender, EventArgs e)
    {
        _refreshTimer.Stop();
        _heartbeatTimer.Stop();
        _saveTimer.Stop();
        if (_tray != null)
        {
            _tray.Visible = false;
            _tray.Dispose();
            _tray = null;
        }
    }

    private void ExitMonitor()
    {
        SetDisplayMode("codex");
        _allowClose = true;
        Close();
    }

    [DllImport("user32.dll")]
    private static extern bool ReleaseCapture();

    [DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr hWnd, int msg, int wParam, int lParam);
}
