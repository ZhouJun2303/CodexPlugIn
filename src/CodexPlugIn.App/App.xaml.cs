using System.Windows;
using CodexPlugIn.Core;

namespace CodexPlugIn;

public partial class App : Application
{
    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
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
