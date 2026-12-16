using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

namespace CodexPlugIn.Core;

public static class AppActivator
{
    [ComImport]
    [Guid("2e941141-7f97-4756-ba1d-9decde894a3d")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IApplicationActivationManager
    {
        [PreserveSig]
        int ActivateApplication(
            [MarshalAs(UnmanagedType.LPWStr)] string appUserModelId,
            [MarshalAs(UnmanagedType.LPWStr)] string? arguments,
            uint options,
            out uint processId);

        [PreserveSig]
        int ActivateForFile(
            [MarshalAs(UnmanagedType.LPWStr)] string appUserModelId,
            IntPtr itemArray,
            [MarshalAs(UnmanagedType.LPWStr)] string verb,
            out uint processId);

        [PreserveSig]
        int ActivateForProtocol(
            [MarshalAs(UnmanagedType.LPWStr)] string appUserModelId,
            IntPtr itemArray,
            out uint processId);
    }

    public static bool Launch(CodexInstallation inst, out string message)
    {
        if (inst.IsAppx && !string.IsNullOrEmpty(inst.PackageFamilyName))
        {
            string aumid = inst.PackageFamilyName + "!App";
            try
            {
                var clsid = Type.GetTypeFromCLSID(new Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C"));
                if (clsid != null)
                {
                    var mgr = (IApplicationActivationManager?)Activator.CreateInstance(clsid);
                    if (mgr != null)
                    {
                        int hr = mgr.ActivateApplication(aumid, "", 0, out _);
                        if (hr >= 0)
                        {
                            message = "已启动 " + aumid;
                            return true;
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                ModifierLog.Warn("ActivateApplication 失败：" + ex.Message);
            }
            try
            {
                Process.Start(new ProcessStartInfo("explorer.exe", $"shell:AppsFolder\\{aumid}") { UseShellExecute = true });
                message = "已通过 shell:AppsFolder 启动 " + aumid;
                return true;
            }
            catch (Exception ex)
            {
                message = "启动 " + aumid + " 失败：" + ex.Message;
                return false;
            }
        }

        if (File.Exists(inst.ExePath))
        {
            try
            {
                Process.Start(new ProcessStartInfo(inst.ExePath) { UseShellExecute = true, WorkingDirectory = inst.AppDir });
                message = "已启动 " + inst.ExePath;
                return true;
            }
            catch (Exception ex)
            {
                message = "启动失败：" + ex.Message;
                return false;
            }
        }
        message = "找不到可执行文件：" + inst.ExePath;
        return false;
    }

    public static bool RelaunchOperation(bool inject, IReadOnlyCollection<string>? targetIds, PatchState? state,
        IReadOnlyList<CodexInstallation> installs, string? runningExe, Action<string> log, out string message)
    {
        if (inject && state != null)
        {
            var rec = state.Installs.FirstOrDefault(r =>
                string.Equals(r.Mode, CopyInjector.CopyMode, StringComparison.OrdinalIgnoreCase) &&
                (targetIds == null || targetIds.Count == 0 || targetIds.Contains(r.Id, StringComparer.OrdinalIgnoreCase)));
            if (rec != null) return CopyInjector.LaunchViaEntry(rec, log, out message);
        }
        var target = PickForRelaunch(installs, runningExe);
        if (target == null)
        {
            message = "未找到可启动的安装";
            return false;
        }
        return Launch(target, out message);
    }

    /// <summary>Picks the best installation to relaunch (prefers the exe that was running, then current-user package, then any).</summary>
    public static CodexInstallation? PickForRelaunch(IReadOnlyList<CodexInstallation> installs, string? runningExePath)
    {
        if (!string.IsNullOrWhiteSpace(runningExePath))
        {
            string norm = PackageLocator.NormalizePath(runningExePath);
            var match = installs.FirstOrDefault(i => string.Equals(PackageLocator.NormalizePath(i.ExePath), norm, StringComparison.OrdinalIgnoreCase));
            if (match != null) return match;
        }
        return installs.FirstOrDefault(i => i.CurrentUserRegistered && i.IsAppx)
            ?? installs.FirstOrDefault(i => i.State == InstallState.Injected || i.State == InstallState.Ready)
            ?? installs.FirstOrDefault();
    }
}
