using System.Buffers.Binary;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace CodexPlugIn.Core;

public sealed class AsarFileEntry
{
    public string Path { get; init; } = "";
    public JsonObject Node { get; init; } = new();
    public long Size { get; init; }
    public long Offset { get; init; }
    public bool Unpacked { get; init; }
    public JsonObject ParentDir { get; init; } = new();
    public string Key { get; init; } = "";
}

public sealed class AsarLayout
{
    public byte[] Source { get; init; } = Array.Empty<byte>();
    public JsonObject Root { get; init; } = new();
    public byte[] HeaderJson { get; init; } = Array.Empty<byte>();
    public long BaseOffset { get; init; }
    public long DataLength { get; init; }
    public List<AsarFileEntry> Files { get; init; } = new();

    public AsarFileEntry? Find(string path)
        => Files.FirstOrDefault(f => string.Equals(f.Path, path, StringComparison.Ordinal));

    public static AsarLayout Parse(byte[] bytes)
    {
        if (bytes.Length < 16) throw new InvalidDataException("asar 文件过小");
        uint first = AsarUtil.ReadU32(bytes, 0);
        uint headerPickleSize = AsarUtil.ReadU32(bytes, 4);
        uint payloadSize = AsarUtil.ReadU32(bytes, 8);
        uint jsonLen = AsarUtil.ReadU32(bytes, 12);
        if (first != 4) throw new InvalidDataException("asar 头格式无效");
        if (jsonLen > 256u * 1024 * 1024) throw new InvalidDataException("asar 头过大");
        uint pad = (4 - (jsonLen % 4)) % 4;
        if (payloadSize != 4 + jsonLen + pad) throw new InvalidDataException("asar payloadSize 不匹配");
        if (headerPickleSize != 4 + payloadSize) throw new InvalidDataException("asar headerPickleSize 不匹配");
        long baseOffset = 8L + headerPickleSize;
        if (16L + jsonLen > bytes.Length || baseOffset > bytes.Length) throw new InvalidDataException("asar 头越界");

        var headerJson = new byte[jsonLen];
        Buffer.BlockCopy(bytes, 16, headerJson, 0, (int)jsonLen);
        JsonObject root;
        try
        {
            root = JsonNode.Parse(Encoding.UTF8.GetString(headerJson)) as JsonObject
                ?? throw new InvalidDataException("asar 头不是 JSON 对象");
        }
        catch (JsonException ex)
        {
            throw new InvalidDataException("asar 头 JSON 解析失败：" + ex.Message, ex);
        }

        if (root["files"] is not JsonObject rootFiles) throw new InvalidDataException("asar 头缺少 files");

        var layout = new AsarLayout
        {
            Source = bytes,
            Root = root,
            HeaderJson = headerJson,
            BaseOffset = baseOffset,
            DataLength = bytes.Length - baseOffset,
        };
        Walk(rootFiles, "", layout.Files);
        foreach (var f in layout.Files)
        {
            if (f.Unpacked) continue;
            if (f.Offset < 0 || f.Size < 0 || f.Offset + f.Size > layout.DataLength)
                throw new InvalidDataException("asar 文件越界：" + f.Path);
        }
        return layout;
    }

    private static void Walk(JsonObject dirFiles, string prefix, List<AsarFileEntry> output)
    {
        foreach (var kv in dirFiles)
        {
            if (kv.Value is not JsonObject node) continue;
            string path = prefix + kv.Key;
            if (node.ContainsKey("files"))
            {
                if (node["files"] is JsonObject sub) Walk(sub, path + "/", output);
                continue;
            }
            bool unpacked = node["unpacked"] is JsonValue uv && uv.TryGetValue<bool>(out var ub) && ub;
            long size = AsarUtil.GetLong(node, "size");
            long offset = -1;
            if (!unpacked)
            {
                string? offText = null;
                if (node["offset"] is JsonValue ov) ov.TryGetValue<string>(out offText);
                if (offText == null || !long.TryParse(offText, NumberStyles.None, CultureInfo.InvariantCulture, out offset))
                    throw new InvalidDataException("asar 文件缺少有效 offset：" + path);
            }
            // Recover parent dir object + key for potential edits.
            output.Add(new AsarFileEntry
            {
                Path = path,
                Node = node,
                Size = size,
                Offset = offset,
                Unpacked = unpacked,
            });
        }
    }
}

