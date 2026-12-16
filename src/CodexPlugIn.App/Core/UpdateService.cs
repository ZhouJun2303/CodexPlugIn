using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace CodexPlugIn.Core;

public enum UpdatePhase
{
    Idle,
    Checking,
    Current,
    Available,
    Downloading,
    Verifying,
    Ready,
    Cancelled,
    Error,
}

public sealed class UpdateSource
{
    public string ManifestUrl { get; init; } = "";
    public string ReleasesPage { get; init; } = "";
    public string DownloadPrefix { get; init; } = "";
    public string? ApiReleasesUrl { get; init; }
    public string? ReleasesLatestManifestUrl { get; init; }

    public static UpdateSource Default => new()
    {
        ManifestUrl = $"https://raw.githubusercontent.com/{ToolInfo.RepoOwner}/{ToolInfo.RepoName}/release/latest.json",
        ReleasesPage = ToolInfo.ReleaseUrl,
        DownloadPrefix = $"https://github.com/{ToolInfo.RepoOwner}/{ToolInfo.RepoName}/releases/download/",
        ApiReleasesUrl = $"https://api.github.com/repos/{ToolInfo.RepoOwner}/{ToolInfo.RepoName}/releases/latest",
        ReleasesLatestManifestUrl = $"https://github.com/{ToolInfo.RepoOwner}/{ToolInfo.RepoName}/releases/latest/download/latest.json",
    };

    /// <summary>Test hook: CODEXPLUGIN_UPDATE_MANIFEST_URL points at a local/mock manifest server.</summary>
    public static UpdateSource FromEnvironment()
    {
        string? manifest = Environment.GetEnvironmentVariable("CODEXPLUGIN_UPDATE_MANIFEST_URL");
        if (string.IsNullOrWhiteSpace(manifest)) return Default;
        manifest = manifest.Trim();
        if (!Uri.TryCreate(manifest, UriKind.Absolute, out var uri))
            throw new InvalidOperationException("CODEXPLUGIN_UPDATE_MANIFEST_URL 不是有效 URL");
        string origin = uri.GetLeftPart(UriPartial.Authority);
        return new UpdateSource
        {
            ManifestUrl = manifest,
            ReleasesPage = origin + "/releases/latest",
            DownloadPrefix = origin + "/releases/download/",
            ApiReleasesUrl = null,
            ReleasesLatestManifestUrl = null,
        };
    }

    public bool IsTestOverride => ApiReleasesUrl == null;
}

public sealed class UpdateNotice
{
    public string AppVersion { get; set; } = "";
    public int AppCode { get; set; }
    public string Notes { get; set; } = "";
    public string DownloadUrl { get; set; } = "";
    public string ReleaseUrl { get; set; } = "";
    public string Sha256 { get; set; } = "";
    public bool Installable { get; set; }
    public string FileName { get; set; } = "";
    public long FileSize { get; set; }
}

public sealed class UpdateCheckResult
{
    public bool Ok { get; set; }
    public bool UpToDate { get; set; }
    public bool Skipped { get; set; }
    public string CurrentVersion { get; set; } = "";
    public UpdateNotice? Notice { get; set; }
    public string Error { get; set; } = "";
    public string ReleaseUrl { get; set; } = "";
    public DateTime CheckedAt { get; set; }
}

public sealed class UpdateProgress
{
    public UpdatePhase Phase { get; set; }
    public int? Percent { get; set; }
    public long Received { get; set; }
    public long Total { get; set; }
    public double? BytesPerSecond { get; set; }
}

public sealed class UpdateState
{
    public string LastCheckAt { get; set; } = "";
    public string SkippedVersion { get; set; } = "";

    private static readonly JsonSerializerOptions Options = new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    public static string FilePath => Path.Combine(ModifierLog.DataDir, "update-state.json");

    public static UpdateState Load()
    {
        try
        {
            if (!File.Exists(FilePath)) return new UpdateState();
            return JsonSerializer.Deserialize<UpdateState>(File.ReadAllText(FilePath), Options) ?? new UpdateState();
        }
        catch
        {
            return new UpdateState();
        }
    }

    public static void Save(UpdateState state)
    {
        try
        {
            Directory.CreateDirectory(ModifierLog.DataDir);
            string tmp = FilePath + ".tmp-" + Environment.ProcessId;
            File.WriteAllText(tmp, JsonSerializer.Serialize(state, Options), new UTF8Encoding(false));
            File.Move(tmp, FilePath, true);
        }
        catch (Exception ex)
        {
            ModifierLog.Warn("保存 update-state.json 失败：" + ex.Message);
        }
    }

