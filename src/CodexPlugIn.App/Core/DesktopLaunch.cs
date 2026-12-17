using Microsoft.Win32;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace CodexPlugIn.Core;

/// <summary>Per-user Shell registration for the retained desktop app. Never modify UserChoice or PATH.</summary>
internal sealed class DesktopLaunch
{
    private const string Scheme = @"Software\Classes\codex";
    private const string Command = Scheme + @"\shell\open\command";
    private const string AppPath = @"Software\Microsoft\Windows\CurrentVersion\App Paths\Codex.exe";
    private const string ProgId = "CodexPlugIn.CodexUrl";
    private const string Handler = @"Software\Classes\" + ProgId;
    private const string Capabilities = @"Software\CodexPlugIn\Capabilities";
    internal const string AppName = "Codex (CodexPlugIn)";
    internal const string ChoiceHint = "请在 Windows 的 CODEX 链接选择框中选「Codex」，再点「始终」或「设为默认值」。列表中的「ChatGPT」是商店版。";
    internal static string LayoutExe => Path.Combine(WritablePackage.LayoutRoot, "app", "ChatGPT.exe");
    private static readonly string[] Keys = [
        Scheme, Scheme + @"\shell", Scheme + @"\shell\open", Command, AppPath,
        Handler, Handler + @"\DefaultIcon", Handler + @"\shell", Handler + @"\shell\open", Handler + @"\shell\open\command",
        @"Software\CodexPlugIn", Capabilities, Capabilities + @"\URLAssociations", @"Software\RegisteredApplications",
    ];
    private readonly RegistryKey root;
    private readonly string exe;
    private readonly Dictionary<string, string> links;
    private readonly record struct Entry(string Id, string Key, string Name, string Data);
    private readonly Entry[] entries;

    internal DesktopLaunch(RegistryKey root, string exe, string desktop, string programs)
    {
        this.root = root;
        this.exe = exe;
        if (!Path.IsPathFullyQualified(desktop) || !Path.IsPathFullyQualified(programs))
            throw new DirectoryNotFoundException("找不到当前用户的桌面或开始菜单。");
        links = new() {
            ["desktop"] = Path.Combine(desktop, "Codex.lnk"),
            ["programs"] = Path.Combine(programs, "Codex.lnk"),
        };
        // Stop switch parsing and pass one quoted URI. Codex drops the entire
        // --single-argument launch if the forwarded URI isn't its sole final argument.
        string command = $"\"{exe}\" -- \"%1\"";
        entries = [
            new("scheme", Scheme, "", "URL:Codex"),
            new("protocol", Scheme, "URL Protocol", ""),
            new("command", Command, "", command),
            new("executable", AppPath, "", exe),
            new("folder", AppPath, "Path", Path.GetDirectoryName(exe)!),
            new("description", Handler, "", "URL:Codex"),
            new("handlerProtocol", Handler, "URL Protocol", ""),
            new("icon", Handler + @"\DefaultIcon", "", $"\"{exe}\",0"),
            new("open", Handler + @"\shell\open\command", "", command),
            new("name", Capabilities, "ApplicationName", AppName),
            new("about", Capabilities, "ApplicationDescription", "Codex 桌面端 · CodexPlugIn"),
            new("appIcon", Capabilities, "ApplicationIcon", $"\"{exe}\",0"),
            new("association", Capabilities + @"\URLAssociations", "codex", ProgId),
            new("registration", @"Software\RegisteredApplications", AppName, Capabilities),
        ];
    }

    internal static DesktopLaunch ForUser() => new(Registry.CurrentUser, LayoutExe,
        Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
        Environment.GetFolderPath(Environment.SpecialFolder.Programs));

    [DllImport("shell32.dll")]
    private static extern void SHChangeNotify(int eventId, uint flags, IntPtr item1, IntPtr item2);

