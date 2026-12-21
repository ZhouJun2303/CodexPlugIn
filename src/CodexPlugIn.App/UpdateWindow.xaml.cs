using System.Diagnostics;
using System.Windows;
using System.Windows.Media;
using CodexPlugIn.Core;

namespace CodexPlugIn;

public partial class UpdateWindow : Window
{
    private UpdateNotice? _notice;
    private CancellationTokenSource? _cts;
    private UpdatePhase _phase = UpdatePhase.Idle;
    private string _availableError = "";
    private bool _checking;
    private bool _downloading;
    private bool _closed;
    private CancellationTokenSource? _checkCts;
    private int? _lastPercent;
    private string _releaseUrl = "";

    public UpdateWindow()
    {
        InitializeComponent();
        VersionText.Text = $"CodexPlugIn {ToolInfo.Version}";
        _releaseUrl = ToolInfo.ReleaseUrl;
        Loaded += async (_, _) => await CheckAsync();
        Closing += (_, _) =>
        {
            _closed = true;
            try { _checkCts?.Cancel(); } catch { /* ignore */ }
            try { _cts?.Cancel(); } catch { /* ignore */ }
        };
    }

    private void ShowPanel(UIElement panel)
    {
        PanelIdle.Visibility = Visibility.Collapsed;
        PanelChecking.Visibility = Visibility.Collapsed;
        PanelCurrent.Visibility = Visibility.Collapsed;
        PanelError.Visibility = Visibility.Collapsed;
        PanelAvailable.Visibility = Visibility.Collapsed;
        panel.Visibility = Visibility.Visible;
    }

    private async void CheckButton_Click(object sender, RoutedEventArgs e)
    {
        await CheckAsync();
    }

    private async Task CheckAsync()
    {
        if (_checking || _downloading) return;
        _checking = true;
        _notice = null;
        _checkCts?.Dispose();
        _checkCts = new CancellationTokenSource();
        CheckButton.IsEnabled = false;
        HeaderMeta.Text = "正在检查更新…";
        ShowPanel(PanelChecking);
        try
        {
            var source = UpdateSource.FromEnvironment();
            var result = await UpdateService.CheckForUpdateAsync(source, auto: false, _checkCts.Token);
            if (_closed) return;
            HeaderMeta.Text = "上次检查 " + DateTime.Now.ToString("HH:mm") + " · 当前版本 " + ToolInfo.Version;
            if (!string.IsNullOrEmpty(result.ReleaseUrl)) _releaseUrl = result.ReleaseUrl;
            if (!result.Ok)
            {
                ErrorMessageText.Text = "检查更新失败：" + result.Error;
                ShowPanel(PanelError);
                return;
            }
            if (result.Notice == null)
            {
                CurrentText.Text = $"已是最新版本 {ToolInfo.Version}。";
                CurrentReleaseButton.Visibility = string.IsNullOrEmpty(_releaseUrl) ? Visibility.Collapsed : Visibility.Visible;
                ShowPanel(PanelCurrent);
                return;
            }
            _notice = result.Notice;
            _phase = UpdatePhase.Available;
            _availableError = "";
            ShowAvailable();
        }
        catch (Exception ex)
        {
            if (_closed || ex is OperationCanceledException) return;
            ErrorMessageText.Text = "检查更新失败：" + ex.Message;
            ShowPanel(PanelError);
        }
        finally
        {
            _checking = false;
            // The result panels replace the checking panel before this finally
            // block runs. Keep the header action available so a current/error
            // result can always be checked again.
            if (!_closed) CheckButton.IsEnabled = !_downloading;
            _checkCts?.Dispose();
            _checkCts = null;
        }
    }