    public static void SkipVersion(string version)
    {
        var state = Load();
        state.SkippedVersion = version ?? "";
        state.LastCheckAt = DateTime.UtcNow.ToString("o");
        Save(state);
    }

    public bool WasCheckedTodayLocal()
    {
        if (!DateTime.TryParse(LastCheckAt, null, System.Globalization.DateTimeStyles.RoundtripKind, out var utc)) return false;
        return utc.ToLocalTime().Date == DateTime.Now.Date;
    }
}

public static class UpdateRules
{
    public static string TrimVersion(string? text)
    {
        string s = (text ?? "").Trim();
        if (s.StartsWith("v", StringComparison.OrdinalIgnoreCase)) s = s[1..];
        return s.Trim();
    }

    public static bool IsValidVersion(string? text)
        => !string.IsNullOrEmpty(text) && Regex.IsMatch(text, @"^\d+\.\d+\.\d+$");

    /// <summary>Three-part numeric comparison; pre-release or malformed versions are never newer.</summary>
    public static bool IsNewerVersion(string? remote, string? current)
    {
        if (!IsValidVersion(remote) || !IsValidVersion(current)) return false;
        var r = remote!.Split('.').Select(int.Parse).ToArray();
        var c = current!.Split('.').Select(int.Parse).ToArray();
        for (int i = 0; i < 3; i++)
        {
            if (r[i] != c[i]) return r[i] > c[i];
        }
        return false;
    }

    public static string NormalizeSha256(string? text)
    {
        string s = (text ?? "").Trim().ToLowerInvariant();
        if (s.Length != 64) return "";
        foreach (char ch in s)
        {
            if (!Uri.IsHexDigit(ch)) return "";
        }
        return s;
    }

    public static bool IsSafeFileName(string? name)
    {
        if (string.IsNullOrEmpty(name) || name.Length > 128) return false;
        if (name.Contains("..") || name.StartsWith(".", StringComparison.Ordinal)) return false;
        foreach (char ch in name)
        {
            if (!char.IsLetterOrDigit(ch) && ch != '.' && ch != '_' && ch != '-') return false;
        }
        return true;
    }

    /// <summary>Download URLs must point at a release asset under the configured prefix with a safe .exe file name.</summary>
    public static bool ValidateDownloadUrl(string? url, UpdateSource source, out string fileName)
    {
        fileName = "";
        if (string.IsNullOrWhiteSpace(url)) return false;
        if (!url.StartsWith(source.DownloadPrefix, StringComparison.Ordinal)) return false;
        if (url.Any(ch => char.IsControl(ch) || ch == '\\')) return false;
        string rest = url[source.DownloadPrefix.Length..];
        string name = rest.Split('/')[^1].Split('?')[0].Split('#')[0];
        if (!IsSafeFileName(name)) return false;
        if (!name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return false;
        fileName = name;
        return true;
    }

    public static string FormatBytes(long bytes)
    {
        if (bytes <= 0) return "0 B";
        string[] units = { "B", "KB", "MB", "GB" };
        double value = bytes;
        int index = 0;
        while (value >= 1024 && index < units.Length - 1)
        {
            value /= 1024;
            index++;
        }
        return index == 0 || value >= 100 ? $"{Math.Round(value)} {units[index]}" : $"{value:0.0} {units[index]}";
    }
}

public static class UpdateService
{
    private const int MaxManifestBytes = 512 * 1024;
    private const int MaxApiBytes = 1024 * 1024;
    private const int DownloadBufferSize = 64 * 1024;

    private static readonly HttpClient Http = CreateClient();

    private static HttpClient CreateClient()
    {
        var handler = new SocketsHttpHandler
        {
            AutomaticDecompression = DecompressionMethods.All,
            AllowAutoRedirect = true,
            ConnectTimeout = TimeSpan.FromSeconds(15),
        };
        var client = new HttpClient(handler) { Timeout = Timeout.InfiniteTimeSpan };
        client.DefaultRequestHeaders.UserAgent.ParseAdd($"{ToolInfo.Name}/{ToolInfo.Version}");
        return client;
    }

    public static string StagingDir()
    {
        string? env = Environment.GetEnvironmentVariable("CODEXPLUGIN_UPDATE_DIR");
        if (!string.IsNullOrWhiteSpace(env)) return Path.GetFullPath(env.Trim());
        return Path.Combine(ModifierLog.DataDir, "updates");
    }

