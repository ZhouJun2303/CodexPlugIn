using System.Text;
using System.Text.Json;

namespace CodexMonitor;

static class DataFiles
{
    public enum ReadState { Ok, Missing, Failed }

    const int MaxPreferencesBytes = 64 * 1024;
    const int MaxSnapshotBytes = 1_048_576;
    const int LockWaitMs = 1000;
    const int LockStaleSeconds = 10;

    public static string DefaultDirectory()
        => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodexPlugIn");

    public static string SnapshotPath(string dir) => Path.Combine(dir, "monitor-snapshot.json");
    public static string ControlPath(string dir) => Path.Combine(dir, "monitor-control.json");
    public static string PreferencesPath(string dir) => Path.Combine(dir, "monitor-ui.json");
    public static string CommandPath(string dir) => Path.Combine(dir, "monitor-command.json");

    public static bool TryReadSnapshot(string path, out SnapshotFile? snapshot)
        => ReadSnapshot(path, out snapshot) == ReadState.Ok;

    public static ReadState ReadSnapshot(string path, out SnapshotFile? snapshot)
    {
        snapshot = null;
        if (!TryReadBounded(path, MaxSnapshotBytes, out byte[] bytes, out bool missing))
            return missing ? ReadState.Missing : ReadState.Failed;
        try
        {
            var parsed = Card.Parse(DecodeUtf8(bytes));
            if (parsed == null) return ReadState.Failed;
            snapshot = parsed;
            return ReadState.Ok;
        }
        catch (JsonException) { return ReadState.Failed; }
        catch (NotSupportedException) { return ReadState.Failed; }
    }

    public static void WriteOpenThread(string path, string threadId)
    {
        if (!Guid.TryParse(threadId, out var id)) return;
        long seq = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() * 10 + (Interlocked.Increment(ref _commandSeq) % 10);
        string json = "{\"version\":1,\"type\":\"open-thread\",\"threadId\":\"" + id.ToString("D") + "\",\"seq\":" + seq + "}\n";
        WriteAtomic(path, json);
    }

    static int _commandSeq;

    public static void WriteControl(string path, string display, int pid)
    {
        long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        string json = "{\"version\":1,\"display\":\"" + display + "\",\"pid\":" + pid + ",\"updatedAt\":" + now + "}\n";
        WriteAtomic(path, json);
    }

    public static string ReadControlDisplay(string path)
    {
        if (!TryReadBounded(path, 4096, out byte[] bytes, out bool missing) || missing) return "";
        try
        {
            using var doc = JsonDocument.Parse(bytes);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return "";
            if (doc.RootElement.TryGetProperty("version", out var version) && version.TryGetInt32(out int v) && v != 1)
                return "";
            if (doc.RootElement.TryGetProperty("display", out var display) && display.ValueKind == JsonValueKind.String)
                return display.GetString() ?? "";
            return "";
        }
        catch (JsonException) { return ""; }
    }

    public static ProgressStyle ReadProgress(string path)
        => ReadProgress(path, out ProgressStyle style) == ReadState.Ok ? style : ProgressStyle.Default;

    public static ReadState ReadProgress(string path, out ProgressStyle style)
    {
        style = ProgressStyle.Default;
        if (!TryReadBounded(path, MaxPreferencesBytes, out byte[] bytes, out bool missing))
            return missing ? ReadState.Missing : ReadState.Failed;
        try
        {
            using var doc = JsonDocument.Parse(bytes);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return ReadState.Failed;
            style = ParseProgress(doc.RootElement);
            return ReadState.Ok;
        }
        catch (JsonException) { return ReadState.Failed; }
    }