    private void ShowAvailable()
    {
        var notice = _notice;
        if (notice == null) return;
        ShowPanel(PanelAvailable);
        VersionChip.Text = "v" + notice.AppVersion;
        AvailableTitle.Text = $"可以更新到 CodexPlugIn {notice.AppVersion}";

        bool hasNotes = !string.IsNullOrWhiteSpace(notice.Notes);
        NotesLabel.Visibility = hasNotes ? Visibility.Visible : Visibility.Collapsed;
        NotesBox.Visibility = hasNotes ? Visibility.Visible : Visibility.Collapsed;
        NotesText.Text = notice.Notes;

        FileRow.Visibility = string.IsNullOrEmpty(notice.FileName) ? Visibility.Collapsed : Visibility.Visible;
        FileNameText.Text = notice.FileName;
        FileSizeText.Text = notice.FileSize > 0 ? UpdateRules.FormatBytes(notice.FileSize) : "";

        bool installable = notice.Installable;
        bool downloading = _phase == UpdatePhase.Downloading;
        bool verifying = _phase == UpdatePhase.Verifying;
        bool ready = _phase == UpdatePhase.Ready;
        bool actionable = _phase is UpdatePhase.Available or UpdatePhase.Cancelled or UpdatePhase.Error;

        ProgressPanel.Visibility = downloading || verifying ? Visibility.Visible : Visibility.Collapsed;
        if (downloading)
        {
            ProgressLabel.Text = "正在下载…";
            ProgressBar.IsIndeterminate = !_lastPercent.HasValue;
            if (_lastPercent.HasValue)
            {
                ProgressBar.Value = _lastPercent.Value;
                ProgressPercent.Text = _lastPercent.Value + "%";
            }
            else
            {
                ProgressPercent.Text = "";
            }
        }
        else if (verifying)
        {
            ProgressLabel.Text = "正在校验更新包…";
            ProgressBar.IsIndeterminate = false;
            ProgressBar.Value = 100;
            ProgressPercent.Text = "100%";
            ProgressMeta.Text = "";
        }

        string status = "";
        bool statusIsError = false;
        if (downloading || verifying) status = "";
        else if (ready) status = "更新程序已启动，CodexPlugIn 即将重启完成更新。";
        else if (_phase == UpdatePhase.Cancelled) status = "下载已取消。";
        else if (_phase == UpdatePhase.Error) { status = string.IsNullOrEmpty(_availableError) ? "更新失败" : _availableError; statusIsError = true; }
        else if (!installable) status = "这个版本没有提供可自动更新的 .exe 校验包，请打开发布页面手动下载。";
        AvailableStatusText.Visibility = string.IsNullOrEmpty(status) ? Visibility.Collapsed : Visibility.Visible;
        AvailableStatusText.Text = status;
        AvailableStatusText.Foreground = statusIsError ? (Brush)FindResource("DangerBrush") : (Brush)FindResource("TextSecondary");

        OpenReleaseButton.Visibility = installable ? Visibility.Visible : Visibility.Collapsed;
        CopyLinkButton.Visibility = string.IsNullOrEmpty(notice.DownloadUrl) ? Visibility.Collapsed : Visibility.Visible;
        CopyLinkButton.Content = "复制下载链接";
        NoInstallerReleaseButton.Visibility = installable ? Visibility.Collapsed : Visibility.Visible;
        InstallButton.Visibility = installable && actionable ? Visibility.Visible : Visibility.Collapsed;
        InstallButton.IsEnabled = actionable;
        InstallButton.Content = _phase == UpdatePhase.Available ? "下载并安装" : "重试";
        CancelButton.Visibility = downloading ? Visibility.Visible : Visibility.Collapsed;
        SkipButton.Visibility = actionable ? Visibility.Visible : Visibility.Collapsed;
        LaterButton.Visibility = actionable ? Visibility.Visible : Visibility.Collapsed;
        CheckButton.IsEnabled = actionable;
    }