    public static async Task<UpdateCheckResult> CheckForUpdateAsync(UpdateSource source, bool auto, CancellationToken ct = default)
    {
        UpdateState? state = null;
        if (auto)
        {
            state = UpdateState.Load();
            if (state.WasCheckedTodayLocal())
            {
                return new UpdateCheckResult
                {
                    Ok = true,
                    UpToDate = true,
                    Skipped = true,
                    CurrentVersion = ToolInfo.Version,
                    ReleaseUrl = source.ReleasesPage,
                    CheckedAt = DateTime.UtcNow,
                };
            }
        }

        var result = await CheckCoreAsync(source, ct).ConfigureAwait(false);
        result.CurrentVersion = ToolInfo.Version;
        if (auto && state != null && result.Ok)
        {
            state.LastCheckAt = DateTime.UtcNow.ToString("o");
            if (result.Notice != null && string.Equals(state.SkippedVersion, result.Notice.AppVersion, StringComparison.OrdinalIgnoreCase))
            {
                result.Notice = null;
                result.UpToDate = true;
            }
            UpdateState.Save(state);
        }
        return result;
    }

    private static async Task<UpdateCheckResult> CheckCoreAsync(UpdateSource source, CancellationToken ct)
    {
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(20));
        var token = timeoutCts.Token;

        string lastError = "";
        UpdateNotice? notice = null;
        var tried = new List<string>();

        void TryParseManifest(string text)
        {
            notice = ParseManifest(text, source);
        }

        if (IsAllowedFetchUrl(source.ManifestUrl, source))
        {
            tried.Add(source.ManifestUrl);
            try
            {
                string text = await GetStringLimitedAsync(source.ManifestUrl, MaxManifestBytes, token).ConfigureAwait(false);
                TryParseManifest(text);
            }
            catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
            {
                lastError = ex.Message;
            }
        }

        if (notice == null && !string.IsNullOrEmpty(source.ReleasesLatestManifestUrl) && IsAllowedFetchUrl(source.ReleasesLatestManifestUrl, source))
        {
            tried.Add(source.ReleasesLatestManifestUrl);
            try
            {
                string text = await GetStringLimitedAsync(source.ReleasesLatestManifestUrl, MaxManifestBytes, token).ConfigureAwait(false);
                TryParseManifest(text);
            }
            catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
            {
                lastError = ex.Message;
            }
        }

        if (notice == null && !string.IsNullOrEmpty(source.ApiReleasesUrl))
        {
            tried.Add(source.ApiReleasesUrl);
            try
            {
                string text = await GetStringLimitedAsync(source.ApiReleasesUrl, MaxApiBytes, token).ConfigureAwait(false);
                notice = ParseGitHubApiRelease(text, source);
            }
            catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
            {
                lastError = ex.Message;
            }
        }

        if (notice == null)
        {
            return new UpdateCheckResult
            {
                Ok = false,
                Error = string.IsNullOrWhiteSpace(lastError) ? "无法获取更新信息" : lastError,
                ReleaseUrl = source.ReleasesPage,
                CheckedAt = DateTime.UtcNow,
            };
        }

        notice.ReleaseUrl = string.IsNullOrWhiteSpace(notice.ReleaseUrl) ? source.ReleasesPage : notice.ReleaseUrl;
        if (!UpdateRules.IsNewerVersion(notice.AppVersion, ToolInfo.Version))
        {
            return new UpdateCheckResult
            {
                Ok = true,
                UpToDate = true,
                ReleaseUrl = notice.ReleaseUrl,
                CheckedAt = DateTime.UtcNow,
            };
        }
        return new UpdateCheckResult
        {
            Ok = true,
            UpToDate = false,
            Notice = notice,
            ReleaseUrl = notice.ReleaseUrl,
            CheckedAt = DateTime.UtcNow,
        };
    }

    public static UpdateNotice ParseManifest(string json, UpdateSource source)
    {
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object) throw new InvalidDataException("更新清单格式无效");

        string version = UpdateRules.TrimVersion(GetStr(root, "appVersion"));
        if (!UpdateRules.IsValidVersion(version)) throw new InvalidDataException("更新清单缺少有效的 appVersion（需要 x.y.z）");

        string notes = GetStr(root, "notes").Trim();
        string legacy = GetStr(root, "downloadUrl").Trim();
        string releaseUrl = GetStr(root, "releaseUrl").Trim();
        if (releaseUrl.Length == 0) releaseUrl = source.ReleasesPage;

