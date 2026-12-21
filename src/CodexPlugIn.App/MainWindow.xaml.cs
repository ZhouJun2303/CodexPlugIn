using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using CodexPlugIn.Core;

namespace CodexPlugIn;

public partial class MainWindow : Window
{
    private enum Operation { Inject, Reinject, Restore }
    private bool _busy;
    private bool _loaded;
    private bool _closed;
    private readonly CancellationTokenSource _closeCts = new();
    private List<CodexInstallation> _installs = new();
    private PatchState? _state;
    private UpdateNotice? _bannerNotice;
    private readonly Dictionary<string, CheckBox> _checks = new();
    private readonly List<string> _logLines = new();

    public MainWindow()
    {
        InitializeComponent();
        SupportText.Text = "已收录构建 · " + PatchManifest.SupportedVersionsText;
        ModifierLog.Message += OnLogMessage;
        Loaded += OnLoaded;
        Closed += OnClosed;
        InjectButton.IsEnabled = false;
        ReinjectButton.IsEnabled = false;
        RestoreButton.IsEnabled = false;
    }

    private void OnClosed(object? sender, EventArgs e)
    {
        _closed = true;
        ModifierLog.Message -= OnLogMessage;
        try { _closeCts.Cancel(); } catch { /* ignore */ }
    }

    private void OnLogMessage(string line)
    {
        if (_closed) return;
        try
        {
            Dispatcher.BeginInvoke(new Action(() =>
            {
                if (!_closed) AppendLog(line);
            }));
        }
        catch { /* window is closing */ }
    }

    private void AppendLog(string line)
    {
        if (_closed) return;
        _logLines.Add(line);
        if (_logLines.Count > 600) _logLines.RemoveRange(0, _logLines.Count - 600);
        LogBox.Text = string.Join(Environment.NewLine, _logLines);
        LogBox.ScrollToEnd();
    }

    private async void OnLoaded(object sender, RoutedEventArgs e)
    {
        _loaded = true;
        HeaderVersionText.Text = "v" + ToolInfo.Version;
        AppendLog($"{ToolInfo.Name} {ToolInfo.Version} 已启动（管理员权限）。");
        AppendLog("已收录构建：" + PatchManifest.SupportedVersionsText);
        await RefreshAsync();
        if (_closed) return;
        _ = AutoCheckUpdateAsync();
    }

    private async Task AutoCheckUpdateAsync()
    {
        try
        {
            var source = UpdateSource.FromEnvironment();
            var result = await Task.Run(() => UpdateService.CheckForUpdateAsync(source, auto: true, _closeCts.Token));
            if (_closed || !result.Ok || result.Notice == null) return;
            _bannerNotice = result.Notice;
            UpdateBannerText.Text = $"发现新版本 CodexPlugIn {result.Notice.AppVersion}";
            UpdateBanner.Visibility = Visibility.Visible;
            AppendLog($"发现新版本 CodexPlugIn {result.Notice.AppVersion}。");
        }
        catch { /* 自动检查失败不打扰用户 */ }
    }

    private void OpenUpdateWindow()
    {
        var win = new UpdateWindow { Owner = this };
        win.ShowDialog();
        if (_bannerNotice != null)
        {
            var state = UpdateState.Load();
            if (string.Equals(state.SkippedVersion, _bannerNotice.AppVersion, StringComparison.OrdinalIgnoreCase))
                UpdateBanner.Visibility = Visibility.Collapsed;
        }
    }

    private void CheckUpdateButton_Click(object sender, RoutedEventArgs e)
    {
        OpenUpdateWindow();
    }

    private void UpdateBannerButton_Click(object sender, RoutedEventArgs e)
    {
        OpenUpdateWindow();
    }

    private void UpdateBannerDismiss_Click(object sender, RoutedEventArgs e)
    {
        UpdateBanner.Visibility = Visibility.Collapsed;
    }