public static class AsarUtil
{
    public const int IntegrityBlockSize = 4 * 1024 * 1024;
    private static readonly UTF8Encoding Utf8NoBom = new(false);

    public static readonly JsonSerializerOptions CompactJson = new()
    {
        WriteIndented = false,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    public static uint ReadU32(byte[] bytes, int offset)
        => BinaryPrimitives.ReadUInt32LittleEndian(bytes.AsSpan(offset, 4));

    public static void WriteU32(Stream s, uint value)
    {
        Span<byte> buf = stackalloc byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(buf, value);
        s.Write(buf);
    }

    public static string Sha256Hex(ReadOnlySpan<byte> data)
        => Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();

    public static string Sha256Hex(byte[] data) => Sha256Hex(data.AsSpan());

    public static string Sha256File(string path)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1 << 20);
        return Convert.ToHexString(SHA256.HashData(fs)).ToLowerInvariant();
    }

    public static long GetLong(JsonObject node, string name)
    {
        if (node[name] is JsonValue v)
        {
            if (v.TryGetValue<long>(out var l)) return l;
            if (v.TryGetValue<double>(out var d)) return (long)d;
            if (v.TryGetValue<string>(out var s) && long.TryParse(s, out var parsed)) return parsed;
        }
        return 0;
    }

    public static string GetString(JsonObject node, string name)
    {
        if (node[name] is JsonValue v && v.TryGetValue<string>(out var s)) return s;
        return "";
    }

    public static JsonObject BuildIntegrityNode(byte[] content)
    {
        var blocks = new JsonArray();
        if (content.Length == 0)
        {
            blocks.Add(Sha256Hex(ReadOnlySpan<byte>.Empty));
        }
        else
        {
            for (int i = 0; i < content.Length; i += IntegrityBlockSize)
            {
                int len = Math.Min(IntegrityBlockSize, content.Length - i);
                blocks.Add(Sha256Hex(content.AsSpan(i, len)));
            }
        }
        return new JsonObject
        {
            ["algorithm"] = "SHA256",
            ["hash"] = Sha256Hex(content),
            ["blockSize"] = IntegrityBlockSize,
            ["blocks"] = blocks,
        };
    }

    public static byte[] ReadFileBytes(AsarLayout layout, AsarFileEntry entry)
    {
        if (entry.Unpacked) throw new InvalidOperationException("文件为 unpacked，不在 asar 数据区：" + entry.Path);
        var data = new byte[entry.Size];
        Buffer.BlockCopy(layout.Source, checked((int)(layout.BaseOffset + entry.Offset)), data, 0, checked((int)entry.Size));
        return data;
    }

    public static byte[] Utf8(string text) => Utf8NoBom.GetBytes(text);
}

