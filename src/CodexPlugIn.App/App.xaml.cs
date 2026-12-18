using System.Windows;
using CodexPlugIn.Core;
using CodexPlugIn.Monitor;

namespace CodexPlugIn;

public partial class App : System.Windows.Application
{
    private Mutex? _monitorMutex;
    private MonitorActivation? _monitorActivation;

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        if (e.Args.Length > 0 && e.Args[0].Equals("--monitor", StringComparison.OrdinalIgnoreCase))
        {
            _monitorMutex = new Mutex(true, "CodexPlugIn.DesktopMonitor", out bool created);
            if (!created)
            {
                MonitorActivation.ActivateExisting();
                _monitorMutex.Dispose();
                _monitorMutex = null;
                Shutdown(0);
                return;
            }
            var monitor = new MonitorWindow();
            // Claim ownership before the window appears so the in-Codex HUD hides
            // immediately instead of overlapping the standalone card.
            MonitorDataStore.WriteOwnership(new MonitorPaths().Control, "external", Environment.ProcessId);
            _monitorActivation = new MonitorActivation(() =>
                monitor.Dispatcher.BeginInvoke(monitor.ShowFromExternal));
            MainWindow = monitor;
            monitor.Show();
            return;
        }
        if (Elevation.NeedsAdmin(e.Args) && !Elevation.IsElevated())
        {
            bool gui = e.Args.Length == 0;
            if (Elevation.TryRelaunchElevated(e.Args, wait: !gui, out int exitCode))
            {
                Shutdown(gui ? 0 : exitCode);
                return;
            }
            if (gui)
            {
                MessageBox.Show("CodexPlugIn 的注入/恢复操作需要管理员权限（UAC 已取消或失败）。", ToolInfo.Name,
                    MessageBoxButton.OK, MessageBoxImage.Warning);
                Shutdown(1);
                return;
            }
        }
        if (e.Args.Length > 0)
        {
            int code = Cli.Run(e.Args);
            Shutdown(code);
            return;
        }
        var window = new MainWindow();
        MainWindow = window;
        window.Show();
    }

    protected override void OnExit(ExitEventArgs e)
    {
        _monitorActivation?.Dispose();
        _monitorActivation = null;
        try { _monitorMutex?.ReleaseMutex(); } catch (ApplicationException) { /* not owned after aborted startup */ }
        _monitorMutex?.Dispose();
        _monitorMutex = null;
        base.OnExit(e);
    }
}
