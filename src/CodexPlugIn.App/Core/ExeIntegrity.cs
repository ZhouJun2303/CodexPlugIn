using System.Text;
using System.Text.Json;

namespace CodexPlugIn.Core;

public static class ExeIntegrity
{
    private const string MarkerAscii = "\"file\":\"resources\\\\app.asar\"";
    private const string ValuePrefix = ",\"alg\":\"SHA256\",\"value\":\"";

    public static byte[] Patch(byte[] exe, string oldHeaderSha256, string newHeaderSha256)
    {
        oldHeaderSha256 = NormalizeSha(oldHeaderSha256);
        newHeaderSha256 = NormalizeSha(newHeaderSha256);
        if (oldHeaderSha256.Length != 64 || newHeaderSha256.Length != 64)
            throw new ArgumentException("头部哈希必须是 64 位十六进制");

        int firstHashIdx = ValidateBinding(exe, oldHeaderSha256);
        var patched = (byte[])exe.Clone();
        Encoding.ASCII.GetBytes(newHeaderSha256, patched.AsSpan(firstHashIdx, 64));
        ValidateBinding(patched, newHeaderSha256);
        if (IndexOf(patched, Encoding.ASCII.GetBytes(oldHeaderSha256), 0) >= 0)
            throw new InvalidOperationException("替换后仍残留旧头部哈希");
        return patched;
    }

    internal static int ValidateBinding(byte[] exe, string headerSha256)
    {
        byte[] marker = Encoding.ASCII.GetBytes(MarkerAscii);
        byte[] prefix = Encoding.ASCII.GetBytes(ValuePrefix);
        int markerIdx = IndexOf(exe, marker, 0);
        if (markerIdx < 0) throw new InvalidOperationException("ChatGPT.exe 中未找到 Electron ASAR 完整性资源（app.asar 条目）");

        byte[] oldHashBytes = Encoding.ASCII.GetBytes(headerSha256);
        int firstHashIdx = IndexOf(exe, oldHashBytes, 0);
        if (firstHashIdx < 0) throw new InvalidOperationException("ChatGPT.exe 中未找到原 app.asar 头部哈希");
        if (IndexOf(exe, oldHashBytes, firstHashIdx + 1) >= 0) throw new InvalidOperationException("ChatGPT.exe 中 app.asar 头部哈希出现多次，无法安全定位");

        int expectedValuePrefixIdx = markerIdx + marker.Length;
        if (firstHashIdx != expectedValuePrefixIdx + prefix.Length)
            throw new InvalidOperationException("ChatGPT.exe 完整性资源结构与预期不符");
        for (int i = 0; i < prefix.Length; i++)
        {
            if (exe[expectedValuePrefixIdx + i] != prefix[i])
                throw new InvalidOperationException("ChatGPT.exe 完整性资源结构与预期不符（前缀）");
        }

        int jsonStart = LastIndexOf(exe, Encoding.ASCII.GetBytes("[{"), firstHashIdx);
        int jsonEnd = IndexOf(exe, Encoding.ASCII.GetBytes("}]"), firstHashIdx + 64);
        if (jsonStart < 0 || jsonEnd < 0) throw new InvalidOperationException("ChatGPT.exe 完整性资源 JSON 边界无效");
        string json = Encoding.ASCII.GetString(exe, jsonStart, jsonEnd + 2 - jsonStart);
        try
        {
            using var doc = JsonDocument.Parse(json);
            bool found = false;
            foreach (var el in doc.RootElement.EnumerateArray())
            {
                if (!el.TryGetProperty("file", out var file) || file.GetString() != "resources\\app.asar") continue;
                string? value = el.TryGetProperty("value", out var v) ? v.GetString() : null;
                if (found || el.GetProperty("alg").GetString() != "SHA256" || value != headerSha256)
                    throw new InvalidOperationException("app.asar 完整性条目重复或校验失败");
                found = true;
            }
            if (!found) throw new InvalidOperationException("未找到 app.asar 完整性条目");
        }
        catch (JsonException ex)
        {
            throw new InvalidOperationException("ChatGPT.exe 完整性资源 JSON 解析失败：" + ex.Message, ex);
        }

        return firstHashIdx;
    }

    private static string NormalizeSha(string sha)
    {
        sha = (sha ?? "").Trim().ToLowerInvariant();
        foreach (char c in sha)
        {
            if (!Uri.IsHexDigit(c)) throw new ArgumentException("无效的 SHA-256 字符串");
        }
        return sha;
    }

    private static int IndexOf(byte[] haystack, byte[] needle, int start)
    {
        if (needle.Length == 0) return start;
        int limit = haystack.Length - needle.Length;
        for (int i = Math.Max(0, start); i <= limit; i++)
        {
            if (haystack[i] != needle[0]) continue;
            int j = 1;
            while (j < needle.Length && haystack[i + j] == needle[j]) j++;
            if (j == needle.Length) return i;
        }
        return -1;
    }

    private static int LastIndexOf(byte[] haystack, byte[] needle, int before)
    {
        if (needle.Length == 0) return before;
        int limit = Math.Min(before, haystack.Length - needle.Length);
        for (int i = limit; i >= 0; i--)
        {
            if (haystack[i] != needle[0]) continue;
            int j = 1;
            while (j < needle.Length && haystack[i + j] == needle[j]) j++;
            if (j == needle.Length) return i;
        }
        return -1;
    }
}