    static ProgressStyle ParseProgress(JsonElement root)
    {
        bool show = root.TryGetProperty("showProgressBars", out var shown) &&
            (shown.ValueKind == JsonValueKind.True || shown.ValueKind == JsonValueKind.False) &&
            shown.GetBoolean();
        if (!root.TryGetProperty("showProgressBars", out shown) && root.TryGetProperty("ShowProgressBars", out var legacyShown) &&
            (legacyShown.ValueKind == JsonValueKind.True || legacyShown.ValueKind == JsonValueKind.False))
            show = legacyShown.GetBoolean();
        double opacity = 0.36;
        double height = 4;
        if ((root.TryGetProperty("progressOpacity", out var opacityValue) || root.TryGetProperty("ProgressOpacity", out opacityValue)) &&
            opacityValue.TryGetDouble(out double parsedOpacity))
            opacity = parsedOpacity;
        if ((root.TryGetProperty("progressHeight", out var heightValue) || root.TryGetProperty("ProgressHeight", out heightValue)) &&
            heightValue.TryGetDouble(out double parsedHeight))
            height = parsedHeight;
        return ProgressStyle.Clamp(show, opacity, height);
    }

    public static bool TryReadPosition(string path, out int left, out int top)
    {
        left = 0;
        top = 0;
        if (!TryReadBounded(path, MaxPreferencesBytes, out byte[] bytes, out bool missing) || missing) return false;
        try
        {
            using var doc = JsonDocument.Parse(bytes);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return false;
            if (!TryNumber(doc.RootElement, "left", out double x) && !TryNumber(doc.RootElement, "Left", out x))
                return false;
            if (!TryNumber(doc.RootElement, "top", out double y) && !TryNumber(doc.RootElement, "Top", out y))
                return false;
            if (!double.IsFinite(x) || !double.IsFinite(y)) return false;
            left = (int)Math.Round(x);
            top = (int)Math.Round(y);
            return true;
        }
        catch (IOException) { return false; }
        catch (JsonException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    public static void WriteProgress(string path, ProgressStyle style)
    {
        using var fileLock = AcquireLock(path);
        JsonDocument? doc = ReadExistingObject(path);
        try
        {
            using var stream = new MemoryStream();
            using (var writer = new Utf8JsonWriter(stream, new JsonWriterOptions { Indented = true }))
            {
                writer.WriteStartObject();
                if (doc != null)
                {
                    foreach (var property in doc.RootElement.EnumerateObject())
                    {
                        if (IsProgressKey(property.Name)) continue;
                        property.WriteTo(writer);
                    }
                }
                writer.WriteBoolean("showProgressBars", style.Show);
                writer.WriteNumber("progressOpacity", style.Opacity);
                writer.WriteNumber("progressHeight", style.HeightPx);
                writer.WriteEndObject();
            }
            WriteAtomic(path, Encoding.UTF8.GetString(stream.ToArray()) + "\n");
        }
        finally { doc?.Dispose(); }
    }

    static bool IsProgressKey(string name)
        => name.Equals("showProgressBars", StringComparison.OrdinalIgnoreCase)
        || name.Equals("progressOpacity", StringComparison.OrdinalIgnoreCase)
        || name.Equals("progressHeight", StringComparison.OrdinalIgnoreCase);

    public static void WritePosition(string path, int left, int top)
    {
        using var fileLock = AcquireLock(path);
        JsonDocument? doc = ReadExistingObject(path);
        try
        {
            using var stream = new MemoryStream();
            using (var writer = new Utf8JsonWriter(stream, new JsonWriterOptions { Indented = true }))
            {
                writer.WriteStartObject();
                if (doc != null)
                {
                    foreach (var property in doc.RootElement.EnumerateObject())
                    {
                        if (property.NameEquals("left") || property.NameEquals("Left") ||
                            property.NameEquals("top") || property.NameEquals("Top"))
                            continue;
                        property.WriteTo(writer);
                    }
                }
                writer.WriteNumber("left", left);
                writer.WriteNumber("top", top);
                writer.WriteEndObject();
            }
            WriteAtomic(path, Encoding.UTF8.GetString(stream.ToArray()) + "\n");
        }
        finally { doc?.Dispose(); }
    }

    static JsonDocument? ReadExistingObject(string path)
    {
        if (!TryReadBounded(path, MaxPreferencesBytes, out byte[] bytes, out bool missing))
        {
            if (missing) return null;
            throw new IOException("无法读取监控偏好文件");
        }
        try
        {
            var doc = JsonDocument.Parse(bytes);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
            {
                doc.Dispose();
                throw new IOException("监控偏好文件格式无效");
            }
            return doc;
        }
        catch (JsonException e)
        {
            throw new IOException("监控偏好文件格式无效", e);
        }
    }

    static bool TryNumber(JsonElement root, string name, out double value)
    {
        value = 0;
        if (!root.TryGetProperty(name, out var property)) return false;
        if (property.ValueKind == JsonValueKind.Number && property.TryGetDouble(out value)) return true;
        return property.ValueKind == JsonValueKind.String && double.TryParse(property.GetString(), out value);
    }

    static bool TryReadBounded(string path, int maxBytes, out byte[] data, out bool missing)
    {
        data = Array.Empty<byte>();
        missing = false;
        try
        {
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (stream.Length > maxBytes) return false;
            using var memory = new MemoryStream((int)Math.Min(Math.Max(0, stream.Length), maxBytes));
            byte[] buffer = new byte[8192];
            int total = 0;
            int read;
            while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
            {
                total += read;
                if (total > maxBytes) return false;
                memory.Write(buffer, 0, read);
            }
            data = memory.ToArray();
            return true;
        }
        catch (FileNotFoundException) { missing = true; return false; }
        catch (DirectoryNotFoundException) { missing = true; return false; }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    static string DecodeUtf8(byte[] bytes)
    {
        int offset = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF ? 3 : 0;
        return Encoding.UTF8.GetString(bytes, offset, bytes.Length - offset);
    }

    static FileLock AcquireLock(string path)
    {
        string? dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        string lockPath = path + ".lock";
        long deadline = Environment.TickCount64 + LockWaitMs;
        while (true)
        {
            try
            {
                var stream = new FileStream(lockPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                try
                {
                    byte[] pid = BitConverter.GetBytes(Environment.ProcessId);
                    stream.Write(pid, 0, pid.Length);
                    stream.Flush();
                }
                catch
                {
                    stream.Dispose();
                    try { File.Delete(lockPath); } catch { /* best effort */ }
                    throw;
                }
                return new FileLock(lockPath, stream);
            }
            catch (IOException)
            {
                try
                {
                    var info = new FileInfo(lockPath);
                    if (info.Exists && (DateTime.UtcNow - info.LastWriteTimeUtc).TotalSeconds > LockStaleSeconds)
                    {
                        try { File.Delete(lockPath); } catch { /* another process may own it */ }
                        continue;
                    }
                }
                catch (IOException) { /* lock disappeared, retry */ }
                catch (UnauthorizedAccessException) { /* retry until deadline */ }
                if (Environment.TickCount64 >= deadline)
                    throw new IOException("监控偏好文件正被其他程序修改");
                Thread.Sleep(10);
            }
        }
    }

    sealed class FileLock : IDisposable
    {
        readonly string _path;
        FileStream? _stream;

        public FileLock(string path, FileStream stream)
        {
            _path = path;
            _stream = stream;
        }

        public void Dispose()
        {
            _stream?.Dispose();
            _stream = null;
            try { File.Delete(_path); } catch { /* already removed or inaccessible */ }
        }
    }

    static void WriteAtomic(string path, string text)
    {
        string? dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        string temp = path + ".tmp-" + Environment.ProcessId + "-" + Guid.NewGuid().ToString("N");
        try
        {
            File.WriteAllText(temp, text, new UTF8Encoding(false));
            File.Move(temp, path, true);
        }
        catch
        {
            try { File.Delete(temp); } catch { /* ignore */ }
            throw;
        }
    }
}
