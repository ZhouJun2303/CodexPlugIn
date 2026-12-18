using System.IO;
using System.Text;

namespace CodexPlugIn.Core;

public sealed class OperationResult
{
    public bool Ok { get; set; }
    public bool LaunchConfigured { get; set; }
    public string Message { get; set; } = "";
    public List<string> Lines { get; set; } = new();

    public static OperationResult Success(string message, List<string>? lines = null)
        => new() { Ok = true, Message = message, Lines = lines ?? new List<string>() };

    public static OperationResult Failure(string message, List<string>? lines = null)
        => new() { Ok = false, Message = message, Lines = lines ?? new List<string>() };
}

public sealed class InjectOptions
{
    public IReadOnlyList<string>? OverrideDirectories { get; set; }
    public IReadOnlyCollection<string>? TargetIds { get; set; }
    public bool ForceCompat { get; set; }
    public bool SkipPolicy { get; set; }
}

public static class Injector
{
    public static OperationResult Inject(InjectOptions? options = null, CancellationToken cancellationToken = default)
    {
        options ??= new InjectOptions();
        var lines = new List<string>();
        void L(string m) { lines.Add(m); try { ModifierLog.Info(m); } catch { } }
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            var state = PatchStateStore.Load() ?? new PatchState();
            var installs = PackageLocator.Locate(state, options.OverrideDirectories, options.ForceCompat);
            if (installs.Count == 0)
            {
                string msg = "未检测到 Codex 桌面端安装（OpenAI.Codex）。";
                ModifierLog.Warn(msg);
                return OperationResult.Failure(msg, lines);
            }
            if (CodexProcesses.IsAppRunning(KnownExePaths(installs, state)))
            {
                string msg = "Codex 正在运行，请先退出 Codex 后再注入。";
                ModifierLog.Warn(msg);
                return OperationResult.Failure(msg, lines);
            }
            var targets = installs.Where(i => i.SelectableForInject &&
                (options.TargetIds == null || options.TargetIds.Contains(i.Id))).ToList();
            var already = installs.Where(i => i.State == InstallState.Injected).ToList();

            foreach (var inst in installs.Where(i => i.State != InstallState.Ready && i.State != InstallState.Injected))
                L($"跳过 {inst.DisplayName}：{inst.StateLabel} — {inst.Reason}");
            foreach (var inst in already)
                L($"已注入，无需重复操作：{inst.DisplayName}");

            if (targets.Count == 0)
            {
                string msg = already.Count > 0
                    ? "受支持的 Codex 安装已注入，可在主界面点击「重新注入」更新插件。"
                    : "没有可注入的受支持安装：" + string.Join("；", installs.Select(i => $"{i.DisplayName}: {i.Reason}"));
                ModifierLog.Warn(msg);
                return OperationResult.Failure(msg, lines);
            }

            if (!MonitorInstall.TryCopy(out string monitorMessage))
            {
                L(monitorMessage);
                ModifierLog.Warn("注入前安装桌面监控失败：" + monitorMessage);
                return OperationResult.Failure("无法安装桌面监控程序，未开始注入：" + monitorMessage, lines);
            }
            if (monitorMessage.Length > 0) L(monitorMessage);
            cancellationToken.ThrowIfCancellationRequested();

            try
            {
                if (ConfigRecovery.RecoverIfNeeded(L)) L("已清理上次运行残留的 config.toml 接管内容");
            }
            catch (Exception ex)
            {
                string msg = "检测到残留配置接管但无法安全清理：" + ex.Message;
                ModifierLog.Warn(msg);
                L(msg);
                return OperationResult.Failure(msg + "。请先检查 config.toml 与 CodexPlugIn 恢复记录。", lines);
            }

            ModifierLog.Info($"开始注入，目标 {targets.Count} 个安装");
            foreach (var inst in targets) ModifierLog.Info("目标：" + inst.DisplayName + " -> " + inst.InstallLocation);

            int okCount = 0;
            bool applyStorePolicy = false;
            string? directoryMessage = null;
            var errors = new List<string>();
            foreach (var target in targets)
            {
                cancellationToken.ThrowIfCancellationRequested();
                try
                {
                    var working = target;
                    if (working.Protected)
                    {
                        L($"检测到受系统保护的商店 MSIX：{working.DisplayName}");
                        working = WritablePackage.Migrate(working, state, options.ForceCompat, L);
                        L($"可写目录已就绪：{working.DisplayName} -> {working.InstallLocation}");
                    }
                    if (working.IsUnregisteredLayout)
                    {
                        var users = WritablePackage.InspectRegistrations();
                        L($"独立目录模式（暂存 {users.Staged}，其他用户安装 {users.OtherInstalled}）。不替换商店包。");
                        if (CodexProcesses.IsAppRunning([working.ExePath]))
                            throw new InvalidOperationException("请先退出独立目录中的 Codex。");
                    }
                    var rec = InjectOne(working, state, L, cancellationToken: cancellationToken);
                    state.Installs.RemoveAll(r => SameInstall(r, rec));
                    state.Installs.Add(rec);
                    PatchStateStore.Save(state);
                    okCount++;
                    L($"已注入：{working.DisplayName}（app.asar {Short(rec.PatchedAsarSha256)} / ChatGPT.exe {Short(rec.PatchedExeSha256)}）");
                    if (working.IsUnregisteredLayout)
                    {
                        working.State = InstallState.Injected;
                        try
                        {
                            directoryMessage = DesktopLaunch.Install(state, working);
                            L(directoryMessage);
                        }
                        catch (Exception ex)
                        {
                            string msg = "独立目录已注入，设置启动入口失败，可使用「修复启动入口」重试：" + ex.Message;
                            L(msg);
                            errors.Add(msg);
                        }
                    }
                    else applyStorePolicy = true;
                }
                catch (OperationCanceledException) { throw; }
                catch (Exception ex)
                {
                    ModifierLog.Error($"注入失败 {target.DisplayName}：{ex}");
                    L($"注入失败：{target.DisplayName} — {ex.Message}");
                    errors.Add($"{target.DisplayName}: {ex.Message}");
                }
            }

            var policyErrors = new List<string>();
            bool overrideDirs = options.OverrideDirectories != null && options.OverrideDirectories.Count > 0;
            if (applyStorePolicy && !overrideDirs && !options.SkipPolicy)
            {
                try
                {
                    if (state.Policy == null)
                    {
                        state.Policy = PolicyHelper.CaptureAndApply();
                        PatchStateStore.Save(state);
                        L($"已设置更新屏蔽策略：HKLM\\{PolicyHelper.SubKeyPath}\\{PolicyHelper.ValueName} = {PolicyHelper.BlockedValue}（{PolicyHelper.Describe(state.Policy)}）");
                    }
                    else
                    {
                        PolicyHelper.ForceBlocked();
                        L($"已确认更新屏蔽策略生效（{PolicyHelper.Describe(state.Policy)}）");
                    }
                    ModifierLog.Info($"更新屏蔽策略已生效（{PolicyHelper.Describe(state.Policy)}）");
                }
                catch (Exception ex)
                {
                    string msg = "设置更新屏蔽策略失败：" + ex.Message;
                    ModifierLog.Error(msg + " " + ex);
                    L(msg);
                    policyErrors.Add(msg);
                }
            }

            if (errors.Count == 0 && policyErrors.Count == 0)
            {
                string detail = directoryMessage ?? "关闭并重新启动 Codex 后生效；之后每次启动都会自动生效。";
                var success = OperationResult.Success($"注入成功（{okCount} 个安装）。{detail}", lines);
                success.LaunchConfigured = directoryMessage != null;
                return success;
            }
            var allErrors = errors.Concat(policyErrors).ToList();
            return OperationResult.Failure($"注入未完全成功：成功 {okCount} 个，失败 {errors.Count + policyErrors.Count} 项。{string.Join("；", allErrors)}", lines);
        }
        catch (OperationCanceledException)
        {
            ModifierLog.Info("注入已取消");
            lines.Add("注入已取消，已完成的部分会保留记录。");
            return OperationResult.Failure("注入已取消，已完成的部分会保留记录。", lines);
        }
        catch (Exception ex)
        {
            ModifierLog.Error("注入异常：" + ex);
            return OperationResult.Failure("注入异常：" + ex.Message, lines);
        }
    }

    internal static List<(CodexInstallation Install, InstalledPatchRecord Record)> CheckReinjectTargets(
        PatchState? state, IReadOnlyList<CodexInstallation> installs, IReadOnlyCollection<string> ids)
    {
        if (state == null || ids.Count == 0)
            throw new InvalidOperationException("没有选中已注入的安装。");
        var targets = new List<(CodexInstallation, InstalledPatchRecord)>();
        foreach (var id in ids.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            var inst = installs.SingleOrDefault(i => i.Id == id);
            if (inst == null || !inst.SelectableForReinject)
                throw new InvalidOperationException("所选安装已变化或需要恢复，请重新检测。");
            var rec = state.Installs.SingleOrDefault(r => SameInstall(r, inst));
            bool resumableReinject = rec != null && rec.Mode == "inplace" &&
                rec.Status == "pending" && rec.Reinjecting;
            if (rec == null || rec.Mode != "inplace" ||
                (rec.Status != "injected" && !resumableReinject) || rec.Id != id ||
                !LegacyCopy.Same(rec.AsarPath, inst.AsarPath) || !LegacyCopy.Same(rec.ExePath, inst.ExePath))
                throw new InvalidDataException("所选安装与注入记录不匹配，请重新检测。");
            if (!resumableReinject &&
                (rec.PatchedAsarSha256 != inst.AsarSha256 || rec.PatchedExeSha256 != inst.ExeSha256))
                throw new InvalidDataException("所选安装与注入记录不匹配，请重新检测。");
            ValidateRestoreSource(rec);
            ValidateRestore(rec);
            targets.Add((inst, rec));
        }
        return targets;
    }

    internal static OperationResult Reinject(IReadOnlyCollection<string> ids, CancellationToken cancellationToken = default)
    {
        var lines = new List<string>();
        void L(string message) { lines.Add(message); ModifierLog.Info(message); }
        int completed = 0;
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            var state = PatchStateStore.Load() ?? throw new InvalidOperationException("未找到注入记录。");
            var installs = PackageLocator.Locate(state);
            var targets = CheckReinjectTargets(state, installs, ids);
            if (targets.Any(t => t.Install.IsUnregisteredLayout)) WritablePackage.InspectRegistrations();
            if (!MonitorInstall.TryCopy(out string monitorMessage))
            {
                L(monitorMessage);
                ModifierLog.Warn("重新注入前安装桌面监控失败：" + monitorMessage);
                return OperationResult.Failure("无法安装桌面监控程序，未开始重新注入：" + monitorMessage, lines);
            }
            if (monitorMessage.Length > 0) L(monitorMessage);
            var known = KnownExePaths(installs, state);
            foreach (var (inst, rec) in targets)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (CodexProcesses.IsAppRunning(known))
                    throw new InvalidOperationException("Codex 正在运行，请退出后重新注入。");
                // Only restore the selected files. Keep the original backup,
                // shortcuts, policy and other installation records in place.
                L("重新注入：" + inst.DisplayName);
                rec.Status = "pending";
                rec.Reinjecting = true;
                PatchStateStore.Save(state);
                RestoreOne(rec, L, cancellationToken);
                PackageLocator.Evaluate(inst, null, forceCompat: false);
                if (!inst.SelectableForInject || inst.AsarSha256 != rec.OriginalAsarSha256 ||
                    inst.ExeSha256 != rec.OriginalExeSha256)
                    throw new InvalidDataException("恢复后的安装未通过原始构建校验：" + inst.Reason);
                InjectOne(inst, state, L, reuseBackup: true, reinjecting: true,
                    cancellationToken: cancellationToken);
                PatchStateStore.Save(state);
                completed++;
                L("重新注入完成：" + inst.DisplayName);
            }
            return OperationResult.Success($"已重新注入 {completed} 个安装。原始备份和启动入口已保留。", lines);
        }
        catch (OperationCanceledException)
        {
            ModifierLog.Info("重新注入已取消");
            lines.Add($"重新注入已取消，已完成 {completed} 个安装。");
            return OperationResult.Failure($"重新注入已取消，已完成 {completed} 个安装。", lines);
        }
        catch (Exception ex)
        {
            ModifierLog.Error("重新注入失败：" + ex);
            return OperationResult.Failure($"重新注入中止，已完成 {completed} 个安装。{ex.Message}", lines);
        }
    }

    private static InstalledPatchRecord InjectOne(CodexInstallation inst, PatchState state, Action<string> L,
        bool reuseBackup = false, bool reinjecting = false, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (inst.Protected || !inst.SelectableForInject)
            throw new InvalidOperationException("未通过安装及更新控制验证");
        var manifest = inst.Manifest ?? throw new InvalidOperationException("没有匹配的版本清单");
        if (inst.IsCompatibleBuild) L($"Codex {manifest.AboutVersion} · {inst.Compatibility}");
        L($"读取并校验原始文件：{inst.DisplayName}");
        byte[] origAsar = File.ReadAllBytes(inst.AsarPath);
        byte[] origExe = File.ReadAllBytes(inst.ExePath);
        string asarSha = AsarUtil.Sha256Hex(origAsar);
        string exeSha = AsarUtil.Sha256Hex(origExe);
        if (asarSha != manifest.OriginalAsarSha256 || exeSha != manifest.OriginalExeSha256)
            throw new InvalidOperationException("源文件哈希已变化，拒绝注入");

        var runtimeFiles = RuntimeResources.LoadAll();
        foreach (var req in RuntimeResources.RequiredFiles)
        {
            if (!runtimeFiles.ContainsKey(req) || runtimeFiles[req].Length == 0)
                throw new InvalidOperationException("工具内嵌运行时资源缺失：" + req);
        }

        L("正在构建补丁（app.asar + Electron 完整性资源）…");
        var built = PatchBuilder.Build(origAsar, origExe, manifest, runtimeFiles);
        cancellationToken.ThrowIfCancellationRequested();

        string backupDir = "", backupAsar = "", backupExe = "";
        string asarSddl = "", exeSddl = "";
        {
            string safeId = SafeDirName(inst.Id);
            backupDir = Path.Combine(ModifierLog.DataDir, "backup", safeId);
            backupAsar = Path.Combine(backupDir, "app.asar");
            backupExe = Path.Combine(backupDir, "ChatGPT.exe");
            if (!reuseBackup)
            {
                Directory.CreateDirectory(backupDir);
                WriteFileAtomic(backupAsar, origAsar);
                WriteFileAtomic(backupExe, origExe);
            }
            VerifyOnDisk(backupAsar, asarSha, "app.asar 备份");
            VerifyOnDisk(backupExe, exeSha, "ChatGPT.exe 备份");
            L(reuseBackup ? "已复核并保留原始备份。" : "已备份原始 app.asar 与 ChatGPT.exe 到 " + backupDir);
            asarSddl = AclHelper.CaptureSddl(inst.AsarPath);
            exeSddl = AclHelper.CaptureSddl(inst.ExePath);
        }

        var rec = new InstalledPatchRecord
        {
            Id = inst.Id,
            Source = inst.Source,
            PackageFullName = inst.PackageFullName,
            PackageFamilyName = inst.PackageFamilyName,
            Version = inst.Version,
            InstallLocation = inst.InstallLocation,
            AppDir = inst.AppDir,
            ExePath = inst.ExePath,
            AsarPath = inst.AsarPath,
            BackupDir = backupDir,
            BackupAsar = backupAsar,
            BackupExe = backupExe,
            ManifestId = manifest.Id,
            OriginalAsarSha256 = asarSha,
            OriginalExeSha256 = exeSha,
            PatchedAsarSha256 = built.PatchedAsarSha256,
            PatchedExeSha256 = built.PatchedExeSha256,
            PatchedHeaderSha256 = built.NewHeaderSha256,
            AsarAttributes = File.GetAttributes(inst.AsarPath),
            ExeAttributes = File.GetAttributes(inst.ExePath),
            AsarWrittenUtc = File.GetLastWriteTimeUtc(inst.AsarPath),
            ExeWrittenUtc = File.GetLastWriteTimeUtc(inst.ExePath),
            OriginalAsarSize = origAsar.LongLength,
            OriginalExeSize = origExe.LongLength,
            PatchedAsarSize = built.PatchedAsarSize,
            PatchedExeSize = built.PatchedExeSize,
            AsarSddl = asarSddl,
            ExeSddl = exeSddl,
            Mode = "inplace",
            Status = "pending",
            Reinjecting = reinjecting,
        };

        // Persist the pending record (with backups + ACL snapshot) before touching the installation.
        state.Installs.RemoveAll(r => SameInstall(r, rec));
        state.Installs.Add(rec);
        PatchStateStore.Save(state);

        bool asarTouched = false;
        bool exeTouched = false;
        try
        {
            L("写入 app.asar（修补后的体积 " + built.PatchedAsarSize + " 字节）…");
            asarTouched = true;
            AclHelper.WithWriteAccess(inst.AsarPath, asarSddl, () =>
                AclHelper.WriteInPlace(inst.AsarPath, built.PatchedAsar, asarSddl, cancellationToken));
            VerifyOnDisk(inst.AsarPath, built.PatchedAsarSha256, "app.asar");

            cancellationToken.ThrowIfCancellationRequested();
            L("写入 ChatGPT.exe 完整性资源…");
            exeTouched = true;
            AclHelper.WithWriteAccess(inst.ExePath, exeSddl, () =>
                AclHelper.WriteInPlace(inst.ExePath, built.PatchedExe, exeSddl, cancellationToken));
            VerifyOnDisk(inst.ExePath, built.PatchedExeSha256, "ChatGPT.exe");

            VerifyAclRestored(inst.AsarPath, asarSddl, "app.asar", L);
            VerifyAclRestored(inst.ExePath, exeSddl, "ChatGPT.exe", L);

            rec.Status = "injected";
            rec.Reinjecting = false;
            rec.InjectedAt = DateTime.UtcNow.ToString("o");
            return rec;
        }
        catch
        {
            L("写入失败，正在回滚…");
            try
            {
                if (asarTouched)
                {
                    AclHelper.WithWriteAccess(inst.AsarPath, asarSddl, () =>
                        AclHelper.WriteInPlace(inst.AsarPath, origAsar, asarSddl, CancellationToken.None));
                    VerifyOnDisk(inst.AsarPath, asarSha, "app.asar");
                }
            }
            catch (Exception rex) { L("回滚 app.asar 失败：" + rex.Message); ModifierLog.Error("回滚 app.asar 失败：" + rex); }
            try
            {
                if (exeTouched)
                {
                    AclHelper.WithWriteAccess(inst.ExePath, exeSddl, () =>
                        AclHelper.WriteInPlace(inst.ExePath, origExe, exeSddl, CancellationToken.None));
                    VerifyOnDisk(inst.ExePath, exeSha, "ChatGPT.exe");
                }
            }
            catch (Exception rex) { L("回滚 ChatGPT.exe 失败：" + rex.Message); ModifierLog.Error("回滚 ChatGPT.exe 失败：" + rex); }

            bool rolledBack = SafeHash(inst.AsarPath) == asarSha && SafeHash(inst.ExePath) == exeSha;
            if (rolledBack)
            {
                bool metadataOk = true;
                try { RestoreMetadata(inst.AsarPath, rec.AsarAttributes, rec.AsarWrittenUtc); }
                catch (Exception rex) { metadataOk = false; L("回滚 app.asar 元数据失败：" + rex.Message); }
                try { RestoreMetadata(inst.ExePath, rec.ExeAttributes, rec.ExeWrittenUtc); }
                catch (Exception rex) { metadataOk = false; L("回滚 ChatGPT.exe 元数据失败：" + rex.Message); }
                bool aclOk = EnsureAclMatches(inst.AsarPath, asarSddl, "app.asar", L) &&
                    EnsureAclMatches(inst.ExePath, exeSddl, "ChatGPT.exe", L);
                if (metadataOk && aclOk)
                {
                    state.Installs.RemoveAll(r => SameInstall(r, rec));
                    try { PatchStateStore.Save(state); } catch { /* ignore */ }
                }
                else
                {
                    rec.Status = "pending";
                    try { PatchStateStore.Save(state); } catch { /* keep pending record */ }
                    L("原始文件内容已还原，但 ACL/属性未完全恢复；保留恢复记录以便重试恢复。");
                }
            }
            else
            {
                L("未能完全回滚注入文件；保留未完成记录，请执行恢复以校验并还原备份。");
                try { PatchStateStore.Save(state); } catch { /* pending record already persisted */ }
            }
            throw;
        }
    }

    private static bool EnsureAclMatches(string path, string originalSddl, string label, Action<string> L)
    {
        if (string.IsNullOrWhiteSpace(originalSddl)) return true;
        try
        {
            if (AclHelper.SameSddl(AclHelper.CaptureSddl(path), originalSddl))
                return true;
            AclHelper.RestoreSddl(path, originalSddl);
            if (AclHelper.SameSddl(AclHelper.CaptureSddl(path), originalSddl))
                return true;
            L($"{label} 的 ACL 未能还原到注入前状态");
            return false;
        }
        catch (Exception ex)
        {
            L($"{label} 的 ACL 还原/复核失败：{ex.Message}");
            return false;
        }
    }

    private static void VerifyAclRestored(string path, string originalSddl, string label, Action<string> L)
    {
        try
        {
            string cur = AclHelper.CaptureSddl(path);
            if (!AclHelper.SameSddl(cur, originalSddl))
                L($"提示：{label} 写入后 ACL 与注入前记录存在规范形式差异（如后续恢复异常请检查日志）");
        }
        catch (Exception ex)
        {
            L($"提示：{label} ACL 复核失败：{ex.Message}");
        }
    }

    private static void VerifyOnDisk(string path, string expectedSha, string label)
    {
        string actual = AsarUtil.Sha256File(path);
        if (!string.Equals(actual, expectedSha, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException($"{label} 写入后哈希校验失败（期望 {Short(expectedSha)}，实际 {Short(actual)}）");
    }

    private static string SafeHash(string path)
    {
        try { return File.Exists(path) ? AsarUtil.Sha256File(path) : ""; }
        catch { return ""; }
    }

    // ---------- Restore ----------

    public static OperationResult Restore(InjectOptions? options = null, CancellationToken cancellationToken = default)
    {
        options ??= new InjectOptions();
        var lines = new List<string>();
        void L(string m) { lines.Add(m); try { ModifierLog.Info(m); } catch { } }
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            var state = PatchStateStore.Load();
            var installs = PackageLocator.Locate(state, options.OverrideDirectories, options.ForceCompat);
            if (CodexProcesses.IsAppRunning(KnownExePaths(installs, state)))
            {
                string msg = "Codex 正在运行，请先退出 Codex 后再恢复。";
                ModifierLog.Warn(msg);
                return OperationResult.Failure(msg, lines);
            }

            if (state == null || (state.Installs.Count == 0 && state.Policy == null && state.Launch == null))
            {
                bool cfg = false;
                try { cfg = ConfigRecovery.RecoverIfNeeded(L); }
                catch (Exception ex) { L("清理配置叠加失败：" + ex.Message); return OperationResult.Failure("清理配置叠加失败：" + ex.Message, lines); }
                L("没有注入记录，无需恢复。");
                return OperationResult.Success(cfg ? "没有注入记录；已清理残留的配置叠加。" : "没有注入记录，无需恢复。", lines);
            }

            // Complete both backup checks before touching any installation, policy or profile.
            foreach (var r in state.Installs.Where(r => r.Mode == "inplace")) ValidateRestore(r);
            int restoredCount = 0;
            bool installsChanged = false;
            bool canceled = false;
            var restoredRecords = new List<InstalledPatchRecord>();
            foreach (var rec in state.Installs.ToList())
            {
                if (cancellationToken.IsCancellationRequested) { canceled = true; break; }
                try
                {
                    RestoreOne(rec, L, cancellationToken);
                    state.Installs.Remove(rec);
                    restoredRecords.Add(rec);
                    installsChanged = true;
                    restoredCount++;
                }
                catch (OperationCanceledException)
                {
                    canceled = true;
                    break;
                }
                catch (Exception ex)
                {
                    ModifierLog.Error($"恢复失败 {rec.InstallLocation}：{ex}");
                    L($"恢复失败 {rec.InstallLocation}：{ex.Message}");
                }
            }

            if (installsChanged) PatchStateStore.Save(state);
            if (canceled)
            {
                L($"恢复已取消，已处理 {restoredCount} 个安装。");
                return OperationResult.Failure($"恢复已取消，已完成 {restoredCount} 个安装。可稍后继续恢复。", lines);
            }
            if (state.Installs.Count != 0)
                return OperationResult.Failure($"有 {state.Installs.Count} 个安装恢复失败，保留其恢复记录、策略和备份以便重试", lines);
            DesktopLaunch.Restore(state, L);
            bool policyOk = true;
            if (state.Policy != null)
            {
                try
                {
                    PolicyHelper.Restore(state.Policy);
                    L("已还原更新屏蔽策略（AutoDownload：" + PolicyHelper.Describe(state.Policy) + "）");
                    state.Policy = null;
                    PatchStateStore.Save(state);
                }
                catch (Exception ex)
                {
                    policyOk = false;
                    ModifierLog.Error("还原更新屏蔽策略失败：" + ex);
                    L("还原更新屏蔽策略失败：" + ex.Message);
                }
            }

            string configError = "";
            try
            {
                if (ConfigRecovery.RecoverIfNeeded(L)) L("已清理运行期间残留的 config.toml 接管内容");
            }
            catch (Exception ex)
            {
                configError = ex.Message;
                L("清理配置叠加失败：" + ex.Message);
            }

            bool allOk = policyOk && configError.Length == 0 && state.Installs.Count == 0 && state.Launch == null;
            if (allOk)
            {
                PatchStateStore.Delete();
                foreach (var record in restoredRecords.Where(r => r.Mode == "inplace"))
                {
                    try
                    {
                        File.Delete(record.BackupAsar);
                        File.Delete(record.BackupExe);
                        Directory.Delete(record.BackupDir, false);
                    }
                    catch (Exception ex) { L("已保留未清理的备份：" + ex.Message); }
                }
                return OperationResult.Success($"恢复完成，已处理 {restoredCount} 条安装记录。原始文件已校验，工具设置的启动入口已还原。", lines);
            }

            // Successfully restored installs have already been removed. Keep only
            // unresolved launch/policy/install records so a later inject is not
            // blocked by a configuration cleanup conflict.
            if (state.Installs.Count == 0 && state.Policy == null && state.Launch == null)
                PatchStateStore.Delete();
            else
                PatchStateStore.Save(state);

            var reasons = new List<string>();
            if (!policyOk) reasons.Add("更新屏蔽策略还原失败");
            if (configError.Length > 0) reasons.Add("config.toml 清理失败：" + configError);
            return OperationResult.Failure($"恢复未完全成功（已还原 {restoredCount} 个安装）：{string.Join("；", reasons)}。安装文件已还原，可重新注入；残留项可重试一键恢复。", lines);
        }
        catch (Exception ex)
        {
            ModifierLog.Error("恢复异常：" + ex);
            return OperationResult.Failure("恢复异常：" + ex.Message, lines);
        }
    }

    private static void RestoreOne(InstalledPatchRecord rec, Action<string> L, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        string label = !string.IsNullOrEmpty(rec.PackageFullName) ? rec.PackageFullName
            : (!string.IsNullOrEmpty(rec.InstallLocation) ? rec.InstallLocation : rec.Id);
        if (string.Equals(rec.Mode, "copy", StringComparison.OrdinalIgnoreCase))
        {
            LegacyCopy.Restore(rec, L);
            return;
        }
        L($"恢复安装：{label}");
        ValidateRestoreSource(rec);
        ValidateRestore(rec);
        RestoreFile(rec.AsarPath, rec.BackupAsar, rec.OriginalAsarSha256, rec.PatchedAsarSha256, rec.AsarSddl, "app.asar", L, cancellationToken);
        cancellationToken.ThrowIfCancellationRequested();
        RestoreFile(rec.ExePath, rec.BackupExe, rec.OriginalExeSha256, rec.PatchedExeSha256, rec.ExeSddl, "ChatGPT.exe", L, cancellationToken);
        RestoreMetadata(rec.AsarPath, rec.AsarAttributes, rec.AsarWrittenUtc);
        RestoreMetadata(rec.ExePath, rec.ExeAttributes, rec.ExeWrittenUtc);
    }

    private static void ValidateRestoreSource(InstalledPatchRecord rec)
    {
        if (WritablePackage.IsProtectedLocation(rec.AppDir) ||
            !LegacyCopy.Same(rec.BackupDir, Path.Combine(ModifierLog.DataDir, "backup", SafeDirName(rec.Id))) ||
            !LegacyCopy.Same(rec.BackupAsar, Path.Combine(rec.BackupDir, "app.asar")) ||
            !LegacyCopy.Same(rec.BackupExe, Path.Combine(rec.BackupDir, "ChatGPT.exe")))
            throw new InvalidDataException("备份目录不属于当前安装");
        var manifest = PatchManifest.MatchById(rec.ManifestId);
        if (manifest != null)
        {
            if (manifest.OriginalExeSha256 != rec.OriginalExeSha256 ||
                manifest.OriginalAsarSha256 != rec.OriginalAsarSha256)
                throw new InvalidDataException("无法验证原安装或备份来源");
            return;
        }
        ValidateCompatibleBackup(rec, WritablePackage.VerifyPublisher);
    }

    internal static void ValidateCompatibleBackup(InstalledPatchRecord rec, Action<string> verifyPublisher)
    {
        // Re-establish trust from the original signed backup, even after a restart.
        // A newer tool may already have an exact manifest for this build.
        var original = new CodexInstallation
        {
            Version = rec.Version, AsarPath = rec.BackupAsar, ExePath = rec.BackupExe,
            AsarSha256 = rec.OriginalAsarSha256, ExeSha256 = rec.OriginalExeSha256,
        };
        PackageLocator.EvaluateOriginal(original, false, verifyPublisher);
        if (original.Manifest == null || rec.ManifestId != PatchManifest.CompatibilityId(original) ||
            original.Manifest.OriginalAsarSize != rec.OriginalAsarSize ||
            original.Manifest.OriginalExeSize != rec.OriginalExeSize)
            throw new InvalidDataException("无法验证兼容构建的原始备份。" + original.Reason);
    }

    private static void RestoreMetadata(string path, FileAttributes? attributes, DateTime? written)
    {
        if (written.HasValue) File.SetLastWriteTimeUtc(path, written.Value);
        if (attributes.HasValue) File.SetAttributes(path, attributes.Value);
    }

    internal static void ValidateRestore(InstalledPatchRecord rec)
    {
        if (rec.Mode != "inplace" || !Path.IsPathFullyQualified(rec.AppDir) ||
            !Path.IsPathFullyQualified(rec.BackupDir) ||
            !LegacyCopy.Same(rec.ExePath, Path.Combine(rec.AppDir, "ChatGPT.exe")) ||
            !LegacyCopy.Same(rec.AsarPath, Path.Combine(rec.AppDir, "resources", "app.asar")))
            throw new InvalidDataException("恢复路径不匹配");
        void Check(string target, string backup, string original, string patched)
        {
            if (!LegacyCopy.Same(backup, Path.Combine(rec.BackupDir, Path.GetFileName(target))) ||
                !File.Exists(backup) || AsarUtil.Sha256File(backup) != original)
                throw new InvalidDataException("备份缺失或校验失败：" + backup);
            if (!File.Exists(target)) throw new IOException("原安装已移除：" + target);
            var current = AsarUtil.Sha256File(target);
            if (current != original && current != patched)
                throw new IOException("文件已被外部修改，停止恢复：" + target);
        }
        Check(rec.AsarPath, rec.BackupAsar, rec.OriginalAsarSha256, rec.PatchedAsarSha256);
        Check(rec.ExePath, rec.BackupExe, rec.OriginalExeSha256, rec.PatchedExeSha256);
    }

    public static List<string> KnownExePaths(IEnumerable<CodexInstallation>? installs, PatchState? state)
    {
        var list = new List<string>();
        if (installs != null)
        {
            foreach (var i in installs)
                if (!string.IsNullOrWhiteSpace(i.ExePath)) list.Add(i.ExePath);
        }
        if (state != null)
        {
            foreach (var r in state.Installs)
            {
                if (!string.IsNullOrWhiteSpace(r.CopyExePath)) list.Add(r.CopyExePath);
                if (!string.IsNullOrWhiteSpace(r.ExePath)) list.Add(r.ExePath);
            }
        }
        return list;
    }

    private static void RestoreFile(string targetPath, string backupPath, string originalSha, string patchedSha,
        string originalSddl, string label, Action<string> L, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (!File.Exists(targetPath))
        {
            throw new IOException($"恢复过程中目标丢失：{targetPath}");
        }
        if (!File.Exists(backupPath))
            throw new FileNotFoundException($"{label} 备份文件缺失：{backupPath}");
        byte[] original = File.ReadAllBytes(backupPath);
        string backupSha = AsarUtil.Sha256Hex(original);
        if (!string.Equals(backupSha, originalSha, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException($"{label} 备份校验失败：{backupPath}");

        string currentSha = AsarUtil.Sha256File(targetPath);
        if (!string.Equals(currentSha, originalSha, StringComparison.OrdinalIgnoreCase))
        {
            if (!string.Equals(currentSha, patchedSha, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException($"恢复期间 {label} 已变化，停止写入");
            cancellationToken.ThrowIfCancellationRequested();
            L($"写入原始 {label}…");
            AclHelper.WithWriteAccess(targetPath, originalSddl, () =>
                AclHelper.WriteInPlace(targetPath, original, originalSddl, cancellationToken));
            VerifyOnDisk(targetPath, originalSha, label);
            L($"已还原 {label}（哈希 {Short(originalSha)}）");
        }
        else
        {
            L($"{label} 内容已是原始版本");
        }

        cancellationToken.ThrowIfCancellationRequested();
        if (!string.IsNullOrWhiteSpace(originalSddl))
        {
            string cur = AclHelper.CaptureSddl(targetPath);
            if (!string.Equals(cur, originalSddl, StringComparison.OrdinalIgnoreCase))
            {
                AclHelper.RestoreSddl(targetPath, originalSddl);
                string after = AclHelper.CaptureSddl(targetPath);
                if (!string.Equals(after, originalSddl, StringComparison.OrdinalIgnoreCase))
                    throw new IOException($"{label} 权限还原校验失败");
                else
                    L($"已恢复 {label} 的 ACL/所有者");
            }
        }
    }

    private static bool SameInstall(InstalledPatchRecord rec, InstalledPatchRecord other)
        => string.Equals(rec.Id, other.Id, StringComparison.OrdinalIgnoreCase) ||
           string.Equals(PackageLocator.NormalizePath(rec.AsarPath), PackageLocator.NormalizePath(other.AsarPath), StringComparison.OrdinalIgnoreCase);

    private static bool SameInstall(InstalledPatchRecord rec, CodexInstallation inst)
        => string.Equals(rec.Id, inst.Id, StringComparison.OrdinalIgnoreCase) ||
           string.Equals(PackageLocator.NormalizePath(rec.AsarPath), PackageLocator.NormalizePath(inst.AsarPath), StringComparison.OrdinalIgnoreCase);

    internal static string SafeDirName(string id)
    {
        var sb = new StringBuilder();
        foreach (char c in id)
            sb.Append(char.IsLetterOrDigit(c) || c == '-' || c == '_' || c == '.' ? c : '_');
        string name = sb.ToString().Trim('.', '_');
        if (name.Length == 0) name = "install";
        if (name.Length > 80) name = name[..80];
        return name;
    }

    private static void WriteFileAtomic(string path, byte[] data)
    {
        string tmp = path + ".tmp-" + Environment.ProcessId;
        File.WriteAllBytes(tmp, data);
        File.Move(tmp, path, true);
    }

    private static string Short(string sha) => string.IsNullOrEmpty(sha) ? "?" : sha[..Math.Min(12, sha.Length)] + "…";
}
