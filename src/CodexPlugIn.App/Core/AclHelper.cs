using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

namespace CodexPlugIn.Core;

public static class AclHelper
{
    private const uint OwnerSecurityInformation = 0x00000001;
    private const uint DaclSecurityInformation = 0x00000004;
    private const int SeFileObject = 1;
    private const uint SddlRevision1 = 1;
    private const uint TokenAdjustPrivileges = 0x0020;
    private const uint TokenQuery = 0x0008;
    private const uint SePrivilegeEnabled = 0x00000002;

    private const string TrustedInstallerSid = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
    private const string TempWriteSddl =
        "D:PAI(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;" + TrustedInstallerSid + ")";

    [StructLayout(LayoutKind.Sequential)]
    private struct Luid
    {
        public uint LowPart;
        public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TokenPrivileges
    {
        public uint PrivilegeCount;
        public Luid Luid;
        public uint Attributes;
    }

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool LookupPrivilegeValueW(string? systemName, string privilegeName, out Luid luid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool AdjustTokenPrivileges(IntPtr tokenHandle, bool disableAllPrivileges,
        ref TokenPrivileges newState, uint bufferLength, IntPtr previousState, IntPtr returnLength);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern uint GetNamedSecurityInfoW(string objectName, int objectType, uint securityInfo,
        out IntPtr ownerSid, out IntPtr groupSid, out IntPtr dacl, out IntPtr sacl, out IntPtr securityDescriptor);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr securityDescriptor,
        uint requestedRevision, uint securityInfo, out IntPtr stringDescriptor, out uint stringLength);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string stringDescriptor,
        uint revision, out IntPtr securityDescriptor, out uint securityDescriptorSize);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool SetFileSecurityW(string fileName, uint securityInfo, IntPtr securityDescriptor);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr mem);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    private static readonly string[] Privileges =
    {
        "SeTakeOwnershipPrivilege",
        "SeRestorePrivilege",
        "SeBackupPrivilege",
        "SeSecurityPrivilege",
        "SeCreateSymbolicLinkPrivilege",
    };

    public static void EnablePrivileges()
    {
        IntPtr token = IntPtr.Zero;
        if (!OpenProcessToken(GetCurrentProcess(), TokenAdjustPrivileges | TokenQuery, out token)) return;
        try
        {
            foreach (var name in Privileges)
            {
                try
                {
                    if (!LookupPrivilegeValueW(null, name, out var luid)) continue;
                    var tp = new TokenPrivileges
                    {
                        PrivilegeCount = 1,
                        Luid = luid,
                        Attributes = SePrivilegeEnabled,
                    };
                    AdjustTokenPrivileges(token, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero);
                }
                catch { /* privilege may not exist in this token */ }
            }
        }
        finally
        {
            CloseHandle(token);
        }
    }

    public static string CaptureSddl(string path)
    {
        const uint info = OwnerSecurityInformation | DaclSecurityInformation;
        uint res = GetNamedSecurityInfoW(path, SeFileObject, info, out _, out _, out _, out _, out IntPtr sd);
        if (res != 0) throw new Win32Exception((int)res, "无法读取 ACL：" + path);
        try
        {
            if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, SddlRevision1, info, out IntPtr text, out _))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "无法转换 ACL：" + path);
            try { return Marshal.PtrToStringUni(text) ?? ""; }
            finally { LocalFree(text); }
        }
        finally
        {
            LocalFree(sd);
        }
    }

    private static void SetSddl(string path, string sddl, uint info)
    {
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SddlRevision1, out IntPtr sd, out _))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "SDDL 无效：" + path);
        try
        {
            if (!SetFileSecurityW(path, info, sd))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "设置 ACL 失败：" + path);
        }
        finally
        {
            LocalFree(sd);
        }
    }

    public static void GrantAdminWrite(string path)
    {
        EnablePrivileges();
        // Step 1: take ownership as Administrators (SeTakeOwnershipPrivilege/SeRestorePrivilege).
        SetSddl(path, "O:BA", OwnerSecurityInformation);
        // Step 2: as owner we hold implicit WRITE_DAC; replace DACL with a temporary write-capable one.
        SetSddl(path, TempWriteSddl, DaclSecurityInformation);
    }

    public static void RestoreSddl(string path, string sddl)
    {
        if (string.IsNullOrWhiteSpace(sddl)) return;
        EnablePrivileges();
        SetSddl(path, sddl, OwnerSecurityInformation | DaclSecurityInformation);
    }

    private static readonly Regex DaclFlagsRe = new(@"(?<=D:)[A-Z]*(?=\()", RegexOptions.Compiled | RegexOptions.IgnoreCase);

    public static bool SameSddl(string? left, string? right)
    {
        if (string.IsNullOrWhiteSpace(left) || string.IsNullOrWhiteSpace(right)) return left == right;
        if (string.Equals(left, right, StringComparison.OrdinalIgnoreCase)) return true;
        static string Normalize(string value) => DaclFlagsRe.Replace(value,
            m => Regex.Replace(m.Value, "AI|AR", "", RegexOptions.IgnoreCase));
        return string.Equals(Normalize(left), Normalize(right), StringComparison.OrdinalIgnoreCase);
    }

    private static bool CanOpenForWrite(string path)
    {
        try
        {
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete);
            return true;
        }
        catch (UnauthorizedAccessException)
        {
            return false;
        }
    }

    public static void WithWriteAccess(string path, string originalSddl, Action action)
    {
        if (CanOpenForWrite(path))
        {
            action();
            return;
        }

        GrantAdminWrite(path);
        Exception? primary = null;
        try
        {
            action();
        }
        catch (Exception ex)
        {
            primary = ex;
        }

        string restoreError = "";
        try
        {
            if (!string.IsNullOrWhiteSpace(originalSddl)) RestoreSddl(path, originalSddl);
        }
        catch (Exception ex)
        {
            restoreError = ex.Message;
        }

        if (primary != null)
        {
            if (restoreError.Length > 0)
                throw new IOException(primary.Message + "（且恢复 ACL 失败：" + restoreError + "）", primary);
            throw primary;
        }
        if (restoreError.Length > 0)
            throw new InvalidOperationException("文件已写入，但恢复 ACL 失败：" + restoreError);
    }

    public static void WriteInPlace(string path, byte[] data, string? originalSddl = null,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var attributes = File.GetAttributes(path);
        var writtenUtc = File.GetLastWriteTimeUtc(path);
        string sddl = string.IsNullOrWhiteSpace(originalSddl) ? CaptureSddl(path) : originalSddl;
        string temp = path + ".tmp-" + Environment.ProcessId + "-" + Guid.NewGuid().ToString("N");
        bool moved = false;
        try
        {
            using (var fs = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1 << 20,
                       FileOptions.WriteThrough))
            {
                const int chunkSize = 1 << 20;
                for (int offset = 0; offset < data.Length;)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    int count = Math.Min(chunkSize, data.Length - offset);
                    fs.Write(data, offset, count);
                    offset += count;
                }
                fs.SetLength(data.Length);
                fs.Flush(true);
            }
            cancellationToken.ThrowIfCancellationRequested();
            File.SetLastWriteTimeUtc(temp, writtenUtc);
            File.SetAttributes(temp, attributes & ~FileAttributes.ReadOnly);
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                File.Replace(temp, path, null, ignoreMetadataErrors: true);
            }
            catch (PlatformNotSupportedException)
            {
                File.Move(temp, path, overwrite: true);
            }
            moved = true;
            if (!string.IsNullOrWhiteSpace(sddl) && !SameSddl(CaptureSddl(path), sddl)) RestoreSddl(path, sddl);
            if ((attributes & FileAttributes.ReadOnly) != 0)
            {
                try { File.SetAttributes(path, attributes); } catch { /* ACL may forbid metadata updates */ }
            }
        }
        catch
        {
            if (!moved)
            {
                try { File.Delete(temp); } catch { /* best effort */ }
            }
            throw;
        }
    }
}