    [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)]
    private static extern int AssocQueryStringW(uint flags, uint type, string assoc, string verb,
        StringBuilder result, ref uint length);

    internal static string ProtocolTarget()
    {
        uint length = 32768;
        var result = new StringBuilder((int)length);
        // ASSOCF_IS_PROTOCOL, ASSOCSTR_EXECUTABLE. A protected user choice can override HKCU\Classes.
        return AssocQueryStringW(0x1000, 2, "codex", "open", result, ref length) == 0 ? result.ToString() : "";
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct OpenAsInfo
    {
        public string Protocol;
        public IntPtr Class;
        public uint Flags;
    }

    [DllImport("shell32.dll", ExactSpelling = true)]
    private static extern int SHOpenWithDialog(IntPtr owner, [In] ref OpenAsInfo info);

    internal static bool NeedsChoice(string current) => !LegacyCopy.Same(current, LayoutExe);

    internal static async Task<bool> WaitForChoiceAsync(Func<string> resolve, int delayMs = 250)
    {
        // Windows may update the effective association after the picker has returned.
        for (int i = 0; i < 12; i++)
        {
            if (!NeedsChoice(resolve())) return true;
            await Task.Delay(delayMs).ConfigureAwait(false);
        }
        return !NeedsChoice(resolve());
    }

    internal static async Task<string> ChooseProtocolAsync(IntPtr owner)
    {
        const string ready = "codex:// 已指向独立目录。请让外部工具重新检测。";
        if (!NeedsChoice(ProtocolTarget())) return ready;
        try
        {
            // Ask for a protocol association only. Do not execute a URL or create a draft.
            const uint allowRegistration = 1, registerChoice = 2, urlProtocol = 0x40;
            var info = new OpenAsInfo { Protocol = "codex", Flags = allowRegistration | registerChoice | urlProtocol };
            int hr = SHOpenWithDialog(owner, ref info);
            if (hr == unchecked((int)0x800704C7)) return "已取消选择。桌面快捷方式可照常使用。";
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);
            return await WaitForChoiceAsync(ProtocolTarget).ConfigureAwait(false)
                ? ready
                : "尚未确认默认应用。可点击「设置 CODEX 默认应用」重新选择，桌面快捷方式可照常使用。";
        }
        catch (Exception ex)
        {
            ModifierLog.Warn("无法打开 CODEX 协议选择框：" + ex.Message);
            try
            {
                string uri = "ms-settings:defaultapps?registeredAppUser=" + Uri.EscapeDataString(AppName);
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(uri) { UseShellExecute = true });
            }
            catch (Exception settingsError) { ModifierLog.Warn("无法打开默认应用设置：" + settingsError.Message); }
            return "请在 Windows 设置 → 应用 → 默认应用中搜索 CODEX，并选择「Codex」。";
        }
    }

    internal static bool IsChosenHandler()
    {
        using var choice = Registry.CurrentUser.OpenSubKey(
            @"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\codex\UserChoice");
        return string.Equals(choice?.GetValue("ProgId") as string, ProgId, StringComparison.OrdinalIgnoreCase);
    }

    private LaunchValue Read(Entry e)
    {
        using var key = root.OpenSubKey(e.Key);
        object? value = key?.GetValue(e.Name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
        if (value == null) return new(null);
        if (value is not string data) throw new InvalidDataException("启动项类型异常，已保留：" + e.Key);
        return new(data, key!.GetValueKind(e.Name) == RegistryValueKind.ExpandString);
    }

    private void Write(Entry e, LaunchValue value)
    {
        using var key = root.CreateSubKey(e.Key);
        if (value.Data == null) key.DeleteValue(e.Name, false);
        else key.SetValue(e.Name, value.Data, value.Expand ? RegistryValueKind.ExpandString : RegistryValueKind.String);
        if (Read(e) != value) throw new IOException("启动项回读不匹配：" + e.Key);
    }

    private static byte[]? ReadLink(string path)
    {
        var file = new FileInfo(path);
        if (!file.Exists) return null;
        if (file.Attributes.HasFlag(FileAttributes.ReparsePoint) || file.Length > 1024 * 1024)
            throw new IOException("无法安全备份快捷方式：" + path);
        return File.ReadAllBytes(path);
    }

    private byte[] BuildLink()
    {
        string tmp = Path.Combine(Path.GetTempPath(), $"Codex-{Guid.NewGuid():N}.lnk");
        try
        {
            CodexShortcut.Create(tmp, exe);
            return File.ReadAllBytes(tmp);
        }
        finally { File.Delete(tmp); }
    }

    private static void WriteLink(string path, byte[]? bytes)
    {
        if (bytes == null) { File.Delete(path); return; }
        string tmp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllBytes(tmp, bytes);
            File.Move(tmp, path, true);
            if (!bytes.AsSpan().SequenceEqual(ReadLink(path))) throw new IOException("快捷方式回读失败：" + path);
        }
        finally { File.Delete(tmp); }
    }

    internal LaunchSnapshot Capture()
    {
        var snapshot = new LaunchSnapshot();
        foreach (string key in Keys)
        {
            using var existing = root.OpenSubKey(key);
            if (existing == null) snapshot.CreatedKeys.Add(key);
        }
        foreach (var e in entries) snapshot.Values.Add(e.Id, Read(e));
        byte[] installed = BuildLink();
        foreach (var (id, path) in links) snapshot.Links.Add(id, new(ReadLink(path), installed));
        return snapshot;
    }

    private bool IsLegacyCommand(Entry entry, LaunchValue value) =>
        entry.Id is "command" or "open" && value == new LaunchValue($"\"{exe}\" --single-argument \"%1\"");

    internal void Apply(LaunchSnapshot snapshot)
    {
        foreach (var (id, path) in links)
        {
            var link = snapshot.Links[id];
            byte[]? current = ReadLink(path);
            if (current == null || current.AsSpan().SequenceEqual(link.Original)) WriteLink(path, link.Installed);
            else if (!current.AsSpan().SequenceEqual(link.Installed))
                throw new IOException("快捷方式已被外部修改，已保留：" + path);
        }
        foreach (var e in entries)
        {
            var current = Read(e);
            if (current == new LaunchValue(e.Data)) continue;
            if (current.Data != null && current != snapshot.Values[e.Id] && !IsLegacyCommand(e, current))
                throw new IOException("启动项已被外部修改，已保留：" + e.Key);
            Write(e, new(e.Data));
        }
    }

    internal void Undo(LaunchSnapshot snapshot, Action<string> log)
    {
        // Only restore known entries still owned by this operation. Never use paths from the state file.
        foreach (var e in entries.Reverse())
        {
            var current = Read(e);
            var original = snapshot.Values[e.Id];
            if (current == original) continue;
            if (current == new LaunchValue(e.Data) || IsLegacyCommand(e, current)) Write(e, original);
            else log("保留外部更改的启动项：" + e.Key);
        }
        foreach (var key in Keys.Reverse().Where(snapshot.CreatedKeys.Contains))
        {
            using var existing = root.OpenSubKey(key);
            if (existing is { SubKeyCount: 0, ValueCount: 0 }) root.DeleteSubKey(key, false);
        }
        foreach (var (id, path) in links)
        {
            var link = snapshot.Links[id];
            var current = ReadLink(path);
            if (current.AsSpan().SequenceEqual(link.Installed)) WriteLink(path, link.Original);
            else if (!current.AsSpan().SequenceEqual(link.Original)) log("保留外部更改的快捷方式：" + path);
        }
    }

    internal static string Install(PatchState state, CodexInstallation target)
    {
        var shell = ForUser();
        if (!target.IsUnregisteredLayout || target.State != InstallState.Injected || !LegacyCopy.Same(target.ExePath, shell.exe))
            throw new InvalidOperationException("只为校验通过的已注入独立目录设置入口。");
        if (state.Launch == null)
        {
            state.Launch = shell.Capture();
            PatchStateStore.Save(state);
        }
        try { shell.Apply(state.Launch); }
        finally { SHChangeNotify(0x08000000, 0, IntPtr.Zero, IntPtr.Zero); }
        string result = "已设置桌面、开始菜单「Codex」和 App Paths，目标为 " + shell.exe;
        return result + (LegacyCopy.Same(ProtocolTarget(), shell.exe)
            ? "。codex:// 已生效。"
            : "。" + ChoiceHint);
    }

    internal static void Restore(PatchState state, Action<string> log)
    {
        if (state.Launch == null) return;
        bool chosen = IsChosenHandler();
        try { ForUser().Undo(state.Launch, log); }
        finally { SHChangeNotify(0x08000000, 0, IntPtr.Zero, IntPtr.Zero); }
        state.Launch = null;
        PatchStateStore.Save(state);
        log("已还原工具设置的桌面、开始菜单、App Paths 和 codex:// 启动项。");
        if (chosen) log("如 Windows 再次询问 CODEX 协议的打开方式，请选择原应用。");
    }

    internal static string Repair()
    {
        var state = PatchStateStore.Load();
        var target = PackageLocator.Locate(state).FirstOrDefault(i => i.IsUnregisteredLayout && i.State == InstallState.Injected);
        if (state == null || target == null) throw new InvalidOperationException("未找到已注入且校验通过的 Codex 独立目录。");
        return Install(state, target);
    }
}
