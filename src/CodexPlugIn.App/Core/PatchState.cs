using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace CodexPlugIn.Core;

public sealed class PolicySnapshot
{
    public string KeyPath { get; set; } = @"SOFTWARE\Policies\Microsoft\WindowsStore";
    public string ValueName { get; set; } = "AutoDownload";
    public bool KeyExisted { get; set; }
    public bool ValueExisted { get; set; }
    public int OldKind { get; set; } = -1;
    public long? OldNumber { get; set; }
    public string? OldString { get; set; }
    public int AppliedValue { get; set; } = 2;
    public string ChangedAt { get; set; } = "";
}

public sealed class InstalledPatchRecord
{
    public string Id { get; set; } = "";
    public string Source { get; set; } = "";
    public string PackageFullName { get; set; } = "";
    public string PackageFamilyName { get; set; } = "";
    public string Version { get; set; } = "";
    public string InstallLocation { get; set; } = "";
    public string AppDir { get; set; } = "";
    public string ExePath { get; set; } = "";
    public string AsarPath { get; set; } = "";
    public string BackupDir { get; set; } = "";
    public string BackupAsar { get; set; } = "";
    public string BackupExe { get; set; } = "";
    public string ManifestId { get; set; } = "";
    public string OriginalAsarSha256 { get; set; } = "";
    public string OriginalExeSha256 { get; set; } = "";
    public string PatchedAsarSha256 { get; set; } = "";
    public string PatchedExeSha256 { get; set; } = "";
    public string PatchedHeaderSha256 { get; set; } = "";
    public long OriginalAsarSize { get; set; }
    public long OriginalExeSize { get; set; }
    public long PatchedAsarSize { get; set; }
    public long PatchedExeSize { get; set; }
    public string AsarSddl { get; set; } = "";
    public string ExeSddl { get; set; } = "";
    public string InjectedAt { get; set; } = "";
    public string Status { get; set; } = "pending";
    public bool Reinjecting { get; set; }
    public FileAttributes? AsarAttributes { get; set; }
    public FileAttributes? ExeAttributes { get; set; }
    public DateTime? AsarWrittenUtc { get; set; }
    public DateTime? ExeWrittenUtc { get; set; }
    // "copy" is accepted only to recover v1 records.
    public string Mode { get; set; } = "inplace";
    public string CopyRoot { get; set; } = "";
    public string CopyAppDir { get; set; } = "";
    public string CopyExePath { get; set; } = "";
    public string CopyAsarPath { get; set; } = "";
    public string ProfileDir { get; set; } = "";
    public List<string> Shortcuts { get; set; } = new();
}

public sealed record LaunchValue(string? Data, bool Expand = false);
public sealed record LaunchLink(byte[]? Original, byte[] Installed);

public sealed class LaunchSnapshot
{
    public Dictionary<string, LaunchValue> Values { get; set; } = new();
    public List<string> CreatedKeys { get; set; } = new();
    public Dictionary<string, LaunchLink> Links { get; set; } = new();
}

public sealed class PatchState
{
    public int Version { get; set; } = 1;
    public string UpdatedAt { get; set; } = "";
    public string ToolVersion { get; set; } = "";
    public List<InstalledPatchRecord> Installs { get; set; } = new();
    public PolicySnapshot? Policy { get; set; }
    public LaunchSnapshot? Launch { get; set; }
}

public static class PatchStateStore
{
    private static readonly JsonSerializerOptions Options = new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    public static string FilePath => Path.Combine(ModifierLog.DataDir, "patch-state.json");

    public static PatchState? Load()
    {
        try
        {
            if (!File.Exists(FilePath)) return null;
            string json = File.ReadAllText(FilePath, Encoding.UTF8);
            var state = JsonSerializer.Deserialize<PatchState>(json, Options);
            if (state == null) throw new InvalidDataException("恢复记录为空");
            state.Installs ??= new List<InstalledPatchRecord>();
            return state;
        }
        catch (Exception ex)
        {
            throw new InvalidDataException("恢复记录损坏，已保留原文件：" + ex.Message, ex);
        }
    }

    public static void Save(PatchState state)
    {
        Directory.CreateDirectory(ModifierLog.DataDir);
        state.UpdatedAt = DateTime.UtcNow.ToString("o");
        state.ToolVersion = ToolInfo.Version;
        string json = JsonSerializer.Serialize(state, Options);
        string tmp = FilePath + ".tmp-" + Environment.ProcessId;
        File.WriteAllText(tmp, json, new UTF8Encoding(false));
        File.Move(tmp, FilePath, true);
    }

    public static void Delete()
    {
        File.Delete(FilePath);
    }
}