        string winUrl = "";
        string winSha = "";
        long winSize = 0;
        if (root.TryGetProperty("downloads", out var downloads) && downloads.ValueKind == JsonValueKind.Object &&
            downloads.TryGetProperty("windows", out var windows))
        {
            if (windows.ValueKind == JsonValueKind.String)
            {
                winUrl = (windows.GetString() ?? "").Trim();
            }
            else if (windows.ValueKind == JsonValueKind.Object)
            {
                winUrl = GetStr(windows, "url").Trim();
                winSha = GetStr(windows, "sha256").Trim();
                if (windows.TryGetProperty("size", out var sizeEl) && sizeEl.TryGetInt64(out long size)) winSize = size;
            }
        }

        string url = winUrl.Length > 0 ? winUrl : legacy;
        string normalizedSha = UpdateRules.NormalizeSha256(winSha);
        bool urlOk = UpdateRules.ValidateDownloadUrl(url, source, out string fileName);
        int appCode = 0;
        if (root.TryGetProperty("appCode", out var codeEl) && codeEl.TryGetInt32(out int code)) appCode = code;

        return new UpdateNotice
        {
            AppVersion = version,
            AppCode = appCode,
            Notes = notes,
            DownloadUrl = url,
            ReleaseUrl = releaseUrl,
            Sha256 = normalizedSha,
            FileName = urlOk ? fileName : "",
            FileSize = winSize,
            Installable = urlOk && normalizedSha.Length == 64,
        };
    }

    private static UpdateNotice ParseGitHubApiRelease(string json, UpdateSource source)
    {
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object) throw new InvalidDataException("GitHub release 响应格式无效");
        string version = UpdateRules.TrimVersion(GetStr(root, "tag_name"));
        if (!UpdateRules.IsValidVersion(version)) throw new InvalidDataException("GitHub release 缺少有效 tag");
        string notes = GetStr(root, "body").Trim();
        string releaseUrl = GetStr(root, "html_url").Trim();
        if (releaseUrl.Length == 0) releaseUrl = source.ReleasesPage;

        string url = "";
        string sha = "";
        long size = 0;
        if (root.TryGetProperty("assets", out var assets) && assets.ValueKind == JsonValueKind.Array)
        {
            JsonElement? best = null;
            foreach (var asset in assets.EnumerateArray())
            {
                string name = GetStr(asset, "name");
                if (!name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) continue;
                if (best == null || name.StartsWith("CodexPlugIn", StringComparison.OrdinalIgnoreCase))
                    best = asset;
                if (name.Equals("CodexPlugIn.exe", StringComparison.OrdinalIgnoreCase)) break;
            }
            if (best.HasValue)
            {
                var asset = best.Value;
                url = GetStr(asset, "browser_download_url").Trim();
                string digest = GetStr(asset, "digest").Trim();
                if (digest.StartsWith("sha256:", StringComparison.OrdinalIgnoreCase)) sha = digest["sha256:".Length..].Trim();
                if (asset.TryGetProperty("size", out var sizeEl) && sizeEl.TryGetInt64(out long sz)) size = sz;
            }
        }

        string normalizedSha = UpdateRules.NormalizeSha256(sha);
        bool urlOk = UpdateRules.ValidateDownloadUrl(url, source, out string fileName);
        return new UpdateNotice
        {
            AppVersion = version,
            Notes = notes,
            DownloadUrl = url,
            ReleaseUrl = releaseUrl,
            Sha256 = normalizedSha,
            FileName = urlOk ? fileName : "",
            FileSize = size,
            Installable = urlOk && normalizedSha.Length == 64,
        };
    }

    public static async Task<string> DownloadUpdateAsync(
        UpdateNotice notice,
        UpdateSource source,
        Action<UpdateProgress>? onProgress = null,
        CancellationToken ct = default)
    {
        if (!notice.Installable)
            throw new InvalidOperationException("这个版本没有可用的自动更新包（需要发布资产 .exe 且提供 SHA-256）。");
        if (!UpdateRules.ValidateDownloadUrl(notice.DownloadUrl, source, out string fileName))
            throw new InvalidOperationException("更新下载地址不在允许的发布源内，已拒绝。");
        string expectedSha = UpdateRules.NormalizeSha256(notice.Sha256);
        if (expectedSha.Length != 64) throw new InvalidOperationException("更新包缺少有效的 SHA-256。");

        string stagedDir = StagingDir();
        Directory.CreateDirectory(stagedDir);
        string version = UpdateRules.TrimVersion(notice.AppVersion);
        string dest = Path.Combine(stagedDir, $"CodexPlugIn-{version}.exe");
        string partial = dest + ".partial";
        try { if (File.Exists(partial)) File.Delete(partial); } catch { /* ignore */ }

        void Report(UpdateProgress p)
        {
            try { onProgress?.Invoke(p); } catch { /* ignore listener errors */ }
        }

        Report(new UpdateProgress { Phase = UpdatePhase.Downloading, Percent = null, Received = 0, Total = notice.FileSize });
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, notice.DownloadUrl);
            using var response = await Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
                throw new InvalidOperationException($"下载更新包失败：HTTP {(int)response.StatusCode}");
            long total = response.Content.Headers.ContentLength ?? notice.FileSize;
            var sw = Stopwatch.StartNew();
            long got = 0;
            int lastPercent = -1;
            long lastReportMs = -1000;
            using var hasher = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            await using (var input = await response.Content.ReadAsStreamAsync(ct).ConfigureAwait(false))
            await using (var output = new FileStream(partial, FileMode.Create, FileAccess.Write, FileShare.None, DownloadBufferSize, useAsync: true))
            {
                byte[] buffer = new byte[DownloadBufferSize];
                int read;
                while ((read = await input.ReadAsync(buffer.AsMemory(0, buffer.Length), ct).ConfigureAwait(false)) > 0)
                {
                    hasher.AppendData(buffer, 0, read);
                    await output.WriteAsync(buffer.AsMemory(0, read), ct).ConfigureAwait(false);
                    got += read;
                    int percent = total > 0 ? (int)Math.Min(100, got * 100 / total) : -1;
                    long nowMs = sw.ElapsedMilliseconds;
                    if (percent != lastPercent || nowMs - lastReportMs >= 200)
                    {
                        lastPercent = percent;
                        lastReportMs = nowMs;
                        double speed = nowMs > 0 ? got * 1000.0 / nowMs : 0;
                        Report(new UpdateProgress
                        {
                            Phase = UpdatePhase.Downloading,
                            Percent = percent >= 0 ? percent : null,
                            Received = got,
                            Total = total > 0 ? total : 0,
                            BytesPerSecond = speed,
                        });
                    }
                }
            }
            if (got == 0 || (total > 0 && got != total))
                throw new IOException("更新包下载不完整");

            Report(new UpdateProgress { Phase = UpdatePhase.Verifying, Percent = 100, Received = got, Total = Math.Max(total, got) });
            string actualSha = Convert.ToHexString(hasher.GetHashAndReset()).ToLowerInvariant();
            if (!string.Equals(actualSha, expectedSha, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("更新包 SHA-256 校验失败，已丢弃下载的文件。");

            File.Move(partial, dest, true);
            try
            {
                foreach (var old in Directory.EnumerateFiles(stagedDir, "CodexPlugIn-*.exe"))
                {
                    if (!string.Equals(old, dest, StringComparison.OrdinalIgnoreCase)) File.Delete(old);
                }
            }
            catch { /* cleanup best effort */ }

            Report(new UpdateProgress { Phase = UpdatePhase.Ready, Percent = 100, Received = got, Total = Math.Max(total, got) });
            ModifierLog.Info($"更新包已下载并校验：{dest}（{fileName}，{got} 字节）");
            return dest;
        }
        catch
        {
            try { if (File.Exists(partial)) File.Delete(partial); } catch { /* ignore */ }
            throw;
        }
    }

    /// <summary>Launches the freshly downloaded exe as the updater helper, then the caller must exit.</summary>
    public static void LaunchUpdater(string stagedExePath)
    {
        string currentExe = Environment.ProcessPath ?? "";
        if (!Path.GetFileName(currentExe).Equals("CodexPlugIn.exe", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("当前不是以发布版 CodexPlugIn.exe 运行，无法自动替换。开发模式下请直接重新构建。");
        string arguments = $"--apply-update --pid {Environment.ProcessId} --target \"{currentExe}\" --relaunch";
        var psi = new ProcessStartInfo(stagedExePath, arguments)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = Path.GetDirectoryName(stagedExePath) ?? "",
        };
        try
        {
            Process.Start(psi);
        }
        catch (Win32Exception)
        {
            Process.Start(new ProcessStartInfo(stagedExePath, arguments) { UseShellExecute = true });
        }
    }

    /// <summary>Hidden helper mode executed by the downloaded exe: wait for the old process, replace it, relaunch.</summary>
    public static int ApplyUpdateHelper(int pid, string targetPath, string? sourcePath, bool relaunch, Action<string> output)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(targetPath)) throw new ArgumentException("缺少 --target");
            targetPath = Path.GetFullPath(targetPath);
            string source = string.IsNullOrWhiteSpace(sourcePath) ? (Environment.ProcessPath ?? "") : Path.GetFullPath(sourcePath);
            if (!File.Exists(source)) throw new FileNotFoundException("找不到更新程序自身：" + source);
            if (!File.Exists(targetPath) && !Directory.Exists(Path.GetDirectoryName(targetPath)))
                throw new DirectoryNotFoundException("目标目录不存在：" + Path.GetDirectoryName(targetPath));

            if (pid > 0 && pid != Environment.ProcessId)
            {
                try
                {
                    using var proc = Process.GetProcessById(pid);
                    if (!proc.WaitForExit(30000))
                    {
                        output("等待旧版本 CodexPlugIn 退出超时。");
                        return 1;
                    }
                }
                catch (ArgumentException)
                {
                    // Already exited.
                }
            }
            Thread.Sleep(300);

            string sourceSha = AsarUtil.Sha256File(source);
            string tempPath = targetPath + ".new";
            File.Copy(source, tempPath, true);
            string tempSha = AsarUtil.Sha256File(tempPath);
            if (!string.Equals(sourceSha, tempSha, StringComparison.OrdinalIgnoreCase))
            {
                try { File.Delete(tempPath); } catch { }
                throw new IOException("更新文件复制校验失败");
            }

            Exception? lastError = null;
            for (int attempt = 0; attempt < 30; attempt++)
            {
                try
                {
                    File.Move(tempPath, targetPath, true);
                    lastError = null;
                    break;
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    lastError = ex;
                    Thread.Sleep(300);
                }
            }
            if (lastError != null)
            {
                try { if (File.Exists(tempPath)) File.Delete(tempPath); } catch { }
                throw new IOException("替换目标文件失败（可能仍在被占用）：" + lastError.Message, lastError);
            }

            string finalSha = AsarUtil.Sha256File(targetPath);
            if (!string.Equals(finalSha, sourceSha, StringComparison.OrdinalIgnoreCase))
                throw new IOException("替换后的目标文件校验失败");
            ModifierLog.Info($"自动更新完成：{targetPath}（{sourceSha[..12]}…，版本 {ToolInfo.Version}）");
            output($"更新完成：{targetPath}");

            if (relaunch)
            {
                try
                {
                    Process.Start(new ProcessStartInfo(targetPath)
                    {
                        UseShellExecute = true,
                        WorkingDirectory = Path.GetDirectoryName(targetPath) ?? "",
                    });
                }
                catch (Exception ex)
                {
                    ModifierLog.Warn("更新后启动失败：" + ex.Message);
                    output("更新已完成，但自动启动失败，请手动打开：" + targetPath);
                }
            }
            return 0;
        }
        catch (Exception ex)
        {
            ModifierLog.Error("应用更新失败：" + ex);
            output("应用更新失败：" + ex.Message);
            return 1;
        }
    }

    // ---------- HTTP helpers ----------

    private static bool IsAllowedFetchUrl(string? url, UpdateSource source)
    {
        if (string.IsNullOrWhiteSpace(url)) return false;
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)) return false;
        if (uri.Scheme == Uri.UriSchemeHttps) return true;
        if (uri.Scheme == Uri.UriSchemeHttp && uri.IsLoopback && source.IsTestOverride) return true;
        return false;
    }

    private static async Task<string> GetStringLimitedAsync(string url, int maxBytes, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        using var response = await Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw new InvalidOperationException($"HTTP {(int)response.StatusCode}（{url}）");
        await using var stream = await response.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
        using var ms = new MemoryStream();
        byte[] buffer = new byte[16 * 1024];
        int read;
        while ((read = await stream.ReadAsync(buffer.AsMemory(0, buffer.Length), ct).ConfigureAwait(false)) > 0)
        {
            if (ms.Length + read > maxBytes) throw new InvalidDataException("更新清单过大");
            ms.Write(buffer, 0, read);
        }
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    private static string GetStr(JsonElement obj, string name)
        => obj.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.String ? (p.GetString() ?? "") : "";

    public static JsonSerializerOptions CliJsonOptions => new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };
}
