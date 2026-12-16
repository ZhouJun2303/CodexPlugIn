using Microsoft.Win32;

namespace CodexPlugIn.Core;

public static class PolicyHelper
{
    public const string SubKeyPath = @"SOFTWARE\Policies\Microsoft\WindowsStore";
    public const string ValueName = "AutoDownload";
    public const int BlockedValue = 2;

    public static int? ReadCurrent()
    {
        try
        {
            using var baseKey = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
            using var key = baseKey.OpenSubKey(SubKeyPath, false);
            if (key == null) return null;
            object? val = key.GetValue(ValueName, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
            if (val == null) return null;
            try { return Convert.ToInt32(val); } catch { return null; }
        }
        catch
        {
            return null;
        }
    }

    public static PolicySnapshot CaptureAndApply()
    {
        var snap = new PolicySnapshot { ChangedAt = DateTime.UtcNow.ToString("o") };
        using var baseKey = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using (var key = baseKey.OpenSubKey(SubKeyPath, false))
        {
            if (key != null)
            {
                snap.KeyExisted = true;
                object? val = key.GetValue(ValueName, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
                if (val != null)
                {
                    snap.ValueExisted = true;
                    var kind = key.GetValueKind(ValueName);
                    snap.OldKind = (int)kind;
                    if (kind == RegistryValueKind.DWord || kind == RegistryValueKind.QWord)
                    {
                        try { snap.OldNumber = Convert.ToInt64(val); }
                        catch { snap.OldString = val.ToString(); snap.OldKind = (int)RegistryValueKind.String; }
                    }
                    else
                    {
                        snap.OldString = val.ToString();
                    }
                }
            }
        }
        ForceBlocked();
        return snap;
    }

    public static void ForceBlocked()
    {
        using var baseKey = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using var key = baseKey.CreateSubKey(SubKeyPath, true)
            ?? throw new InvalidOperationException(@"无法创建注册表项 HKLM\" + SubKeyPath);
        key.SetValue(ValueName, BlockedValue, RegistryValueKind.DWord);
        object? check = key.GetValue(ValueName, null);
        if (check == null || Convert.ToInt32(check) != BlockedValue)
            throw new InvalidOperationException("写入更新屏蔽策略后校验失败");
    }

    public static void Restore(PolicySnapshot snap)
    {
        using var baseKey = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        if (snap.ValueExisted)
        {
            using var key = baseKey.CreateSubKey(SubKeyPath, true)
                ?? throw new InvalidOperationException(@"无法打开注册表项 HKLM\" + SubKeyPath);
            var kind = snap.OldKind >= 0 ? (RegistryValueKind)snap.OldKind : RegistryValueKind.DWord;
            if (snap.OldNumber.HasValue)
                key.SetValue(ValueName, unchecked((int)snap.OldNumber.Value), kind);
            else
                key.SetValue(ValueName, snap.OldString ?? "", kind);
            return;
        }

        using (var key = baseKey.OpenSubKey(SubKeyPath, true))
        {
            if (key == null) return;
            key.DeleteValue(ValueName, false);
            if (!snap.KeyExisted)
            {
                bool empty = key.ValueCount == 0 && key.SubKeyCount == 0;
                if (empty)
                {
                    key.Close();
                    try { baseKey.DeleteSubKey(SubKeyPath, false); } catch { /* leave empty key */ }
                }
            }
        }
    }

    public static string Describe(PolicySnapshot? snap)
    {
        if (snap == null) return "未知";
        if (!snap.ValueExisted) return "原本未设置";
        return $"原值 {snap.OldNumber?.ToString() ?? snap.OldString ?? "?"}";
    }
}
