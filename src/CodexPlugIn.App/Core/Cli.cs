using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace CodexPlugIn.Core;

public static class Cli
{
    [DllImport("kernel32.dll")]
    private static extern bool AttachConsole(int processId);

    private static void WriteLine(string text = "")
    {
        try { Console.WriteLine(text); } catch { /* no console attached */ }
    }

    private static void EnsureConsole()
    {
        try
        {
            if (!Console.IsOutputRedirected) AttachConsole(-1);
            var enc = new UTF8Encoding(false);
            try { Console.OutputEncoding = enc; } catch { }
            var stdout = Console.OpenStandardOutput();
            if (stdout != null && stdout != Stream.Null)
            {
                Console.SetOut(new StreamWriter(stdout, enc) { AutoFlush = true });
            }
        }
        catch { /* ignore */ }
    }

    public static int Run(string[] args)
    {
        EnsureConsole();
        string command = "";
        bool restart = false, forceClose = false, skipPolicy = false, json = false;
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
                case "--launch": if (command.Length == 0) command = "launch"; break;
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
                case "--no-policy": skipPolicy = true; break;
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
                "status" => RunStatus(json, dirs),
                "launch" => RunLaunch(ids),
                "check-update" => RunCheckUpdate(json),
                "download-update" => RunDownloadUpdate(json),
                "apply-update" => UpdateService.ApplyUpdateHelper(applyPid, applyTarget ?? "", applySource, applyRelaunch, WriteLine),
                "inject" => RunOperation("inject", restart, forceClose, skipPolicy, dirs, ids),
                "restore" => RunOperation("restore", restart, forceClose, skipPolicy, dirs, ids),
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
        WriteLine("支持版本：" + PatchManifest.SupportedVersionsText);
        WriteLine("");
        WriteLine("用法：");
        WriteLine("  CodexPlugIn.exe                          打开图形界面");
        WriteLine("  CodexPlugIn.exe --inject [选项]          一键注入（自动检测并处理所有受支持的 Codex 安装）");
        WriteLine("  CodexPlugIn.exe --restore [选项]         一键恢复（还原文件、ACL、更新策略与 config.toml）");
        WriteLine("  CodexPlugIn.exe --launch [--id <安装 ID>] 启动已注入的 Codex 插件版副本（快捷方式使用，无需管理员权限）");
        WriteLine("  CodexPlugIn.exe --status [--json]        显示检测结果与注入状态");
        WriteLine("  CodexPlugIn.exe --self-test              运行内建自检（不修改任何安装）");
        WriteLine("  CodexPlugIn.exe --check-update [--json]  检查 GitHub 上的新版本（不下载）");
        WriteLine("  CodexPlugIn.exe --download-update [--json] 下载并校验最新版本更新包（不替换当前程序）");
        WriteLine("");
        WriteLine("选项：");
        WriteLine("  --restart        若 Codex 正在运行则先关闭（需优雅退出成功），操作完成后自动重启");
        WriteLine("  --force-close    与 --restart 同用：优雅退出超时后强制结束 Codex 进程");
        WriteLine("  --install-dir <目录>  仅对指定安装目录操作（可重复，用于测试/便携副本）");
        WriteLine("  --id <安装 ID>   仅操作指定安装 ID（可重复）");
        WriteLine("  --no-policy      跳过 Windows Store 更新屏蔽策略（排障用）");
        WriteLine("  --json           --status 以 JSON 输出");
    }

