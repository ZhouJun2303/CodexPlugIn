using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace CodexPlugIn.Core;

public static class Cli
{
    [DllImport("kernel32.dll")]
    private static extern bool AttachConsole(int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetFileType(IntPtr hFile);

    private const int StdOutputHandle = -11;
    private const uint FileTypeDisk = 1;
    private const uint FileTypePipe = 3;
    private const uint FileTypeRemote = 4;

    private static void WriteLine(string text = "")
    {
        try { Console.WriteLine(text); } catch { /* no console attached */ }
    }

    private static bool IsOutputHandleRedirected()
    {
        try
        {
            IntPtr h = GetStdHandle(StdOutputHandle);
            if (h == IntPtr.Zero || h == new IntPtr(-1)) return false;
            uint type = GetFileType(h);
            return type == FileTypeDisk || type == FileTypePipe || type == FileTypeRemote;
        }
        catch
        {
            return false;
        }
    }

    private static void EnsureConsole()
    {
        try
        {
            // A WinExe started from cmd has no console attached; its output handle is NULL,
            // which Console.IsOutputRedirected wrongly reports as redirected. Check the real
            // Win32 handle type so piped/redirected output stays intact while console windows work.
            if (!IsOutputHandleRedirected()) AttachConsole(-1);
            var enc = new UTF8Encoding(false);
            try { Console.OutputEncoding = enc; } catch { }
            var stdout = Console.OpenStandardOutput();
            if (stdout != null && stdout != Stream.Null)
            {
                Console.SetOut(new StreamWriter(stdout, enc) { AutoFlush = true });
            }
            var stderr = Console.OpenStandardError();
            if (stderr != null && stderr != Stream.Null)
            {
                Console.SetError(new StreamWriter(stderr, enc) { AutoFlush = true });
            }
        }
        catch { /* ignore */ }
    }

    public static int Run(string[] args)
    {
        EnsureConsole();
        string command = "";
        bool restart = false, forceClose = false, forceCompat = false, json = false, noLaunchPrompt = false;
        int applyPid = 0;
        bool applyRelaunch = false;
        string? applyTarget = null;
        string? applySource = null;
        var dirs = new List<string>();
        var ids = new List<string>();

        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i];
            switch (a)
            {
                case "--inject": if (command.Length == 0) command = "inject"; break;
                case "--restore": command = "restore"; break;
                case "--repair-launch": command = "repair-launch"; break;
                case "--choose-launch": command = "choose-launch"; break;
                case "--no-launch-prompt": noLaunchPrompt = true; break;
                case "--restore-launch": command = "restore-launch"; break;
                case "--status": if (command.Length == 0) command = "status"; break;
                case "--self-test": command = "self-test"; break;
                case "--check-update": if (command.Length == 0) command = "check-update"; break;
                case "--download-update": command = "download-update"; break;
                case "--apply-update": command = "apply-update"; break;
                case "--pid": if (i + 1 < args.Length && int.TryParse(args[++i], out int pidVal)) applyPid = pidVal; break;
                case "--target": if (i + 1 < args.Length) applyTarget = args[++i]; break;
                case "--source": if (i + 1 < args.Length) applySource = args[++i]; break;
                case "--relaunch": applyRelaunch = true; break;
                case "--restart": restart = true; break;
                case "--force-close": forceClose = true; break;
                case "--force-compat": forceCompat = true; break;
                case "--json": json = true; break;
                case "--install-dir": if (i + 1 < args.Length) dirs.Add(args[++i]); break;
                case "--id": if (i + 1 < args.Length) ids.Add(args[++i]); break;
                case "--help":
                case "-h":
                case "/?":
                    PrintHelp();
                    return 0;
                case "--version":
                    WriteLine($"{ToolInfo.Name} {ToolInfo.Version}");
                    return 0;
                default:
                    if (a.StartsWith("--install-dir=", StringComparison.Ordinal)) dirs.Add(a["--install-dir=".Length..]);
                    else if (a.StartsWith("--id=", StringComparison.Ordinal)) ids.Add(a["--id=".Length..]);
                    else
                    {
                        WriteLine("未知参数：" + a);
                        PrintHelp();
                        return 2;
                    }
                    break;
            }
        }