    private async void InstallButton_Click(object sender, RoutedEventArgs e)
    {
        var notice = _notice;
        if (notice == null || !notice.Installable || _downloading) return;
        var source = UpdateSource.FromEnvironment();
        _downloading = true;
        _phase = UpdatePhase.Downloading;
        _lastPercent = null;
        _availableError = "";
        _cts = new CancellationTokenSource();
        ShowAvailable();
        try
        {
            string stagedPath = await UpdateService.DownloadUpdateAsync(notice, source, progress =>
            {
                if (!_closed) Dispatcher.BeginInvoke(new Action(() => OnProgress(progress)));
            }, _cts.Token);
            if (_closed) return;
            _phase = UpdatePhase.Ready;
            _lastPercent = 100;
            ShowAvailable();
            await Task.Delay(700, _cts.Token);
            UpdateService.LaunchUpdater(stagedPath);
            Application.Current.Shutdown(0);
        }
        catch (OperationCanceledException)
        {
            if (_closed) return;
            _phase = UpdatePhase.Cancelled;
            _downloading = false;
            ShowAvailable();
        }
        catch (Exception ex)
        {
            if (_closed) return;
            _phase = UpdatePhase.Error;
            _availableError = "更新失败：" + ex.Message;
            _downloading = false;
            ShowAvailable();
        }
        finally
        {
            _downloading = false;
            try { _cts?.Dispose(); } catch { /* ignore */ }
            _cts = null;
        }
    }

    private void OnProgress(UpdateProgress progress)
    {
        if (_closed || !_downloading || _phase == UpdatePhase.Ready) return;
        if (progress.Phase == UpdatePhase.Downloading)
        {
            _lastPercent = progress.Percent;
            ProgressLabel.Text = "正在下载…";
            ProgressBar.IsIndeterminate = !progress.Percent.HasValue;
            if (progress.Percent.HasValue)
            {
                ProgressBar.Value = progress.Percent.Value;
                ProgressPercent.Text = progress.Percent.Value + "%";
            }
            else
            {
                ProgressPercent.Text = "";
            }
            var parts = new List<string>();
            if (progress.Total > 0) parts.Add($"{UpdateRules.FormatBytes(progress.Received)} / {UpdateRules.FormatBytes(progress.Total)}");
            else if (progress.Received > 0) parts.Add(UpdateRules.FormatBytes(progress.Received));
            if (progress.BytesPerSecond.HasValue && progress.BytesPerSecond.Value > 0)
                parts.Add(UpdateRules.FormatBytes((long)progress.BytesPerSecond.Value) + "/s");
            ProgressMeta.Text = string.Join(" · ", parts);
        }
        else if (progress.Phase == UpdatePhase.Verifying)
        {
            _phase = UpdatePhase.Verifying;
            ShowAvailable();
        }
    }

    private void CancelButton_Click(object sender, RoutedEventArgs e)
    {
        try { _cts?.Cancel(); } catch { /* ignore */ }
    }

    private async void CopyLinkButton_Click(object sender, RoutedEventArgs e)
    {
        var url = _notice?.DownloadUrl;
        if (string.IsNullOrEmpty(url)) return;
        try
        {
            Clipboard.SetText(url);
            CopyLinkButton.Content = "已复制";
            await Task.Delay(1500);
            if (IsLoaded) CopyLinkButton.Content = "复制下载链接";
        }
        catch { /* ignore clipboard failures */ }
    }

    private void SkipButton_Click(object sender, RoutedEventArgs e)
    {
        if (_notice != null) UpdateState.SkipVersion(_notice.AppVersion);
        Close();
    }

    private void LaterButton_Click(object sender, RoutedEventArgs e)
    {
        Close();
    }

    private void OpenReleaseButton_Click(object sender, RoutedEventArgs e)
    {
        string url = _notice?.ReleaseUrl ?? "";
        if (string.IsNullOrEmpty(url)) url = _releaseUrl;
        if (string.IsNullOrEmpty(url)) url = ToolInfo.ReleaseUrl;
        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch (Exception ex)
        {
            ModifierLog.Warn("打开发布页面失败：" + ex.Message);
        }
    }
}