    private static int RunStatus(bool json, List<string> dirs)
    {
        var state = PatchStateStore.Load();
        var installs = PackageLocator.Locate(state, dirs.Count > 0 ? dirs : null);
        bool running = CodexProcesses.IsAppRunning(Injector.KnownExePaths(installs, state));
        int? policy = PolicyHelper.ReadCurrent();
        bool overlay = ConfigRecovery.HasOverlayMarker();

        if (json)
        {
            var payload = new
            {
                tool = ToolInfo.Name,
                version = ToolInfo.Version,
                supported = PatchManifest.All.Select(m => new { m.Version, m.AboutVersion, m.OriginalAsarSha256, m.OriginalExeSha256 }),
                running,
                updatePolicyAutoDownload = policy,
                overlayLeftover = overlay,
                patchStatePresent = state != null,
                patchStateInstalls = state?.Installs.Select(r => new { r.Id, r.Version, r.InstallLocation, r.Status, r.Mode, r.CopyAppDir }).ToArray(),
                installs = installs.Select(i => new
                {
                    i.Id, i.Source, i.PackageFullName, i.PackageFamilyName, i.Version, i.InstallLocation,
                    i.CurrentUserRegistered, state = i.State.ToString(), i.Reason, i.AsarSha256, i.ExeSha256,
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
        WriteLine("支持版本：" + PatchManifest.SupportedVersionsText);
        WriteLine($"Codex 运行中：{(running ? "是" : "否")}");
        WriteLine($"更新屏蔽策略 AutoDownload：{(policy.HasValue ? policy.Value.ToString() : "未设置")}{(policy == 2 ? "（已屏蔽更新）" : "")}");
        WriteLine($"patch-state.json：{(state == null ? "不存在" : $"存在（{state.Installs.Count} 个安装记录，策略快照{(state.Policy == null ? "无" : "有")}）")}");
        WriteLine($"config.toml 残留接管：{(overlay ? "是（可执行 --restore 清理）" : "否")}");
        WriteLine($"检测到 {installs.Count} 个 Codex 安装：");
        foreach (var i in installs)
        {
            WriteLine($"  - [{i.StateLabel}] {i.DisplayName}");
            WriteLine($"      版本: {(string.IsNullOrEmpty(i.Version) ? "未知" : i.Version)}  来源: {i.Source}  当前用户注册: {(i.CurrentUserRegistered ? "是" : "否")}");
            WriteLine($"      路径: {i.InstallLocation}");
            WriteLine($"      app.asar: {ShortSha(i.AsarSha256)}  ChatGPT.exe: {ShortSha(i.ExeSha256)}");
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

    private static int RunLaunch(List<string> ids)
    {
        var state = PatchStateStore.Load();
        var copies = state?.Installs
            .Where(r => string.Equals(r.Mode, CopyInjector.CopyMode, StringComparison.OrdinalIgnoreCase))
            .ToList() ?? new List<InstalledPatchRecord>();
        var rec = ids.Count > 0
            ? copies.FirstOrDefault(r => ids.Contains(r.Id, StringComparer.OrdinalIgnoreCase))
            : copies.FirstOrDefault();
        if (rec == null)
        {
            WriteLine("没有可启动的 Codex 插件版副本，请先执行一键注入。");
            return 1;
        }
        bool ok = CopyInjector.LaunchDirect(rec, out string message);
        WriteLine(message);
        return ok ? 0 : 1;
    }

    private static int RunOperation(string command, bool restart, bool forceClose, bool skipPolicy, List<string> dirs, List<string> ids)
    {
        if (!Elevation.IsElevated())
        {
            WriteLine("需要管理员权限：请允许 UAC 提权，或在管理员终端中运行。");
            return 1;
        }
        var overrideDirs = dirs.Count > 0 ? dirs : null;
        var stateBefore = PatchStateStore.Load();
        var preInstalls = PackageLocator.Locate(stateBefore, overrideDirs);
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
                CodexProcesses.KillAll(known);
                Thread.Sleep(1200);
                remaining = CodexProcesses.FindAppProcesses(known).Count(p => { try { return !p.HasExited; } catch { return false; } });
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
                SkipPolicy = skipPolicy,
            })
            : Injector.Restore(new InjectOptions
            {
                OverrideDirectories = overrideDirs,
                SkipPolicy = skipPolicy,
            });

        foreach (var line in result.Lines) WriteLine(line);
        WriteLine((result.Ok ? "RESULT: OK — " : "RESULT: FAILED — ") + result.Message);

        if (result.Ok && restart)
        {
            var afterState = PatchStateStore.Load();
            var afterInstalls = PackageLocator.Locate(afterState, overrideDirs);
            AppActivator.RelaunchOperation(command == "inject", ids, afterState, afterInstalls, runningExe,
                m => WriteLine(m), out string launchMessage);
            WriteLine("重启 Codex：" + launchMessage);
        }
        return result.Ok ? 0 : 1;
    }
}
