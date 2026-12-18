using System.IO;
using System.Text;
using System.Text.Json.Nodes;

namespace CodexPlugIn.Core;

public static class RuntimeResources
{
    public static readonly string[] RequiredFiles =
    {
        "bootstrap.js", "plugin.js", "ui-inject.js", "ui.js", "ui.css", "util.js", "toml.js",
        "provider-parse.js", "config-overlay.js", "provider-store.js", "ccswitch.js",
        "thread-identity.js", "thread-history.js", "router.js", "gateway.js", "reasoning.js", "speed.js", "update-block.js",
        "desktop-monitor.js", "monitor.js", "hud.js",
    };

    public static Dictionary<string, byte[]> LoadAll()
    {
        var asm = typeof(RuntimeResources).Assembly;
        var result = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        foreach (var name in asm.GetManifestResourceNames())
        {
            const string prefix = "plugin-runtime/";
            if (!name.StartsWith(prefix, StringComparison.Ordinal)) continue;
            string file = name[prefix.Length..];
            using var stream = asm.GetManifestResourceStream(name);
            if (stream == null) continue;
            using var ms = new MemoryStream();
            stream.CopyTo(ms);
            result[file] = ms.ToArray();
        }
        return result;
    }
}

public sealed class PatchBuildResult
{
    public byte[] PatchedAsar { get; init; } = Array.Empty<byte>();
    public byte[] PatchedExe { get; init; } = Array.Empty<byte>();
    public string PatchedAsarSha256 { get; init; } = "";
    public string PatchedExeSha256 { get; init; } = "";
    public string NewHeaderSha256 { get; init; } = "";
    public int AddedFileCount { get; init; }
    public long PatchedAsarSize => PatchedAsar.LongLength;
    public long PatchedExeSize => PatchedExe.LongLength;
}

public static class PatchBuilder
{
    public static PatchBuildResult Build(
        byte[] originalAsar,
        byte[] originalExe,
        PatchManifest manifest,
        IReadOnlyDictionary<string, byte[]> runtimeFiles,
        string? builtAt = null)
    {
        if (originalAsar.LongLength != manifest.OriginalAsarSize)
            throw new InvalidOperationException($"app.asar 大小与受支持版本不匹配（{originalAsar.LongLength} != {manifest.OriginalAsarSize}）");
        if (AsarUtil.Sha256Hex(originalAsar) != manifest.OriginalAsarSha256)
            throw new InvalidOperationException("app.asar 哈希与受支持版本不匹配");
        if (originalExe.LongLength != manifest.OriginalExeSize)
            throw new InvalidOperationException($"ChatGPT.exe 大小与受支持版本不匹配（{originalExe.LongLength} != {manifest.OriginalExeSize}）");
        if (AsarUtil.Sha256Hex(originalExe) != manifest.OriginalExeSha256)
            throw new InvalidOperationException("ChatGPT.exe 哈希与受支持版本不匹配");

        var layout = AsarLayout.Parse(originalAsar);
        string headerSha = AsarUtil.Sha256Hex(layout.HeaderJson);
        if (headerSha != manifest.OriginalHeaderSha256)
            throw new InvalidOperationException("app.asar 头部哈希与清单不匹配");

        var mainEntry = layout.Find(manifest.MainEntryPath)
            ?? throw new InvalidOperationException("app.asar 中缺少主入口：" + manifest.MainEntryPath);
        if (mainEntry.Unpacked) throw new InvalidOperationException("主入口不是打包文件：" + manifest.MainEntryPath);
        byte[] mainBytes = AsarUtil.ReadFileBytes(layout, mainEntry);
        byte[] hookBytes = Encoding.UTF8.GetBytes(manifest.HookLine);
        if (ContainsBytes(mainBytes, Encoding.ASCII.GetBytes(".codex-plugin/bootstrap.js")))
            throw new InvalidOperationException("主入口已包含插件钩子，拒绝重复注入");

        var hooked = new byte[hookBytes.Length + mainBytes.Length];
        Buffer.BlockCopy(hookBytes, 0, hooked, 0, hookBytes.Length);
        Buffer.BlockCopy(mainBytes, 0, hooked, hookBytes.Length, mainBytes.Length);

        var replacements = new Dictionary<string, byte[]>(StringComparer.Ordinal)
        {
            [manifest.MainEntryPath] = hooked,
        };

        var additions = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        foreach (var kv in runtimeFiles.OrderBy(k => k.Key, StringComparer.Ordinal))
        {
            additions[$"{manifest.PluginDir}/{kv.Key}"] = kv.Value;
        }

        var pluginManifest = new JsonObject
        {
            ["manifestId"] = manifest.Id,
            ["packageVersion"] = manifest.Version,
            ["aboutVersion"] = manifest.AboutVersion,
            ["pluginVersion"] = ToolInfo.Version,
            ["builtAt"] = builtAt ?? DateTime.UtcNow.ToString("o"),
        };
        additions[$"{manifest.PluginDir}/plugin-manifest.json"] =
            Encoding.UTF8.GetBytes(pluginManifest.ToJsonString(AsarUtil.CompactJson) + "\n");

        byte[] patchedAsar = AsarPatcher.Build(originalAsar, replacements, additions, out string newHeaderSha, out _);
        ValidatePatched(patchedAsar, manifest, runtimeFiles, hooked, newHeaderSha);

        byte[] patchedExe = ExeIntegrity.Patch(originalExe, manifest.OriginalHeaderSha256, newHeaderSha);
        if (patchedExe.Length != originalExe.Length)
            throw new InvalidOperationException("修补后的 ChatGPT.exe 大小发生变化");

        return new PatchBuildResult
        {
            PatchedAsar = patchedAsar,
            PatchedExe = patchedExe,
            PatchedAsarSha256 = AsarUtil.Sha256Hex(patchedAsar),
            PatchedExeSha256 = AsarUtil.Sha256Hex(patchedExe),
            NewHeaderSha256 = newHeaderSha,
            AddedFileCount = additions.Count,
        };
    }