    private async Task RefreshAsync()
    {
        if (!_loaded || _closed) return;
        SetBusy(true, "正在检测…");
        try
        {
            bool forceCompat = ForceCompatCheck.IsChecked == true;
            var result = await Task.Run(() =>
            {
                var state = PatchStateStore.Load();
                var installs = PackageLocator.Locate(state, forceCompat: forceCompat);
                bool running = CodexProcesses.IsAppRunning(Injector.KnownExePaths(installs, state));
                int? policy = PolicyHelper.ReadCurrent();
                bool overlay = ConfigRecovery.HasOverlayMarker();
                return (state, installs, running, policy, overlay);
            });
            if (_closed) return;
            _state = result.state;
            _installs = result.installs;
            RenderInstalls();
            UpdateStatus(result.running, result.policy, result.overlay);
        }
        catch (Exception ex)
        {
            if (_closed) return;
            ModifierLog.Error("检测失败：" + ex);
            AppendLog("检测失败：" + ex.Message);
        }
        finally
        {
            if (!_closed)
            {
                SetBusy(false, "");
                UpdateButtons();
            }
        }
    }

    private void RenderInstalls()
    {
        InstallPanel.Children.Clear();
        _checks.Clear();
        InstallCountText.Text = _installs.Count == 0 ? "" : $"（{_installs.Count} 个）";
        if (_installs.Count == 0)
        {
            InstallPanel.Children.Add(new TextBlock
            {
                Text = "未检测到 Codex 桌面端安装（OpenAI.Codex）。已尝试 Get-AppxPackage、WindowsApps 目录与常见独立安装目录。",
                Foreground = (Brush)FindResource("TextSecondary"),
                TextWrapping = TextWrapping.Wrap,
                Margin = new Thickness(2, 4, 2, 4),
            });
            return;
        }

        foreach (var inst in _installs)
        {
            var card = new Border
            {
                Background = new SolidColorBrush((Color)ColorConverter.ConvertFromString("#F9FAFB")),
                BorderBrush = new SolidColorBrush((Color)ColorConverter.ConvertFromString("#E5E7EB")),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8),
                Padding = new Thickness(10, 8, 10, 8),
                Margin = new Thickness(0, 0, 0, 6),
            };
            var grid = new Grid();
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

            bool selectable = inst.SelectableForInject || inst.SelectableForReinject;
            var check = new CheckBox
            {
                VerticalAlignment = VerticalAlignment.Top,
                Margin = new Thickness(0, 2, 10, 0),
                Visibility = selectable ? Visibility.Visible : Visibility.Collapsed,
                IsChecked = selectable,
                Tag = inst.Id,
            };
            check.Checked += (_, _) => UpdateButtons();
            check.Unchecked += (_, _) => UpdateButtons();
            if (selectable) _checks[inst.Id] = check;
            Grid.SetColumn(check, 0);
            grid.Children.Add(check);

            var panel = new StackPanel();
            var line1 = new Grid();
            line1.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            line1.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var stateText = new TextBlock
            {
                Text = "[" + inst.StateLabel + "]",
                FontWeight = FontWeights.SemiBold,
                Foreground = StateBrush(inst.State),
                Margin = new Thickness(0, 0, 8, 0),
            };
            Grid.SetColumn(stateText, 0);
            line1.Children.Add(stateText);
            var nameText = new TextBlock
            {
                Text = inst.DisplayName,
                FontWeight = FontWeights.SemiBold,
                Foreground = (Brush)FindResource("TextPrimary"),
                TextTrimming = TextTrimming.CharacterEllipsis,
                MinWidth = 0,
            };
            Grid.SetColumn(nameText, 1);
            line1.Children.Add(nameText);
            panel.Children.Add(line1);
            panel.Children.Add(new TextBlock
            {
                Text = $"版本 {(string.IsNullOrEmpty(inst.Version) ? "未知" : inst.Version)} · 来源 {(inst.IsUnregisteredLayout ? "独立目录" : inst.IsAppx ? "应用包" : inst.Source)} · 当前用户注册 {(inst.CurrentUserRegistered ? "是" : "否")}",
                Foreground = (Brush)FindResource("TextSecondary"),
                FontSize = 12,
                Margin = new Thickness(0, 2, 0, 0),
                TextWrapping = TextWrapping.Wrap,
            });
            panel.Children.Add(new TextBlock
            {
                Text = inst.InstallLocation,
                Foreground = (Brush)FindResource("TextSecondary"),
                FontSize = 12,
                TextWrapping = TextWrapping.Wrap,
            });
            panel.Children.Add(new TextBlock
            {
                Text = $"{(inst.Protected ? "MSIX（商店保护）" : inst.IsAppx ? "MSIX（可写注册）" : "目录安装")} · {inst.AboutVersion} · {inst.Compatibility}",
                TextWrapping = TextWrapping.Wrap, Foreground = (Brush)FindResource("TextSecondary"), FontSize = 12,
            });
            if (!string.IsNullOrEmpty(inst.Reason))
            {
                panel.Children.Add(new TextBlock
                {
                    Text = inst.Reason,
                    Foreground = inst.State == InstallState.Ready || inst.State == InstallState.Injected
                        ? (Brush)FindResource("TextSecondary")
                        : (Brush)FindResource("DangerBrush"),
                    FontSize = 12,
                    Margin = new Thickness(0, 2, 0, 0),
                    TextWrapping = TextWrapping.Wrap,
                });
            }
            if (inst.IsUnregisteredLayout && inst.State is InstallState.Ready or InstallState.Injected)
            {
                var reveal = new Button
                {
                    Content = "定位独立目录中的 ChatGPT.exe",
                    Style = (Style)FindResource("LinkButton"),
                    HorizontalAlignment = HorizontalAlignment.Left,
                };
                reveal.Click += (_, _) =>
                {
                    try
                    {
                        System.Diagnostics.Process.Start("explorer.exe", $"/select,\"{inst.ExePath}\"");
                    }
                    catch (Exception ex) { AppendLog("无法打开目录：" + ex.Message); }
                };
                var actions = new WrapPanel();
                actions.Children.Add(reveal);
                if (inst.State == InstallState.Injected)
                {
                    var repair = new Button { Content = "修复启动入口", Style = (Style)FindResource("LinkButton") };
                    repair.Click += RepairLaunch_Click;
                    actions.Children.Add(repair);
                    if (_state?.Launch != null && DesktopLaunch.NeedsChoice(DesktopLaunch.ProtocolTarget()))
                    {
                        var choose = new Button { Content = "设置 CODEX 默认应用", Style = (Style)FindResource("LinkButton") };
                        choose.Click += async (_, _) =>
                        {
                            if (_busy) return;
                            await ChooseProtocolAsync();
                            await RefreshAsync();
                        };
                        actions.Children.Add(choose);
                        panel.Children.Add(new TextBlock {
                            Text = DesktopLaunch.ChoiceHint, TextWrapping = TextWrapping.Wrap,
                            Foreground = (Brush)FindResource("TextSecondary"), FontSize = 12,
                        });
                    }
                }
                panel.Children.Add(actions);
            }
            Grid.SetColumn(panel, 1);
            grid.Children.Add(panel);
            card.Child = grid;
            InstallPanel.Children.Add(card);
        }
    }

    private async Task ChooseProtocolAsync()
    {
        if (_closed) return;
        SetBusy(true, "请选择「Codex」…");
        var owner = new System.Windows.Interop.WindowInteropHelper(this).Handle;
        string text = await DesktopLaunch.ChooseProtocolAsync(owner);
        if (_closed) return;
        AppendLog(text);
    }

    private async void RepairLaunch_Click(object sender, RoutedEventArgs e)
    {
        if (_busy || _closed) return;
        SetBusy(true, "正在修复启动入口…");
        try
        {
            string text = await Task.Run(DesktopLaunch.Repair);
            if (_closed) return;
            AppendLog(text);
            if (DesktopLaunch.NeedsChoice(DesktopLaunch.ProtocolTarget()))
            {
                if (_closed) return;
                MessageBox.Show(this, "启动入口已修复。点击「确定」后，" + DesktopLaunch.ChoiceHint,
                    ToolInfo.Name, MessageBoxButton.OK, MessageBoxImage.Information);
                if (_closed) return;
                await ChooseProtocolAsync();
            }
        }
        catch (Exception ex)
        {
            if (_closed) return;
            AppendLog("修复启动入口失败：" + ex.Message);
            if (!_closed)
                MessageBox.Show(this, ex.Message, ToolInfo.Name, MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally
        {
            if (!_closed) await RefreshAsync();
        }
    }

    private Brush StateBrush(InstallState state) => state switch
    {
        InstallState.Ready => (Brush)FindResource("AccentBrush"),
        InstallState.Injected => (Brush)FindResource("OkBrush"),
        _ => (Brush)FindResource("DangerBrush"),
    };

    private void UpdateStatus(bool running, int? policy, bool overlay)
    {
        int ready = _installs.Count(i => i.State == InstallState.Ready);
        int injected = _installs.Count(i => i.State == InstallState.Injected);
        int other = _installs.Count - ready - injected;
        var parts = new List<string>
        {
            $"Codex：{(running ? "正在运行" : "未运行")}",
            $"已注入 {injected} 个 / 可注入 {ready} 个" + (other > 0 ? $" / 其它 {other} 个" : ""),
            $"商店 AutoDownload = {(policy.HasValue ? policy.Value.ToString() : "未设置")}",
        };
        if (overlay) parts.Add("检测到运行期配置，退出应用后可恢复");
        if (_state?.Installs.Any(r => r.Mode == "copy") == true)
            parts.Add("检测到旧副本，点击取消注入可清理");
        StatusText.Text = string.Join(" · ", parts);
    }

    private List<string> SelectedIds(Operation operation) => _installs
        .Where(i => operation == Operation.Reinject ? i.SelectableForReinject : i.SelectableForInject)
        .Where(i => _checks.TryGetValue(i.Id, out var check) && check.IsChecked == true)
        .Select(i => i.Id).ToList();

    private void UpdateButtons()
    {
        if (InjectButton == null) return;
        InjectButton.IsEnabled = !_busy && SelectedIds(Operation.Inject).Count > 0;
        ReinjectButton.IsEnabled = !_busy && SelectedIds(Operation.Reinject).Count > 0;
        bool canRestore = !_busy && (
            (_state != null && (_state.Installs.Count > 0 || _state.Policy != null || _state.Launch != null)) ||
            _installs.Any(i => i.State == InstallState.Injected || i.State == InstallState.Modified) ||
            ConfigRecovery.HasOverlayMarker());
        RestoreButton.IsEnabled = canRestore;
        RefreshButton.IsEnabled = !_busy;
    }

    private void SetBusy(bool busy, string text)
    {
        _busy = busy;
        InstallPanel.IsEnabled = !busy;
        ForceCompatCheck.IsEnabled = !busy;
        BusyText.Text = text ?? "";
        Mouse.OverrideCursor = busy ? Cursors.Wait : null;
        if (busy)
        {
            InjectButton.IsEnabled = false;
            ReinjectButton.IsEnabled = false;
            RestoreButton.IsEnabled = false;
            RefreshButton.IsEnabled = false;
        }
        else
        {
            UpdateButtons();
        }
    }

    private void RefreshButton_Click(object sender, RoutedEventArgs e)
    {
        if (_busy) return;
        _ = RefreshAsync();
    }

    private async void InjectButton_Click(object sender, RoutedEventArgs e)
    {
        if (_busy) return;
        var selected = SelectedIds(Operation.Inject);
        if (selected.Count == 0)
        {
            MessageBox.Show(this, "没有勾选可注入的安装。", ToolInfo.Name, MessageBoxButton.OK, MessageBoxImage.Information);
            return;
        }
        await ExecuteOperationAsync(Operation.Inject, selected);
    }

    private async void ReinjectButton_Click(object sender, RoutedEventArgs e)
    {
        if (_busy) return;
        var selected = SelectedIds(Operation.Reinject);
        if (selected.Count > 0) await ExecuteOperationAsync(Operation.Reinject, selected);
    }

    private async void RestoreButton_Click(object sender, RoutedEventArgs e)
    {
        if (_busy) return;
        await ExecuteOperationAsync(Operation.Restore, null);
    }

    private async Task ExecuteOperationAsync(Operation operation, List<string>? selectedIds)
    {
        if (_closed) return;
        bool inject = operation == Operation.Inject;
        bool reinject = operation == Operation.Reinject;
        var token = _closeCts.Token;
        SetBusy(true, "正在检查安装…");
        try
        {
            bool forceCompat = ForceCompatCheck.IsChecked == true;
            var preState = PatchStateStore.Load();
            var preInstalls = await Task.Run(() => PackageLocator.Locate(preState, forceCompat: forceCompat), token);
            if (_closed) return;
            if (reinject)
                await Task.Run(() => Injector.CheckReinjectTargets(preState, preInstalls, selectedIds!), token);
            if (_closed) return;
            if (inject && !preInstalls.Any(i => i.SelectableForInject && selectedIds?.Contains(i.Id) == true))
            {
                AppendLog("选中的安装无法通过安全检查，未关闭应用");
                await RefreshAsync();
                return;
            }
            var known = Injector.KnownExePaths(preInstalls, preState);
            bool running = await Task.Run(() => CodexProcesses.IsAppRunning(known), token);
            if (_closed) return;
            string? runningExe = running ? await Task.Run(() => CodexProcesses.RunningMainExePath(known), token) : null;
            if (_closed) return;

            if (running)
            {
                var answer = MessageBox.Show(this,
                    "Codex 正在运行，需要先关闭 Codex 才能继续。\n\n是否现在关闭 Codex？",
                    ToolInfo.Name, MessageBoxButton.YesNo, MessageBoxImage.Question);
                if (answer != MessageBoxResult.Yes || _closed) return;
                SetBusy(true, "正在关闭 Codex…");
                AppendLog("请求 Codex 优雅退出…");
                int remaining = await Task.Run(() => CodexProcesses.CloseAllGracefully(10000, known), token);
                if (_closed) return;
                if (remaining > 0)
                {
                    AppendLog($"无法让 Codex 正常退出（仍有 {remaining} 个进程）。");
                    var force = MessageBox.Show(this,
                        $"无法让 Codex 正常退出（仍有 {remaining} 个进程）。\n\n是否强制结束这些 Codex 进程？\n强制结束可能导致 Codex 中未保存的内容丢失。",
                        ToolInfo.Name, MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No);
                    if (force != MessageBoxResult.Yes || _closed)
                    {
                        if (!_closed) SetBusy(false, "");
                        AppendLog("已取消强制结束 Codex，操作已中止。");
                        return;
                    }
                    AppendLog("正在强制结束 Codex 进程…");
                    remaining = await Task.Run(() => CodexProcesses.KillAllAndWait(3000, known), token);
                    if (_closed) return;
                    if (remaining > 0)
                    {
                        SetBusy(false, "");
                        AppendLog($"强制结束 Codex 后仍有 {remaining} 个进程。");
                        if (!_closed)
                            MessageBox.Show(this, $"强制结束 Codex 后仍有 {remaining} 个进程。请打开任务管理器手动结束 ChatGPT 进程后重试。",
                                ToolInfo.Name, MessageBoxButton.OK, MessageBoxImage.Warning);
                        return;
                    }
                    AppendLog("已强制结束 Codex 进程。");
                }
                AppendLog("Codex 已退出。");
                await Task.Delay(500, token);
                if (_closed) return;
            }

            SetBusy(true, inject ? "正在注入…" : reinject ? "正在重新注入…" : "正在恢复…");
            AppendLog(inject ? "开始一键注入…" : reinject ? "开始重新注入…" : "开始一键恢复…");
            OperationResult res;
            if (inject)
            {
                if (!Elevation.IsElevated())
                {
                    SetBusy(false, "");
                    if (!_closed)
                        MessageBox.Show(this, "注入操作需要管理员权限，请以管理员身份重新启动 CodexPlugIn。",
                            ToolInfo.Name, MessageBoxButton.OK, MessageBoxImage.Warning);
                    return;
                }
                // The parent owns the dialog and explains the choice after the console closes.
                var cliArgs = new List<string> { "--inject", "--no-launch-prompt" };
                if (selectedIds != null)
                {
                    foreach (var id in selectedIds)
                    {
                        cliArgs.Add("--id");
                        cliArgs.Add(id);
                    }
                }
                if (forceCompat) cliArgs.Add("--force-compat");
                BusyText.Text = "请在 cmd 窗口中查看进度，完成后按任意键返回…";
                AppendLog("已弹出 cmd 窗口执行注入。");
                int exitCode = await ConsoleLauncher.RunVisibleAsync(cliArgs, "CodexPlugIn - Inject", token);
                if (_closed) return;
                AppendLog($"cmd 注入结束（退出代码 {exitCode}）。");
                res = exitCode == 0
                    ? OperationResult.Success("注入成功。详细日志已显示在 cmd 窗口中；重新启动 Codex 后生效。")
                    : OperationResult.Failure($"注入失败（退出代码 {exitCode}）。请查看 cmd 窗口中的日志，或打开 {ModifierLog.LogFile} 查看记录。");
            }
            else if (reinject)
            {
                res = await Task.Run(() => Injector.Reinject(selectedIds!, token), token);
            }
            else
            {
                res = await Task.Run(() => Injector.Restore(cancellationToken: token), token);
            }
            if (_closed) return;
            if (token.IsCancellationRequested)
            {
                AppendLog(res.Message);
                return;
            }

            if (res.Ok && AutoRestartCheck.IsChecked == true)
            {
                var afterState = PatchStateStore.Load();
                var afterInstalls = await Task.Run(() => PackageLocator.Locate(afterState), token);
                if (_closed) return;
                AppActivator.RelaunchOperation(afterInstalls, runningExe, out string launchMessage);
                AppendLog("重启 Codex：" + launchMessage);
            }

            if (_closed) return;
            SetBusy(false, "");
            await RefreshAsync();
            if (_closed) return;
            bool needsChoice = false;
            if (inject && res.Ok && _state?.Launch != null &&
                preInstalls.Any(i => selectedIds?.Contains(i.Id) == true && (i.Protected || i.IsUnregisteredLayout)) &&
                _installs.FirstOrDefault(i =>
                    i.IsUnregisteredLayout && i.State == InstallState.Injected) is { } directory)
            {
                needsChoice = DesktopLaunch.NeedsChoice(DesktopLaunch.ProtocolTarget());
                res = OperationResult.Success("已注入独立目录。从桌面或 Windows 搜索「Codex」启动。\n" + directory.ExePath +
                    (needsChoice ? "\n\n点击「确定」后，" + DesktopLaunch.ChoiceHint : "\n\ncodex:// 已指向该目录。"));
            }
            if (operation == Operation.Restore && res.Ok && preState?.Launch != null)
                res.Message += "\n请让外部工具重新检测。如 Windows 询问 CODEX 协议的打开方式，请选择原应用。";
            if (_closed) return;
            MessageBox.Show(this, res.Message, ToolInfo.Name, MessageBoxButton.OK, res.Ok ? MessageBoxImage.Information : MessageBoxImage.Warning);
            if (needsChoice)
            {
                if (_closed) return;
                await ChooseProtocolAsync();
                if (_closed) return;
                await RefreshAsync();
            }
        }
        catch (OperationCanceledException)
        {
            ModifierLog.Info("操作已取消");
            if (!_closed) AppendLog("操作已取消。");
        }
        catch (Exception ex)
        {
            if (_closed) return;
            ModifierLog.Error("操作异常：" + ex);
            AppendLog("操作异常：" + ex.Message);
            SetBusy(false, "");
            if (!_closed)
                MessageBox.Show(this, "操作异常：" + ex.Message, ToolInfo.Name, MessageBoxButton.OK, MessageBoxImage.Error);
        }
        finally
        {
            if (!_closed && _busy) SetBusy(false, "");
        }
    }
}