        if (command.Length == 0)
        {
            PrintHelp();
            return 2;
        }
        try
        {
            return command switch
            {
                "self-test" => SelfTest.Run(WriteLine, dirs),
                "status" => RunStatus(json, dirs, forceCompat),
                "choose-launch" or "repair-launch" or "restore-launch" when args.Length == 1 => RunLaunch(command),
                "check-update" => RunCheckUpdate(json),
                "download-update" => RunDownloadUpdate(json),
                "apply-update" => UpdateService.ApplyUpdateHelper(applyPid, applyTarget ?? "", applySource, applyRelaunch, WriteLine),
                "inject" => RunOperation("inject", restart, forceClose, forceCompat, dirs, ids,
                    prompt: !noLaunchPrompt && Environment.UserInteractive && !IsOutputHandleRedirected()),
                "restore" => RunOperation("restore", restart, forceClose, forceCompat, dirs, ids),
                _ => 2,
            };
        }
        catch (Exception ex)
        {
            WriteLine("ERROR: " + ex.Message);
            ModifierLog.Error("CLI 异常：" + ex);
            return 1;
        }
    }

    private static void PrintHelp()
    {
        WriteLine($"{ToolInfo.Name} {ToolInfo.Version} — Codex 桌面端插件修改器");
        WriteLine("已收录构建：" + PatchManifest.SupportedVersionsText);
        WriteLine("");
        WriteLine("用法：");
        WriteLine("  CodexPlugIn.exe                          打开图形界面");
        WriteLine("  CodexPlugIn.exe --inject [选项]          一键注入（自动检测并处理所有受支持的 Codex 安装）");
        WriteLine("  CodexPlugIn.exe --restore [选项]         一键恢复（还原文件、ACL、更新策略与 config.toml）");
        WriteLine("  CodexPlugIn.exe --status [--json]        显示检测结果与注入状态");
        WriteLine("  CodexPlugIn.exe                          不打开桌面监控；桌面监控为 CodexMonitor.exe，在 Codex「插件设置」中开启");
        WriteLine("  CodexPlugIn.exe --repair-launch          为已注入独立目录设置当前用户的 Codex 快捷方式和协议");
        WriteLine("  CodexPlugIn.exe --choose-launch          打开 Windows 的 CODEX 默认应用选择框");
        WriteLine("  CodexPlugIn.exe --restore-launch         只还原工具管理的启动入口，保留注入");
        WriteLine("  CodexPlugIn.exe --self-test              运行内建自检（不修改任何安装）");
        WriteLine("  CodexPlugIn.exe --check-update [--json]  检查 GitHub 上的新版本（不下载）");
        WriteLine("  CodexPlugIn.exe --download-update [--json] 下载并校验最新版本更新包（不替换当前程序）");
        WriteLine("");
        WriteLine("选项：");
        WriteLine("  --no-launch-prompt  注入后跳过 Windows 默认应用选择框");
        WriteLine("  --restart        若 Codex 正在运行则先关闭（需优雅退出成功），操作完成后自动重启");
        WriteLine("  --force-close    与 --restart 同用：优雅退出超时后强制结束 Codex 进程");
        WriteLine("  --install-dir <目录>  仅对指定安装目录操作（可重复，用于测试/便携副本）");
        WriteLine("  --id <安装 ID>   仅操作指定安装 ID（可重复）");
        WriteLine("  --force-compat      额外只读评估范围外版本，不放宽注入条件");
        WriteLine("  --json           --status 以 JSON 输出");
    }

    private static int RunLaunch(string command)
    {
        if (command == "choose-launch")
        {
            if (PatchStateStore.Load()?.Launch == null)
            {
                WriteLine("请先为已注入的独立目录执行 --repair-launch。");
                return 1;
            }
            if (DesktopLaunch.NeedsChoice(DesktopLaunch.ProtocolTarget())) WriteLine(DesktopLaunch.ChoiceHint);
            WriteLine(DesktopLaunch.ChooseProtocolAsync(IntPtr.Zero).GetAwaiter().GetResult());
        }
        else if (command == "repair-launch") WriteLine(DesktopLaunch.Repair());
        else if (PatchStateStore.Load() is { Launch: not null } state) DesktopLaunch.Restore(state, WriteLine);
        else WriteLine("没有需要还原的启动入口。");
        return 0;
    }

    private static int RunStatus(bool json, List<string> dirs, bool forceCompat)
    {
        var state = PatchStateStore.Load();
        var installs = PackageLocator.Locate(state, dirs.Count > 0 ? dirs : null, forceCompat);
        bool running = CodexProcesses.IsAppRunning(Injector.KnownExePaths(installs, state));
        int? policy = PolicyHelper.ReadCurrent();
        bool overlay = ConfigRecovery.HasOverlayMarker();
        string protocolTarget = DesktopLaunch.ProtocolTarget();

        if (json)
        {
            var payload = new
            {
                tool = ToolInfo.Name,
                version = ToolInfo.Version,
                supported = PatchManifest.All.Select(m => new { m.Version, m.AboutVersion, m.OriginalAsarSha256, m.OriginalExeSha256 }),
                compatibleMajor = PatchManifest.CompatibleMajorVersion,
                running,
                forceCompat,
                updatePolicyAutoDownload = policy,
                overlayLeftover = overlay,
                patchStatePresent = state != null,
                launchEntriesManaged = state?.Launch != null,
                protocolTarget,
                patchStateInstalls = state?.Installs.Select(r => new { r.Id, r.Version, r.InstallLocation, r.Status, r.Mode, r.CopyAppDir }).ToArray(),
                installs = installs.Select(i => new
                {
                    i.Id, i.Source, i.PackageFullName, i.PackageFamilyName, i.Version, i.InstallLocation, i.AppDir, i.ExePath,
                    i.AboutVersion, i.HeaderSha256, i.IsKnownBuild, i.IsCompatibleBuild, i.Protected, i.IsWritablePackage, i.IsUnregisteredLayout, i.LegacyCopy, i.Compatibility,
                    i.UpdateControl, i.SelectableForInject, i.CurrentUserRegistered, state = i.State.ToString(), i.Reason, i.AsarSha256, i.ExeSha256,
                }),
            };
            WriteLine(JsonSerializer.Serialize(payload, new JsonSerializerOptions
            {
                WriteIndented = true,
                Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
            }));
            return 0;
        }

        WriteLine($"{ToolInfo.Name} {ToolInfo.Version}");
        WriteLine("已收录构建：" + PatchManifest.SupportedVersionsText);
        WriteLine($"Codex 运行中：{(running ? "是" : "否")}");
        WriteLine($"启动入口：{(state?.Launch == null ? "未接管" : "已记录")} · codex:// → {(protocolTarget.Length == 0 ? "未解析" : protocolTarget)}");
        WriteLine($"AutoDownload：{(policy.HasValue ? policy.Value.ToString() : "未设置")}{(policy == 2 ? "（注入策略）" : "")}");
        WriteLine($"patch-state.json：{(state == null ? "不存在" : $"存在（{state.Installs.Count} 个安装记录，策略快照{(state.Policy == null ? "无" : "有")}）")}");
        WriteLine($"config.toml 残留接管：{(overlay ? "是（可执行 --restore 清理）" : "否")}");
        WriteLine($"检测到 {installs.Count} 个 Codex 安装：");
        foreach (var i in installs)
        {
            WriteLine($"  - [{i.StateLabel}] {i.DisplayName}");
            WriteLine($"      版本: {(string.IsNullOrEmpty(i.Version) ? "未知" : i.Version)}  来源: {i.Source}  当前用户注册: {(i.CurrentUserRegistered ? "是" : "否")}");
            WriteLine($"      路径: {i.InstallLocation}");
            WriteLine($"      app.asar: {ShortSha(i.AsarSha256)}  ChatGPT.exe: {ShortSha(i.ExeSha256)}");
            WriteLine($"      {i.AboutVersion} · {i.Compatibility} · {i.UpdateControl}");
            if (!string.IsNullOrEmpty(i.Reason)) WriteLine($"      说明: {i.Reason}");
        }
        if (state != null)
        {
            foreach (var r in state.Installs.Where(r => !string.IsNullOrEmpty(r.CopyAppDir)))
                WriteLine($"  独立副本: {r.CopyAppDir}（状态 {r.Status}）");
        }
        return 0;
    }

    private static string ShortSha(string sha) => string.IsNullOrEmpty(sha) ? "-" : sha[..Math.Min(16, sha.Length)] + "…";

    private static int RunCheckUpdate(bool json)
    {
        var source = UpdateSource.FromEnvironment();
        var result = UpdateService.CheckForUpdateAsync(source, auto: false).GetAwaiter().GetResult();
        if (json)
        {
            WriteLine(JsonSerializer.Serialize(result, UpdateService.CliJsonOptions));
            return result.Ok ? 0 : 1;
        }
        WriteLine($"{ToolInfo.Name} {ToolInfo.Version}");
        if (!result.Ok)
        {
            WriteLine("检查更新失败：" + result.Error);
            return 1;
        }
        if (result.UpToDate || result.Notice == null)
        {
            WriteLine($"已是最新版本 {ToolInfo.Version}。");
            if (!string.IsNullOrEmpty(result.ReleaseUrl)) WriteLine("发布页面：" + result.ReleaseUrl);
            return 0;
        }
        var n = result.Notice;
        WriteLine($"发现新版本：{n.AppVersion}");
        if (!string.IsNullOrWhiteSpace(n.Notes)) WriteLine("更新说明：\n" + n.Notes);
        WriteLine($"更新包：{(string.IsNullOrEmpty(n.FileName) ? "(无)" : n.FileName)}{(n.FileSize > 0 ? $"（{UpdateRules.FormatBytes(n.FileSize)}）" : "")}");
        WriteLine($"可自动更新：{(n.Installable ? "是" : "否（缺少 SHA-256 或没有 .exe 发布资产，可打开发布页面手动下载）")}");
        WriteLine("SHA-256：" + (n.Sha256.Length > 0 ? n.Sha256 : "(未提供)"));
        WriteLine("发布页面：" + n.ReleaseUrl);
        return 0;
    }

    private static int RunDownloadUpdate(bool json)
    {
        var source = UpdateSource.FromEnvironment();
        var result = UpdateService.CheckForUpdateAsync(source, auto: false).GetAwaiter().GetResult();
        if (!result.Ok)
        {
            if (json) WriteLine(JsonSerializer.Serialize(new { ok = false, error = result.Error }, UpdateService.CliJsonOptions));
            else WriteLine("检查更新失败：" + result.Error);
            return 1;
        }
        if (result.Notice == null)
        {
            if (json) WriteLine(JsonSerializer.Serialize(new { ok = true, upToDate = true, currentVersion = ToolInfo.Version }, UpdateService.CliJsonOptions));
            else WriteLine($"已是最新版本 {ToolInfo.Version}。");
            return 0;
        }
        var notice = result.Notice;
        if (!notice.Installable)
        {
            string err = "该版本没有可自动下载的更新包（需要 .exe 发布资产和 SHA-256）。";
            if (json) WriteLine(JsonSerializer.Serialize(new { ok = false, error = err, version = notice.AppVersion, releaseUrl = notice.ReleaseUrl }, UpdateService.CliJsonOptions));
            else WriteLine(err + " 发布页面：" + notice.ReleaseUrl);
            return 1;
        }
        try
        {
            string path = UpdateService.DownloadUpdateAsync(notice, source, null).GetAwaiter().GetResult();
            if (json)
            {
                WriteLine(JsonSerializer.Serialize(new
                {
                    ok = true,
                    upToDate = false,
                    version = notice.AppVersion,
                    path,
                    sha256 = notice.Sha256,
                    releaseUrl = notice.ReleaseUrl,
                }, UpdateService.CliJsonOptions));
            }
            else
            {
                WriteLine($"已下载并校验更新包：{path}");
            }
            return 0;
        }
        catch (Exception ex)
        {
            if (json) WriteLine(JsonSerializer.Serialize(new { ok = false, error = ex.Message }, UpdateService.CliJsonOptions));
            else WriteLine("下载更新失败：" + ex.Message);
            return 1;
        }
    }

    private static int RunOperation(string command, bool restart, bool forceClose, bool forceCompat, List<string> dirs, List<string> ids, bool prompt = false)
    {
        var overrideDirs = dirs.Count > 0 ? dirs : null;
        WriteLine(command == "inject" ? "正在检测 Codex 安装并执行注入…" : "正在检测 Codex 安装并执行恢复…");
        var stateBefore = PatchStateStore.Load();
        var preInstalls = PackageLocator.Locate(stateBefore, overrideDirs, forceCompat);
        if (command == "inject")
        {
            var targets = preInstalls.Where(i => ids.Count == 0 || ids.Contains(i.Id)).ToList();
            if (!targets.Any(i => i.SelectableForInject))
            {
                foreach (var i in targets) WriteLine($"{i.DisplayName} · {i.Compatibility} · {i.Reason}");
                WriteLine("没有通过全部验证的安装，未修改文件或配置。");
                return 1;
            }
        }
        if (!Elevation.IsElevated())
        {
            WriteLine("写入操作需要管理员权限");
            return 1;
        }
        Action<string> progressSink = line =>
        {
            int mark = line.IndexOf("] ", StringComparison.Ordinal);
            WriteLine(mark >= 0 ? line[(mark + 2)..] : line);
        };
        ModifierLog.Message += progressSink;
        try
        {
            var known = Injector.KnownExePaths(preInstalls, stateBefore);
            bool wasRunning = CodexProcesses.IsAppRunning(known);
            string? runningExe = wasRunning ? CodexProcesses.RunningMainExePath(known) : null;

            if (wasRunning)
            {
                if (!restart)
                {
                    WriteLine("Codex 正在运行。请先退出 Codex 后重试，或追加 --restart 让工具关闭并在操作后重新启动 Codex。");
                    return 1;
                }
                WriteLine("Codex 正在运行，正在请求其优雅退出…");
                int remaining = CodexProcesses.CloseAllGracefully(10000, known);
                if (remaining > 0 && forceClose)
                {
                    WriteLine($"仍有 {remaining} 个 Codex 进程未退出，按 --force-close 强制结束。");
                    remaining = CodexProcesses.KillAllAndWait(3000, known);
                }
                if (remaining > 0)
                {
                    WriteLine($"无法关闭 Codex（仍有 {remaining} 个进程）。请在 Codex 界面中手动退出后重试。");
                    return 1;
                }
                Thread.Sleep(500);
            }

            OperationResult result = command == "inject"
                ? Injector.Inject(new InjectOptions
                {
                    OverrideDirectories = overrideDirs,
                    TargetIds = ids.Count > 0 ? ids : null,
                    ForceCompat = forceCompat,
                })
                : Injector.Restore(new InjectOptions
                {
                    OverrideDirectories = overrideDirs,
                    ForceCompat = forceCompat,
                });

            WriteLine((result.Ok ? "RESULT: OK — " : "RESULT: FAILED — ") + result.Message);
            if (prompt && result.Ok && result.LaunchConfigured && DesktopLaunch.NeedsChoice(DesktopLaunch.ProtocolTarget()))
                WriteLine(DesktopLaunch.ChooseProtocolAsync(IntPtr.Zero).GetAwaiter().GetResult());

            if (result.Ok && restart)
            {
                var afterState = PatchStateStore.Load();
                var afterInstalls = PackageLocator.Locate(afterState, overrideDirs);
                AppActivator.RelaunchOperation(afterInstalls, runningExe, out string launchMessage);
                WriteLine("重启 Codex：" + launchMessage);
            }
            return result.Ok ? 0 : 1;
        }
        finally
        {
            ModifierLog.Message -= progressSink;
        }
    }
}