public static class AsarPatcher
{
    public static byte[] Build(
        byte[] original,
        IReadOnlyDictionary<string, byte[]> replacements,
        IReadOnlyDictionary<string, byte[]> additions,
        out string newHeaderSha256,
        out byte[] newHeaderJson)
    {
        var layout = AsarLayout.Parse(original);
        var byPath = layout.Files.ToDictionary(f => f.Path, StringComparer.Ordinal);
        var modified = new HashSet<string>(replacements.Keys, StringComparer.Ordinal);
        foreach (var p in modified)
        {
            if (!byPath.TryGetValue(p, out var entry)) throw new InvalidOperationException("asar 中不存在要替换的文件：" + p);
            if (entry.Unpacked) throw new InvalidOperationException("无法替换 unpacked 文件：" + p);
        }
        if (layout.Root["files"] is not JsonObject rootFiles) throw new InvalidOperationException("asar 头缺少 files");
        foreach (var p in additions.Keys)
        {
            if (byPath.ContainsKey(p)) throw new InvalidOperationException("asar 中已存在文件：" + p);
            if (DirectoryExistsAt(layout.Root, p)) throw new InvalidOperationException("asar 中已存在同名目录：" + p);
        }

        var groups = new SortedDictionary<(long Offset, long Size), List<AsarFileEntry>>();
        foreach (var f in layout.Files)
        {
            if (f.Unpacked) continue;
            // Deduplicated entries share (offset, size). Zero-byte files may sit at the same
            // offset as the following file, so the size is part of the grouping key.
            var key = (f.Offset, f.Size);
            if (!groups.TryGetValue(key, out var list))
            {
                list = new List<AsarFileEntry>();
                groups[key] = list;
            }
            list.Add(f);
        }

        using var dataOut = new MemoryStream(checked((int)Math.Min(int.MaxValue - 64, original.Length + additions.Values.Sum(v => (long)v.Length) + 4096)));
        long outPos = 0;
        long expected = 0;

        foreach (var kv in groups)
        {
            long off = kv.Key.Offset;
            var list = kv.Value;
            long size = kv.Key.Size;
            if (off != expected)
                throw new InvalidDataException($"asar 数据区不连续（期望 {expected}，实际 {off}）");
            if (off + size > layout.DataLength)
                throw new InvalidDataException("asar 数据区越界");

            var unmodified = list.Where(e => !modified.Contains(e.Path)).ToList();
            if (unmodified.Count > 0)
            {
                long newOff = outPos;
                if (size > 0)
                {
                    dataOut.Write(original, checked((int)(layout.BaseOffset + off)), checked((int)size));
                    outPos += size;
                }
                foreach (var e in unmodified)
                {
                    e.Node["offset"] = newOff.ToString(CultureInfo.InvariantCulture);
                }
            }
            foreach (var e in list)
            {
                if (!modified.Contains(e.Path)) continue;
                byte[] content = replacements[e.Path];
                long newOff = outPos;
                dataOut.Write(content, 0, content.Length);
                outPos += content.Length;
                e.Node["size"] = content.LongLength;
                e.Node["offset"] = newOff.ToString(CultureInfo.InvariantCulture);
                e.Node["integrity"] = AsarUtil.BuildIntegrityNode(content);
            }
            expected = off + size;
        }
        if (expected != layout.DataLength)
            throw new InvalidDataException("asar 数据区末尾长度不匹配");

        foreach (var kv in additions.OrderBy(k => k.Key, StringComparer.Ordinal))
        {
            var dir = EnsureDirectory(layout.Root, kv.Key);
            var dirFiles = dir["files"] as JsonObject ?? throw new InvalidOperationException("asar 目录节点缺少 files");
            string name = kv.Key[(kv.Key.LastIndexOf('/') + 1)..];
            byte[] content = kv.Value;
            long newOff = outPos;
            dataOut.Write(content, 0, content.Length);
            outPos += content.Length;
            dirFiles[name] = new JsonObject
            {
                ["size"] = content.LongLength,
                ["offset"] = newOff.ToString(CultureInfo.InvariantCulture),
                ["integrity"] = AsarUtil.BuildIntegrityNode(content),
            };
        }

        string json = layout.Root.ToJsonString(AsarUtil.CompactJson);
        newHeaderJson = AsarUtil.Utf8(json);
        newHeaderSha256 = AsarUtil.Sha256Hex(newHeaderJson);
        int pad = (4 - (newHeaderJson.Length % 4)) % 4;
        int payloadSize = 4 + newHeaderJson.Length + pad;
        int headerPickleSize = 4 + payloadSize;

        using var outMs = new MemoryStream(8 + headerPickleSize + (int)dataOut.Length);
        AsarUtil.WriteU32(outMs, 4);
        AsarUtil.WriteU32(outMs, (uint)headerPickleSize);
        AsarUtil.WriteU32(outMs, (uint)payloadSize);
        AsarUtil.WriteU32(outMs, (uint)newHeaderJson.Length);
        outMs.Write(newHeaderJson, 0, newHeaderJson.Length);
        for (int i = 0; i < pad; i++) outMs.WriteByte(0);
        dataOut.Position = 0;
        dataOut.CopyTo(outMs);
        return outMs.ToArray();
    }

    private static bool DirectoryExistsAt(JsonObject root, string filePath)
    {
        var segs = filePath.Split('/');
        JsonObject cur = root;
        for (int i = 0; i < segs.Length - 1; i++)
        {
            if (cur["files"] is not JsonObject files) return false;
            if (!files.TryGetPropertyValue(segs[i], out var node)) return false;
            if (node is not JsonObject obj || obj["files"] is not JsonObject) return false;
            cur = obj;
        }
        return cur["files"] is JsonObject f && f.ContainsKey(segs[^1]);
    }