    public static void ValidatePatched(
        byte[] patchedAsar,
        PatchManifest manifest,
        IReadOnlyDictionary<string, byte[]> runtimeFiles,
        byte[] hookedMainBytes,
        string expectedHeaderSha256)
    {
        if (!AsarValidator.ValidateStructure(patchedAsar, out string structuralError))
            throw new InvalidOperationException("补丁结构校验失败：" + structuralError);

        var layout = AsarLayout.Parse(patchedAsar);
        string headerSha = AsarUtil.Sha256Hex(layout.HeaderJson);
        if (!string.Equals(headerSha, expectedHeaderSha256, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("补丁头部哈希不一致");

        var main = layout.Find(manifest.MainEntryPath) ?? throw new InvalidOperationException("补丁缺少主入口");
        byte[] actualMain = AsarUtil.ReadFileBytes(layout, main);
        if (!actualMain.AsSpan().SequenceEqual(hookedMainBytes))
            throw new InvalidOperationException("主入口钩子校验失败");

        foreach (var kv in runtimeFiles)
        {
            string path = $"{manifest.PluginDir}/{kv.Key}";
            var entry = layout.Find(path) ?? throw new InvalidOperationException("补丁缺少运行时文件：" + path);
            byte[] actual = AsarUtil.ReadFileBytes(layout, entry);
            if (!actual.AsSpan().SequenceEqual(kv.Value))
                throw new InvalidOperationException("运行时文件校验失败：" + path);
        }
        if (layout.Find($"{manifest.PluginDir}/plugin-manifest.json") == null)
            throw new InvalidOperationException("补丁缺少 plugin-manifest.json");

        if (!AsarValidator.ValidateIntegrity(patchedAsar, out string integrityError))
            throw new InvalidOperationException("补丁完整性校验失败：" + integrityError);
    }

    public static bool ContainsBytes(byte[] haystack, byte[] needle)
    {
        if (needle.Length == 0) return true;
        int limit = haystack.Length - needle.Length;
        for (int i = 0; i <= limit; i++)
        {
            if (haystack[i] != needle[0]) continue;
            int j = 1;
            while (j < needle.Length && haystack[i + j] == needle[j]) j++;
            if (j == needle.Length) return true;
        }
        return false;
    }
}
