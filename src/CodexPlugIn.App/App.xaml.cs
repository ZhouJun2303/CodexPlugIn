using System.Windows;
using CodexPlugIn.Core;

namespace CodexPlugIn;

public partial class App : System.Windows.Application
{
    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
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
}