    private static JsonObject EnsureDirectory(JsonObject root, string filePath)
    {
        if (root["files"] is not JsonObject) root["files"] = new JsonObject();
        var segs = filePath.Split('/');
        JsonObject cur = root;
        for (int i = 0; i < segs.Length - 1; i++)
        {
            var files = cur["files"] as JsonObject ?? throw new InvalidOperationException("asar 目录节点缺少 files");
            string seg = segs[i];
            if (files.TryGetPropertyValue(seg, out var existing))
            {
                if (existing is not JsonObject obj || obj["files"] is not JsonObject)
                    throw new InvalidOperationException("asar 路径冲突（同名文件）：" + seg);
                cur = obj;
            }
            else
            {
                var created = new JsonObject { ["files"] = new JsonObject() };
                files[seg] = created;
                cur = created;
            }
        }
        return cur;
    }
}

public static class AsarValidator
{
    public static bool ValidateStructure(byte[] bytes, out string error)
    {
        error = "";
        try
        {
            var layout = AsarLayout.Parse(bytes);
            var groups = new SortedDictionary<(long Offset, long Size), List<AsarFileEntry>>();
            foreach (var f in layout.Files)
            {
                if (f.Unpacked) continue;
                var key = (f.Offset, f.Size);
                if (!groups.TryGetValue(key, out var list))
                {
                    list = new List<AsarFileEntry>();
                    groups[key] = list;
                }
                list.Add(f);
            }
            long expected = 0;
            foreach (var kv in groups)
            {
                if (kv.Key.Offset != expected) { error = $"数据区不连续 @ {kv.Key.Offset}（期望 {expected}）"; return false; }
                expected += kv.Key.Size;
            }
            if (expected != layout.DataLength) { error = "数据区长度与头部不一致"; return false; }
            return true;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return false;
        }
    }

    public static bool ValidateIntegrity(byte[] bytes, out string error)
    {
        error = "";
        try
        {
            var layout = AsarLayout.Parse(bytes);
            int checkedFiles = 0;
            foreach (var f in layout.Files)
            {
                if (f.Unpacked) continue;
                if (f.Node["integrity"] is not JsonObject integ) continue;
                string expectedHash = AsarUtil.GetString(integ, "hash");
                string algorithm = AsarUtil.GetString(integ, "algorithm");
                if (!string.Equals(algorithm, "SHA256", StringComparison.OrdinalIgnoreCase)) continue;
                byte[] data = AsarUtil.ReadFileBytes(layout, f);
                string actualHash = AsarUtil.Sha256Hex(data);
                if (!string.Equals(expectedHash, actualHash, StringComparison.OrdinalIgnoreCase))
                {
                    error = $"完整性哈希不匹配：{f.Path}";
                    return false;
                }
                if (integ["blocks"] is JsonArray blocks)
                {
                    long blockSize = AsarUtil.GetLong(integ, "blockSize");
                    if (blockSize <= 0 || blockSize > int.MaxValue) { error = $"无效 blockSize：{f.Path}"; return false; }
                    var expectedBlocks = new List<string>();
                    if (data.Length == 0)
                    {
                        expectedBlocks.Add(AsarUtil.Sha256Hex(ReadOnlySpan<byte>.Empty));
                    }
                    else
                    {
                        for (int i = 0; i < data.Length; i += (int)blockSize)
                        {
                            expectedBlocks.Add(AsarUtil.Sha256Hex(data.AsSpan(i, Math.Min((int)blockSize, data.Length - i))));
                        }
                    }
                    if (blocks.Count != expectedBlocks.Count)
                    {
                        error = $"完整性分块数量不匹配：{f.Path}（{blocks.Count} != {expectedBlocks.Count}）";
                        return false;
                    }
                    for (int i = 0; i < expectedBlocks.Count; i++)
                    {
                        string? got = blocks[i] is JsonValue bv && bv.TryGetValue<string>(out var s) ? s : null;
                        if (!string.Equals(got, expectedBlocks[i], StringComparison.OrdinalIgnoreCase))
                        {
                            error = $"完整性分块哈希不匹配：{f.Path} [{i}]";
                            return false;
                        }
                    }
                }
                checkedFiles++;
            }
            if (checkedFiles == 0) { error = "未校验到任何文件"; return false; }
            return true;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return false;
        }
    }
}
