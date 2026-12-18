using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Win32;

namespace CodexPlugIn.Core;

public static class SelfTest
{
    public static int Run(Action<string> output, IReadOnlyList<string>? overrideDirectories = null)
    {
        int passed = 0;
        int failed = 0;

        void Ok(string name, string? detail = null)
        {
            passed++;
            output($"PASS  {name}" + (string.IsNullOrEmpty(detail) ? "" : " — " + detail));
        }
        void Fail(string name, string detail)
        {
            failed++;
            output($"FAIL  {name} — {detail}");
        }

        try
        {
            if (TestEmbeddedResources(out string resDetail)) Ok("embedded runtime resources", resDetail);
            else Fail("embedded runtime resources", resDetail);
        }
        catch (Exception ex) { Fail("embedded runtime resources", ex.Message); }

        try
        {
            TestCompatibility();
            Ok("unlisted versions, writable packages, pending recovery and known hash mismatch");
        }
        catch (Exception ex) { Fail("compatibility", ex.ToString()); }

        try
        {
            TestCompatibleBuild();
            Ok("26.x compatibility, signature & ASAR binding, patch, backup validation and re-evaluation");
        }
        catch (Exception ex) { Fail("same-major compatibility", ex.ToString()); }

        try
        {
            TestWritablePackage();
            TestDirectoryLaunch();
            Ok("writable package layout and independent launch selection before and after restore");
        }
        catch (Exception ex) { Fail("writable package helpers", ex.ToString()); }

        try
        {
            TestDesktopLaunch();
            Ok("Codex shortcuts, URL protocol, App Paths, repair, restore and external edits");
        }
        catch (Exception ex) { Fail("desktop launch", ex.ToString()); }

        try
        {
            int reads = 0;
            string delayed() => ++reads < 3 ? @"C:\Windows\System32\OpenWith.exe" : DesktopLaunch.LayoutExe;
            if (DesktopLaunch.NeedsChoice(DesktopLaunch.LayoutExe.ToUpperInvariant()) ||
                !DesktopLaunch.NeedsChoice(@"C:\Program Files\WindowsApps\OpenAI.Codex_test\app\ChatGPT.exe") ||
                !DesktopLaunch.WaitForChoiceAsync(delayed, 0).GetAwaiter().GetResult() || reads != 3 ||
                DesktopLaunch.WaitForChoiceAsync(() => "", 0).GetAwaiter().GetResult())
                throw new InvalidOperationException("Protocol target detection or retry failed");
            Ok("CODEX protocol picker, matching executable, delayed association and no selection");
        }
        catch (Exception ex) { Fail("protocol choice", ex.ToString()); }

        try
        {
            TestConsoleLauncher();
            Ok("visible cmd launcher quoting and batch script");
        }
        catch (Exception ex) { Fail("cmd launcher helpers", ex.ToString()); }

        try
        {
            TestConfigRecovery();
            Ok("configuration backup, exact byte restore and external edits");
        }
        catch (Exception ex) { Fail("configuration recovery", ex.ToString()); }

        try
        {
            TestRecoveryPreflight();
            Ok("recovery preflight, backup and external change checks");
        }
        catch (Exception ex) { Fail("recovery preflight", ex.ToString()); }

        try
        {
            TestReinjectPreflight();
            Ok("reinject selection and rejection of stale or pending records");
        }
        catch (Exception ex) { Fail("reinject preflight", ex.ToString()); }

        try
        {
            if (TestSyntheticAsar(out string synDetail)) Ok("synthetic asar round-trip & patch", synDetail);
            else Fail("synthetic asar round-trip & patch", synDetail);
        }
        catch (Exception ex) { Fail("synthetic asar round-trip & patch", ex.ToString()); }

        try
        {
            string detail = TestRealInstallation(output, overrideDirectories);
            if (detail.StartsWith("FAIL", StringComparison.Ordinal)) Fail("installation compatibility", detail[5..].TrimStart(' ', ':'));
            else Ok("installation compatibility", detail);
        }
        catch (Exception ex) { Fail("installation compatibility", ex.ToString()); }

        try
        {
            var installs = PackageLocator.Locate(PatchStateStore.Load(), overrideDirectories);
            var lines = installs.Select(i => $"{i.StateLabel}: {i.DisplayName} [{i.Version}] @ {i.InstallLocation}");
            Ok("auto-detect installations", installs.Count == 0 ? "none detected" : string.Join(" | ", lines));
        }
        catch (Exception ex) { Fail("auto-detect installations", ex.Message); }

        try
        {
            int? policy = PolicyHelper.ReadCurrent();
            Ok("update-block policy readability", $"AutoDownload = {(policy.HasValue ? policy.Value.ToString() : "(not set)")}, patch-state {(PatchStateStore.Load() == null ? "absent" : "present")}");
        }
        catch (Exception ex) { Fail("update-block policy readability", ex.Message); }

        try
        {
            string hash = new('a', 64);
            var src = UpdateSource.Default;
            string manifest = "{\"appVersion\":\"9.9.9\",\"notes\":\"n\",\"doc\":1,\"downloads\":{\"windows\":{\"url\":\"" +
                "https://github.com/ZhouJun2303/CodexPlugIn/releases/download/v9.9.9/CodexPlugIn-9.9.9.exe\",\"sha256\":\"" + hash +
                "\",\"size\":123}}}";
            var notice = UpdateService.ParseManifest(manifest, src);
            if (!notice.Installable || notice.FileName != "CodexPlugIn-9.9.9.exe" || notice.Sha256 != hash || notice.FileSize != 123)
                throw new InvalidOperationException("valid manifest did not parse as installable");
            var foreign = UpdateService.ParseManifest(manifest.Replace(
                "https://github.com/ZhouJun2303/CodexPlugIn/releases/download/v9.9.9/", "https://evil.example/"), src);
            if (foreign.Installable) throw new InvalidOperationException("foreign download host must be rejected");
            var noHash = UpdateService.ParseManifest(manifest.Replace(hash, ""), src);
            if (noHash.Installable) throw new InvalidOperationException("manifest without sha256 must not be installable");
            if (!UpdateRules.IsNewerVersion("1.0.10", "1.0.9")) throw new InvalidOperationException("numeric version comparison failed");
            if (UpdateRules.IsNewerVersion("1.0.0", "1.0.0") || UpdateRules.IsNewerVersion("2.0.0-beta", "1.0.0") || UpdateRules.IsNewerVersion("v1.0.1", "1.0.0"))
                throw new InvalidOperationException("invalid version must not be newer");
            Ok("update manifest & URL safety rules", $"current {ToolInfo.Version}, manifest 9.9.9 rejected foreign host & missing hash");
        }
        catch (Exception ex) { Fail("update manifest & URL safety rules", ex.Message); }

        output("");
        output($"SELF-TEST RESULT: {passed} passed, {failed} failed");
        return failed == 0 ? 0 : 1;
    }

    private static bool TestEmbeddedResources(out string detail)
    {
        var files = RuntimeResources.LoadAll();
        var missing = RuntimeResources.RequiredFiles.Where(f => !files.ContainsKey(f) || files[f].Length == 0).ToList();
        if (missing.Count > 0) { detail = "missing: " + string.Join(", ", missing); return false; }
        string bootstrap = Encoding.UTF8.GetString(files["bootstrap.js"]);
        string ui = Encoding.UTF8.GetString(files["ui.js"]);
        if (!bootstrap.Contains("plugin.js") || !bootstrap.Contains("update-block") || !ui.Contains("__codexPluginApply"))
        {
            detail = "resource content sanity check failed";
            return false;
        }
        detail = $"{files.Count} files, {files.Values.Sum(v => (long)v.Length)} bytes";
        return true;
    }

    private static JsonObject FileNode(byte[] content, long offset)
    {
        return new JsonObject
        {
            ["size"] = (long)content.Length,
            ["offset"] = offset.ToString(System.Globalization.CultureInfo.InvariantCulture),
            ["integrity"] = AsarUtil.BuildIntegrityNode(content),
        };
    }

    private static byte[] BuildSyntheticAsar()
    {
        byte[] main = Encoding.UTF8.GetBytes("console.log('main');\n");
        byte[] a = Encoding.UTF8.GetBytes("hello a\n");
        byte[] dup = Encoding.UTF8.GetBytes("shared-content\n");
        byte[] z = Encoding.UTF8.GetBytes("tail file\n");
        long offMain = 0;
        long offA = main.Length;
        long offDup = offA + a.Length;
        long offTail = offDup + dup.Length;
        long total = offTail + z.Length;
        byte[] data = new byte[total];
        Buffer.BlockCopy(main, 0, data, (int)offMain, main.Length);
        Buffer.BlockCopy(a, 0, data, (int)offA, a.Length);
        Buffer.BlockCopy(dup, 0, data, (int)offDup, dup.Length);
        Buffer.BlockCopy(z, 0, data, (int)offTail, z.Length);

        var root = new JsonObject
        {
            ["files"] = new JsonObject
            {
                ["main.js"] = FileNode(main, offMain),
                ["dir"] = new JsonObject
                {
                    ["files"] = new JsonObject
                    {
                        ["a.txt"] = FileNode(a, offA),
                        ["dup1.txt"] = FileNode(dup, offDup),
                        ["dup2.txt"] = FileNode(dup, offDup),
                        ["empty.txt"] = FileNode(Array.Empty<byte>(), offTail),
                        ["z.txt"] = FileNode(z, offTail),
                    },
                },
                ["native.node"] = new JsonObject
                {
                    ["size"] = 123,
                    ["unpacked"] = true,
                },
            },
        };
        byte[] headerJson = AsarUtil.Utf8(root.ToJsonString(AsarUtil.CompactJson));
        int pad = (4 - (headerJson.Length % 4)) % 4;
        int payloadSize = 4 + headerJson.Length + pad;
        int headerPickleSize = 4 + payloadSize;
        using var ms = new MemoryStream(8 + headerPickleSize + data.Length);
        AsarUtil.WriteU32(ms, 4);
        AsarUtil.WriteU32(ms, (uint)headerPickleSize);
        AsarUtil.WriteU32(ms, (uint)payloadSize);
        AsarUtil.WriteU32(ms, (uint)headerJson.Length);
        ms.Write(headerJson, 0, headerJson.Length);
        for (int i = 0; i < pad; i++) ms.WriteByte(0);
        ms.Write(data, 0, data.Length);
        return ms.ToArray();
    }

    private static void TestCompatibility()
    {
        using var test = new TemporaryInstall();
        var rec = test.Record;
        var package = new JsonObject
        {
            ["version"] = "99.9999.99999",
            ["name"] = "openai-codex-electron",
            ["main"] = PatchManifest.All[0].MainEntryPath,
        };
        var additions = new Dictionary<string, byte[]> {
            ["package.json"] = AsarUtil.Utf8(package.ToJsonString()),
            [PatchManifest.All[0].MainEntryPath] = AsarUtil.Utf8("/* test */"),
        };
        var bytes = AsarPatcher.Build(BuildSyntheticAsar(), new Dictionary<string, byte[]>(), additions, out _, out _);
        File.WriteAllBytes(rec.AsarPath, bytes);
        File.WriteAllText(Path.Combine(rec.AppDir, "resources", "webview.asar"), "fixture");
        CodexInstallation Probe(bool force, PatchState? state = null) =>
            PackageLocator.Locate(state, [rec.AppDir], force).Single();
        var standard = Probe(false);
        if (standard.State != InstallState.UnsupportedVersion) throw new Exception(standard.Reason);
        var forced = Probe(true);
        if (forced.State != InstallState.UnsupportedBuild || forced.HeaderSha256.Length != 64 ||
            forced.SelectableForInject || forced.Compatibility == "未评估") throw new Exception(forced.Reason);
        var pending = Probe(true, new PatchState { Installs = [rec] });
        if (pending.State != InstallState.PendingRecovery) throw new Exception(pending.Reason);
        File.WriteAllText(Path.Combine(rec.AppDir, "AppxManifest.xml"), "<Package />");
        var packaged = Probe(true);
        if (packaged.State != InstallState.UnsupportedBuild || packaged.Protected || packaged.SelectableForInject)
            throw new Exception(packaged.Reason + " (loose package must not be treated as protected)");
        var store = new CodexInstallation
        {
            InstallLocation = @"C:\Program Files\WindowsApps\OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0",
        };
        if (!store.Protected) throw new Exception("WindowsApps location was not marked protected");
        packaged.Version = PatchManifest.All[0].Version;
        PackageLocator.Evaluate(packaged, null, true);
        if (packaged.State != InstallState.UnsupportedBuild) throw new Exception("Known mismatch accepted");
        bytes[^1] ^= 1;
        File.WriteAllBytes(rec.AsarPath, bytes);
        var damaged = Probe(true);
        if (damaged.State != InstallState.Invalid || AsarUtil.Sha256File(rec.AsarPath) != AsarUtil.Sha256Hex(bytes))
            throw new Exception("Damaged archive was accepted or changed");
    }

    private static void TestCompatibleBuild()
    {
        using var test = new TemporaryInstall();
        var rec = test.Record;
        const string about = "26.1216.11921";
        const string version = "26.1216.5123.0";
        var profile = PatchManifest.All[0];
        var metadata = new JsonObject
        {
            ["version"] = about, ["name"] = "openai-codex-electron", ["main"] = profile.MainEntryPath,
        };
        var bytes = AsarPatcher.Build(BuildSyntheticAsar(), new Dictionary<string, byte[]>(),
            new Dictionary<string, byte[]> {
                ["package.json"] = AsarUtil.Utf8(metadata.ToJsonString()),
                [profile.MainEntryPath] = AsarUtil.Utf8("/* synthetic entry */"),
            }, out var header, out _);
        var exe = AsarUtil.Utf8($$"""[{"file":"resources\\app.asar","alg":"SHA256","value":"{{header}}"}]""");
        File.WriteAllBytes(rec.AsarPath, bytes);
        File.WriteAllBytes(rec.ExePath, exe);
        File.WriteAllText(Path.Combine(rec.AppDir, "resources", "webview.asar"), "fixture");
        int signatures = 0;
        void FixturePublisher(string path)
        {
            if (!File.ReadAllBytes(path).SequenceEqual(exe)) throw new InvalidDataException("unexpected fixture");
            signatures++;
        }
        CodexInstallation Check(string package, bool force = false)
        {
            var inst = new CodexInstallation
            {
                Version = package, AsarPath = rec.AsarPath, ExePath = rec.ExePath,
                AsarSha256 = AsarUtil.Sha256File(rec.AsarPath), ExeSha256 = AsarUtil.Sha256File(rec.ExePath),
            };
            PackageLocator.EvaluateOriginal(inst, force, FixturePublisher);
            return inst;
        }
        if (!PatchManifest.IsCompatibleVersion("26.1212.6000.1", "26.1212.50000") ||
            PatchManifest.IsCompatibleVersion(version, "26.1216") ||
            PatchManifest.IsCompatibleVersion("27.1216.5123.0", about) ||
            PatchManifest.IsCompatibleVersion("broken", about) ||
            Check("26.1212.9999.0", true).SelectableForInject ||
            Check(profile.Version, true).State != InstallState.UnsupportedBuild || signatures != 0)
            throw new Exception("Wrong version or conflicting known build accepted");

        var directory = Check("");
        var ready = Check(version);
        if (!directory.SelectableForInject || !ready.SelectableForInject || ready.IsKnownBuild ||
            !ready.IsCompatibleBuild || ready.Manifest == null || signatures != 2 ||
            ready.Manifest.Version != version || directory.Manifest?.Version != about ||
            ready.Manifest.AboutVersion != about || ready.Manifest.OriginalHeaderSha256 != header)
            throw new Exception("Same-major verification failed: " + ready.Reason);
        var unsigned = PackageLocator.Locate(null, [rec.AppDir], true).Single();
        if (unsigned.SelectableForInject || !unsigned.Reason.Contains("签名无效或无法验证"))
            throw new Exception("Unsigned build must fail real publisher verification: " + unsigned.Reason);

        var patch = PatchBuilder.Build(bytes, exe, ready.Manifest, RuntimeResources.LoadAll());
        ExeIntegrity.ValidateBinding(patch.PatchedExe, patch.NewHeaderSha256);
        File.WriteAllBytes(rec.BackupAsar, bytes);
        File.WriteAllBytes(rec.BackupExe, exe);
        rec.ManifestId = ready.Manifest.Id;
        rec.Version = version;
        rec.OriginalAsarSha256 = ready.AsarSha256;
        rec.OriginalExeSha256 = ready.ExeSha256;
        rec.OriginalAsarSize = bytes.Length;
        rec.OriginalExeSize = exe.Length;
        rec.PatchedAsarSha256 = patch.PatchedAsarSha256;
        rec.PatchedExeSha256 = patch.PatchedExeSha256;
        File.WriteAllBytes(rec.AsarPath, patch.PatchedAsar);
        File.WriteAllBytes(rec.ExePath, patch.PatchedExe);
        if (Check(version, true).SelectableForInject) throw new Exception("Duplicate injection accepted");
        Injector.ValidateRestore(rec);
        Injector.ValidateCompatibleBackup(rec, FixturePublisher);
        rec.ManifestId += "x";
        try { Injector.ValidateCompatibleBackup(rec, FixturePublisher); throw new Exception("Wrong manifest ID accepted"); }
        catch (InvalidDataException) { }
        rec.ManifestId = ready.Manifest.Id;
        File.Copy(rec.BackupAsar, rec.AsarPath, true);
        if (Check(version).SelectableForInject) throw new Exception("Mismatched executable and archive accepted");
        File.Copy(rec.BackupExe, rec.ExePath, true);
        if (Check(version).Manifest != ready.Manifest) throw new Exception("Re-evaluation lost original manifest");
        // A failed config cleanup can leave an old injected record behind while
        // the official files have already been restored (or reinstalled). The
        // stale record must not make the original installation permanently
        // unusable; a pending record still requires explicit recovery.
        rec.Status = "injected";
        var staleState = new PatchState { Installs = [rec] };
        var reinstalled = new CodexInstallation
        {
            Version = version, AsarPath = rec.AsarPath, ExePath = rec.ExePath,
            WebviewAsarPath = Path.Combine(rec.AppDir, "resources", "webview.asar"),
        };
        PackageLocator.Evaluate(reinstalled, staleState, true, FixturePublisher);
        if (reinstalled.State != InstallState.Ready || !reinstalled.SelectableForInject ||
            !reinstalled.Reason.Contains("旧恢复记录"))
            throw new Exception("Stale record blocked an official reinstall: " + reinstalled.Reason);
        rec.Status = "pending";
        PackageLocator.Evaluate(reinstalled, staleState, true, FixturePublisher);
        if (reinstalled.State != InstallState.PendingRecovery)
            throw new Exception("Pending recovery record was bypassed");
        rec.Status = "injected";
        File.WriteAllText(rec.BackupExe, "corrupt");
        try { Injector.ValidateCompatibleBackup(rec, FixturePublisher); throw new Exception("Corrupt backup accepted"); }
        catch (InvalidDataException) { }
    }

    private static void TestWritablePackage()
    {
        if (!WritablePackage.IsProtectedLocation(@"C:\Program Files\WindowsApps\OpenAI.Codex_1.0.0.0_x64__x"))
            throw new Exception("WindowsApps path not detected as protected");
        if (WritablePackage.IsProtectedLocation(@"C:\Users\test\AppData\Local\CodexPlugIn\registered\OpenAI.Codex_2p2nqsd0c76g0"))
            throw new Exception("User-writable registered package marked protected");
        string manifest = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<Package><Identity Name=\"OpenAI.Codex\" ProcessorArchitecture=\"x64\" Version=\"26.1212.4238.0\" Publisher=\"CN=test\" /></Package>";
        using var test = new TemporaryInstall();
        string source = Directory.CreateDirectory(Path.Combine(test.Root, "package")).FullName;
        string dest = Path.Combine(test.Root, "copy");
        Directory.CreateDirectory(Path.Combine(source, "app", "resources"));
        Directory.CreateDirectory(Path.Combine(source, "AppxMetadata"));
        File.WriteAllText(Path.Combine(source, "AppxManifest.xml"), manifest);
        File.WriteAllText(Path.Combine(source, "AppxSignature.p7x"), "sig");
        File.WriteAllText(Path.Combine(source, "AppxBlockMap.xml"), "map");
        File.WriteAllText(Path.Combine(source, "AppxMetadata", "CodeIntegrity.cat"), "cat");
        File.WriteAllText(Path.Combine(source, "app", "ChatGPT.exe"), "exe");
        string asar = Path.Combine(source, "app", "resources", "app.asar");
        File.WriteAllText(asar, "asar");
        File.SetAttributes(asar, File.GetAttributes(asar) | FileAttributes.ReadOnly);
        int copied = WritablePackage.CopyPackageLayout(source, dest);
        if (copied != 3 || !File.Exists(Path.Combine(dest, "AppxManifest.xml")) ||
            !File.Exists(Path.Combine(dest, "app", "resources", "app.asar")) ||
            File.Exists(Path.Combine(dest, "AppxSignature.p7x")) ||
            File.Exists(Path.Combine(dest, "AppxBlockMap.xml")) ||
            Directory.Exists(Path.Combine(dest, "AppxMetadata")))
            throw new Exception("Package layout copy filtering failed");
        if ((File.GetAttributes(Path.Combine(dest, "app", "resources", "app.asar")) & FileAttributes.ReadOnly) != 0)
            throw new Exception("Copied package file kept ReadOnly attribute");
        if (File.ReadAllText(Path.Combine(dest, "AppxManifest.xml")) != manifest)
            throw new Exception("Independent directory must keep the original manifest");
    }

    private static void TestDirectoryLaunch()
    {
        using var test = new TemporaryInstall();
        string manifest = Path.Combine(test.Root, "AppxManifest.xml");
        File.WriteAllText(manifest, """
            <Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10">
              <Identity Name="OpenAI.Codex" ProcessorArchitecture="x64" Version="26.1212.4238.1"
                        Publisher="CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B" />
            </Package>
            """);
        File.WriteAllText(Path.Combine(test.Record.AppDir, "resources", "webview.asar"), "fixture");
        var retained = PackageLocator.FindUnregisteredLayout([], test.Root)
            ?? throw new Exception("Retained directory missing from discovery");
        if (!retained.IsUnregisteredLayout || retained.IsAppx || retained.CurrentUserRegistered ||
            retained.Version != "26.1212.4238.1" ||
            PackageLocator.FindUnregisteredLayout([retained], test.Root) != null)
            throw new Exception("Unregistered layout mistaken for an AppX registration or duplicated");
        PackageLocator.Evaluate(retained, null, true);
        if (retained.SelectableForInject) throw new Exception("Invalid retained files passed verification");

        var store = new CodexInstallation {
            Source = "AppxCurrentUser", CurrentUserRegistered = true,
            InstallLocation = @"C:\Program Files\WindowsApps\OpenAI.Codex_test",
            ExePath = @"C:\Program Files\WindowsApps\OpenAI.Codex_test\app\ChatGPT.exe"
        };
        retained.State = InstallState.Injected;
        if (AppActivator.PickForRelaunch([store, retained], store.ExePath) != retained ||
            AppActivator.PickForRelaunch([store, retained], null) != retained)
            throw new Exception("Relaunch selected the unaffected Store app");
        retained.State = InstallState.Ready;
        if (AppActivator.PickForRelaunch([retained, store], retained.ExePath) != store ||
            AppActivator.PickForRelaunch([retained], retained.ExePath) != retained)
            throw new Exception("Restore must prefer the registered app when available");
        File.WriteAllText(manifest, File.ReadAllText(manifest).Replace("CN=50BDFD77", "CN=wrong"));
        try { WritablePackage.ReadLayoutVersion(test.Root); throw new Exception("Wrong publisher accepted"); }
        catch (InvalidDataException) { }
    }

    private static void TestDesktopLaunch()
    {
        using var test = new TemporaryInstall();
        string desktop = Directory.CreateDirectory(Path.Combine(test.Root, "我的桌面")).FullName;
        string programs = Directory.CreateDirectory(Path.Combine(test.Root, "Start Menu")).FullName;
        string desktopLink = Path.Combine(desktop, "Codex.lnk");
        string startLink = Path.Combine(programs, "Codex.lnk");
        string exe = Path.Combine(Directory.CreateDirectory(Path.Combine(test.Root, "测试 App")).FullName, "ChatGPT.exe");
        File.Copy(test.Record.ExePath, exe);
        const string command = @"Software\Classes\codex\shell\open\command";
        const string handlerCommand = @"Software\Classes\CodexPlugIn.CodexUrl\shell\open\command";
        const string appPath = @"Software\Microsoft\Windows\CurrentVersion\App Paths\Codex.exe";
        const string old = @"""%LOCALAPPDATA%\OldApp.exe"" ""%1""";
        string legacy = $"\"{exe}\" --single-argument \"%1\"";
        string expected = $"\"{exe}\" -- \"%1\"";
        string testKey = @"Software\CodexPlugIn-Test-" + Guid.NewGuid().ToString("N");
        using var root = Registry.CurrentUser.CreateSubKey(testKey);
        try
        {
            var shell = new DesktopLaunch(root, exe, desktop, programs);
            using (var key = root.CreateSubKey(command)) key.SetValue("", old, RegistryValueKind.ExpandString);
            File.WriteAllText(desktopLink, "original");
            var backup = shell.Capture();
            shell.Apply(backup);
            void CheckCommands()
            {
                using var open = root.OpenSubKey(command);
                using var handler = root.OpenSubKey(handlerCommand);
                if ((string?)open?.GetValue("") != expected || (string?)handler?.GetValue("") != expected)
                    throw new Exception("Codex project links must be passed as one URI after the switch terminator");
            }
            CheckCommands();
            string json = System.Text.Json.JsonSerializer.Serialize(backup);
            var saved = System.Text.Json.JsonSerializer.Deserialize<LaunchSnapshot>(json)!;
            // Both a direct scheme and a user-selected ProgID can still point at the old command.
            using (var open = root.CreateSubKey(command)) open.SetValue("", legacy);
            using (var handler = root.CreateSubKey(handlerCommand)) handler.SetValue("", legacy);
            File.Delete(startLink);
            shell.Apply(saved);
            CheckCommands();
            using (var app = root.OpenSubKey(appPath))
            {
                if ((string?)app?.GetValue("") != exe || (string?)app?.GetValue("Path") != Path.GetDirectoryName(exe))
                    throw new Exception("Shell discovery paths incorrect");
            }
            if (!File.ReadAllBytes(startLink).SequenceEqual(File.ReadAllBytes(desktopLink)) ||
                File.ReadAllBytes(startLink).AsSpan().IndexOf(Encoding.Unicode.GetBytes("CodexPlugIn.Codex")) < 0)
                throw new Exception("Start shortcut has no separate app ID");
            shell.Undo(saved, _ => { });
            shell.Undo(saved, _ => { });
            using (var open = root.OpenSubKey(command))
            using (var app = root.OpenSubKey(appPath))
            using (var handler = root.OpenSubKey(@"Software\Classes\CodexPlugIn.CodexUrl"))
            {
                if (open?.GetValueKind("") != RegistryValueKind.ExpandString ||
                    (string?)open.GetValue("", null, RegistryValueOptions.DoNotExpandEnvironmentNames) != old ||
                    app != null || handler != null || File.Exists(startLink) || File.ReadAllText(desktopLink) != "original")
                    throw new Exception("Restore did not preserve the original values and shortcuts");
            }
            shell.Apply(saved);
            using (var handler = root.CreateSubKey(handlerCommand)) handler.SetValue("", legacy);
            using (var open = root.CreateSubKey(command)) open.SetValue("", legacy + " --external");
            try
            {
                shell.Apply(saved);
                throw new Exception("Repair overwrote a custom protocol command");
            }
            catch (IOException) { }
            File.WriteAllText(startLink, "custom");
            shell.Undo(saved, _ => { });
            using var custom = root.OpenSubKey(command);
            using var restoredHandler = root.OpenSubKey(handlerCommand);
            if ((string?)custom?.GetValue("") != legacy + " --external" || restoredHandler != null ||
                File.ReadAllText(startLink) != "custom")
                throw new Exception("External changes lost on restore");
        }
        finally { Registry.CurrentUser.DeleteSubKeyTree(testKey, false); }
    }

    private static void TestConsoleLauncher()
    {
        if (ConsoleLauncher.QuoteArg("--inject") != "--inject")
            throw new Exception("simple argument should not be quoted");
        if (ConsoleLauncher.QuoteArg(@"C:\Program Files\Codex PlugIn\app.exe") != "\"C:\\Program Files\\Codex PlugIn\\app.exe\"")
            throw new Exception("path with spaces was not quoted");
        if (ConsoleLauncher.QuoteArg("a\"b") != "\"a\\\"b\"")
            throw new Exception("embedded quote escaping failed");
        if (ConsoleLauncher.QuoteArg("a&b") != "\"a&b\"")
            throw new Exception("shell metacharacter argument was not quoted");
        string argLine = ConsoleLauncher.BuildArgLine(new[] { @"C:\My App\CodexPlugIn.exe", "--inject", "--id", "OpenAI.Codex_1.0.0.0_x64__abc" });
        if (argLine != "\"C:\\My App\\CodexPlugIn.exe\" --inject --id OpenAI.Codex_1.0.0.0_x64__abc")
            throw new Exception("argument line mismatch: " + argLine);
        string batch = ConsoleLauncher.BuildBatchScript("CodexPlugIn - Inject & bad");
        if (!batch.Contains("\"%CODEXPLUGIN_EXE%\" %CODEXPLUGIN_ARGS%") ||
            batch.Contains("& bad") || !batch.Contains("pause") || !batch.Contains("exit /b %RC%") ||
            !batch.Contains("chcp 65001"))
            throw new Exception("batch script content mismatch");
        int resultWrite = batch.IndexOf("CODEXPLUGIN_RESULT_FILE", StringComparison.Ordinal);
        if (resultWrite < 0 || resultWrite > batch.IndexOf("pause", StringComparison.Ordinal))
            throw new Exception("batch script must record CLI exit code before pause");
    }

    private static void TestConfigRecovery()
    {
        using var test = new TemporaryInstall();
        var dir = test.Record.AppDir;
        string config = Path.Combine(dir, "config.toml");
        string backup = Path.Combine(dir, "original-config.toml");
        string snapshotPath = Path.Combine(dir, "overlay-state.json");
        const string block = ConfigRecovery.StartMark + "\n" +
            "[model_providers.codex_plugin]\nname = \"codex_plugin\"\n" +
            "base_url = \"http://127.0.0.1:57325/token\"\nwire_api = \"responses\"\n" +
            "supports_websockets = false\nrequires_openai_auth = false\n" +
            "experimental_bearer_token = \"local\"\n" + ConfigRecovery.EndMark;
        string original = "# user\nmodel_provider = \"demo\"\nnotify = [\"old\"]\n";
        string applied = "# user\nmodel_provider = \"codex_plugin\"\nnotify = [\"old\"]\n\n" + block + "\n";
        string emptyApplied = "\nmodel_provider = \"codex_plugin\"\n\n" + block + "\n";

        void Setup(string originalText, string appliedText, string currentText, bool existed = true)
        {
            var originalBytes = AsarUtil.Utf8(originalText);
            File.WriteAllBytes(config, AsarUtil.Utf8(currentText));
            if (existed) File.WriteAllBytes(backup, originalBytes);
            else if (File.Exists(backup)) File.Delete(backup);
            var snapshot = new JsonObject
            {
                ["existed"] = existed,
                ["originalHash"] = AsarUtil.Sha256Hex(originalBytes),
                ["appliedHash"] = AsarUtil.Sha256Hex(AsarUtil.Utf8(appliedText)),
            };
            File.WriteAllText(snapshotPath, snapshot.ToJsonString());
        }
        void ExpectRejected(string currentText, string originalText, string appliedText)
        {
            Setup(originalText, appliedText, currentText);
            try { ConfigRecovery.Recover(config, dir, _ => {}); throw new Exception("Conflicting config accepted"); }
            catch (InvalidDataException) { }
            if (File.ReadAllText(config) != currentText) throw new Exception("Config changed on error");
        }

        // Exact byte restore, including BOM and CRLF.
        var bomOriginal = AsarUtil.Utf8("\uFEFF# user\r\nmodel_provider = \"demo\"\r\n");
        var bomApplied = AsarUtil.Utf8(ConfigRecovery.StartMark + "\n" + ConfigRecovery.EndMark);
        File.WriteAllBytes(config, bomApplied);
        File.WriteAllBytes(backup, bomOriginal);
        File.WriteAllText(snapshotPath, new JsonObject
        {
            ["existed"] = true,
            ["originalHash"] = AsarUtil.Sha256Hex(bomOriginal),
            ["appliedHash"] = AsarUtil.Sha256Hex(bomApplied),
        }.ToJsonString());
        if (!ConfigRecovery.Recover(config, dir, _ => {}) || !File.ReadAllBytes(config).SequenceEqual(bomOriginal))
            throw new Exception("Original bytes did not round trip");

        Setup(original, applied, applied);
        if (!ConfigRecovery.Recover(config, dir, _ => {}) || File.ReadAllText(config) != original)
            throw new Exception("Exact managed config did not restore");

        // Codex rewrites unrelated settings while running; recovery must keep them.
        string edited = applied.Replace("\"old\"", "\"new\"");
        Setup(original, applied, edited);
        if (!ConfigRecovery.Recover(config, dir, _ => {}) || File.ReadAllText(config) != original.Replace("\"old\"", "\"new\""))
            throw new Exception("External setting edit was not preserved");
        // CC Switch can select another provider while the managed block is still present.
        string switched = applied.Replace("model_provider = \"codex_plugin\"", "model_provider = \"openai\"") +
            "[model_providers.openai]\nname = \"OpenAI\"\n";
        string switchedExpected = original.Replace("model_provider = \"demo\"", "model_provider = \"openai\"") +
            "[model_providers.openai]\nname = \"OpenAI\"\n";
        Setup(original, applied, switched);
        if (!ConfigRecovery.Recover(config, dir, _ => {}) || File.ReadAllText(config) != switchedExpected)
            throw new Exception("External provider switch was not preserved");
        string extra = "[projects.second]\ntrust_level = \"trusted\"\n";
        Setup(original, applied, applied + extra);
        if (!ConfigRecovery.Recover(config, dir, _ => {}) || File.ReadAllText(config) != original + extra)
            throw new Exception("External table edit was not preserved");

        // Missing original file with external content keeps only the external content.
        Setup("", emptyApplied, emptyApplied + extra, false);
        if (!ConfigRecovery.Recover(config, dir, _ => {}) || File.ReadAllText(config) != extra)
            throw new Exception("External content on new config was not preserved");
        Setup("", emptyApplied, emptyApplied, false);
        if (!ConfigRecovery.Recover(config, dir, _ => {}) || File.Exists(config))
            throw new Exception("Generated config was not removed");

        // Any change to the managed block or provider selection must still stop.
        foreach (var bad in new[]
        {
            applied.Replace("57325", "9999"),
            "model_provider = \"other\"\n" + applied,
            applied + "extra = true\n",
            applied + "[model_providers.codex_plugin.http_headers]\nfoo = \"bad\"\n",
            applied + "[unterminated\n",
        }) ExpectRejected(bad, original, applied);

        Setup(original, applied, applied);
        File.WriteAllText(backup, "corrupt");
        try { ConfigRecovery.Recover(config, dir, _ => {}); throw new Exception("Corrupted backup accepted"); }
        catch (InvalidDataException) { }
        if (File.ReadAllText(config) != applied) throw new Exception("Config changed on backup error");

        // Crash between writing pending overlay state and promoting the backup:
        // the pending next backup restores even though the committed backup is corrupt.
        string nextBackup = Path.Combine(dir, "original-config.next.toml");
        string nextOriginal = "# user\nmodel_provider = \"demo2\"\nnotify = [\"next\"]\n";
        string nextApplied = "# user\nmodel_provider = \"codex_plugin\"\nnotify = [\"next\"]\n\n" + block + "\n";
        var nextOriginalBytes = AsarUtil.Utf8(nextOriginal);
        var nextAppliedBytes = AsarUtil.Utf8(nextApplied);
        File.WriteAllBytes(config, nextAppliedBytes);
        File.WriteAllBytes(nextBackup, nextOriginalBytes);
        File.WriteAllText(snapshotPath, new JsonObject
        {
            ["existed"] = true,
            ["originalHash"] = AsarUtil.Sha256Hex(bomOriginal),
            ["appliedHash"] = AsarUtil.Sha256Hex(bomApplied),
            ["pending"] = new JsonObject
            {
                ["existed"] = true,
                ["originalHash"] = AsarUtil.Sha256Hex(nextOriginalBytes),
                ["appliedHash"] = AsarUtil.Sha256Hex(nextAppliedBytes),
            },
        }.ToJsonString());
        if (!ConfigRecovery.Recover(config, dir, _ => {}) || File.ReadAllText(config) != nextOriginal)
            throw new Exception("Pending overlay transaction did not restore its original config");

        // A missing pending backup falls back to the committed descriptor.
        Setup(original, applied, applied);
        File.Delete(nextBackup);
        File.WriteAllText(snapshotPath, new JsonObject
        {
            ["existed"] = true,
            ["originalHash"] = AsarUtil.Sha256Hex(AsarUtil.Utf8(original)),
            ["appliedHash"] = AsarUtil.Sha256Hex(AsarUtil.Utf8(applied)),
            ["pending"] = new JsonObject
            {
                ["existed"] = true,
                ["originalHash"] = AsarUtil.Sha256Hex(nextOriginalBytes),
                ["appliedHash"] = AsarUtil.Sha256Hex(nextAppliedBytes),
            },
        }.ToJsonString());
        if (!ConfigRecovery.Recover(config, dir, _ => {}) || File.ReadAllText(config) != original)
            throw new Exception("Committed overlay descriptor fallback failed");
    }

    private static void TestRecoveryPreflight()
    {
        using var test = new TemporaryInstall();
        var rec = test.Record;
        Injector.ValidateRestore(rec);
        File.WriteAllText(rec.BackupExe, "corrupt");
        try { Injector.ValidateRestore(rec); throw new Exception("Damaged backup accepted"); }
        catch (InvalidDataException) { }
        File.WriteAllText(rec.BackupExe, "exe");
        File.WriteAllText(rec.AsarPath, "external");
        try { Injector.ValidateRestore(rec); throw new Exception("External changes accepted"); }
        catch (IOException) { }
        if (File.ReadAllText(rec.AsarPath) != "external") throw new Exception("Preflight wrote to disk");

        string target = Path.Combine(test.Root, "in-place.bin");
        byte[] originalBytes = AsarUtil.Utf8("original-content");
        byte[] replacement = AsarUtil.Utf8(new string('x', 4096));
        File.WriteAllBytes(target, originalBytes);
        string sddl = AclHelper.CaptureSddl(target);
        var stamp = new DateTime(2025, 1, 2, 3, 4, 5, DateTimeKind.Utc);
        File.SetLastWriteTimeUtc(target, stamp);
        AclHelper.WriteInPlace(target, replacement, sddl);
        if (!File.ReadAllBytes(target).SequenceEqual(replacement) ||
            File.GetLastWriteTimeUtc(target) != stamp ||
            !AclHelper.SameSddl(AclHelper.CaptureSddl(target), sddl))
            throw new Exception("Atomic in-place write changed content, metadata or ACL");
        if (Directory.EnumerateFiles(test.Root, "*.tmp-*").Any())
            throw new Exception("Atomic in-place write left a temporary file");
        originalBytes[0] ^= 1;
        File.WriteAllBytes(target, originalBytes);
        try { AclHelper.WriteInPlace(target, replacement, sddl, new CancellationToken(true)); throw new Exception("Canceled write accepted"); }
        catch (OperationCanceledException) { }
        if (!File.ReadAllBytes(target).SequenceEqual(originalBytes) ||
            Directory.EnumerateFiles(test.Root, "*.tmp-*").Any())
            throw new Exception("Canceled in-place write changed the target or leaked a temporary file");
    }

    private static void TestReinjectPreflight()
    {
        using var test = new TemporaryInstall();
        var rec = test.Record;
        rec.Id = "fixture";
        rec.Status = "injected";
        var state = new PatchState { Installs = [rec] };
        var inst = new CodexInstallation { Id = rec.Id, InstallLocation = test.Root,
            AsarPath = rec.AsarPath, ExePath = rec.ExePath, State = InstallState.Injected };
        void Reject(params string[] ids)
        {
            try { Injector.CheckReinjectTargets(state, [inst], ids); }
            catch (InvalidOperationException) { return; }
            catch (InvalidDataException) { return; }
            throw new Exception("Invalid reinjection selection accepted");
        }
        if (!inst.SelectableForReinject || inst.SelectableForInject) throw new Exception("Wrong operation enabled");
        Reject();
        Reject("missing");
        Reject(rec.Id); // Stale file hashes.
        foreach (var status in Enum.GetValues<InstallState>().Where(s => s != InstallState.Injected))
        {
            inst.State = status;
            if (inst.SelectableForReinject) throw new Exception("Unexpected reinject target: " + status);
            Reject(rec.Id);
        }
        inst.State = InstallState.Injected;
        inst.LegacyCopy = true;
        if (inst.SelectableForReinject) throw new Exception("Legacy copy selectable");
        inst.LegacyCopy = false;
        inst.AsarSha256 = rec.PatchedAsarSha256;
        rec.Status = "pending";
        Reject(rec.Id);
        if (File.ReadAllText(rec.AsarPath) != "patched" || File.ReadAllText(rec.BackupAsar) != "asar")
            throw new Exception("Reinject preflight changed files");
    }

    private sealed class TemporaryInstall : IDisposable
    {
        readonly string root = Directory.CreateTempSubdirectory("cp-recovery-").FullName;
        public string Root => root;
        public InstalledPatchRecord Record { get; }
        public TemporaryInstall()
        {
            var app = Directory.CreateDirectory(Path.Combine(root, "app")).FullName;
            var resources = Directory.CreateDirectory(Path.Combine(app, "resources")).FullName;
            var backup = Directory.CreateDirectory(Path.Combine(root, "backup")).FullName;
            var rec = new InstalledPatchRecord {
                AppDir = app, BackupDir = backup,
                AsarPath = Path.Combine(resources, "app.asar"), ExePath = Path.Combine(app, "ChatGPT.exe"),
                BackupAsar = Path.Combine(backup, "app.asar"), BackupExe = Path.Combine(backup, "ChatGPT.exe")
            };
            File.WriteAllText(rec.BackupAsar, "asar");
            File.WriteAllText(rec.BackupExe, "exe");
            File.WriteAllText(rec.AsarPath, "patched");
            File.WriteAllText(rec.ExePath, "exe");
            rec.OriginalAsarSha256 = AsarUtil.Sha256File(rec.BackupAsar);
            rec.OriginalExeSha256 = AsarUtil.Sha256File(rec.BackupExe);
            rec.PatchedAsarSha256 = AsarUtil.Sha256File(rec.AsarPath);
            Record = rec;
        }
        public void Dispose() => LegacyCopy.DeleteTreeSafe(root);
    }

    private static bool TestSyntheticAsar(out string detail)
    {
        detail = "";
        byte[] original = BuildSyntheticAsar();
        if (!AsarValidator.ValidateStructure(original, out string e1)) { detail = "structure: " + e1; return false; }
        if (!AsarValidator.ValidateIntegrity(original, out string e2)) { detail = "integrity: " + e2; return false; }
        var layout0 = AsarLayout.Parse(original);
        if (layout0.Files.Count != 7) { detail = "unexpected synthetic file count " + layout0.Files.Count; return false; }

        // 1) Round-trip without modifications.
        byte[] roundTrip = AsarPatcher.Build(original, new Dictionary<string, byte[]>(), new Dictionary<string, byte[]>(), out string rtHeaderSha, out _);
        if (!AsarValidator.ValidateStructure(roundTrip, out string e3)) { detail = "round-trip structure: " + e3; return false; }
        if (!AsarValidator.ValidateIntegrity(roundTrip, out string e4)) { detail = "round-trip integrity: " + e4; return false; }
        var layout1 = AsarLayout.Parse(roundTrip);
        foreach (var f in layout0.Files)
        {
            var g = layout1.Find(f.Path);
            if (g == null) { detail = "round-trip lost file " + f.Path; return false; }
            if (f.Unpacked) { if (!g.Unpacked) { detail = "unpacked flag lost"; return false; } continue; }
            if (!AsarUtil.ReadFileBytes(layout0, f).AsSpan().SequenceEqual(AsarUtil.ReadFileBytes(layout1, g)))
            { detail = "round-trip changed content of " + f.Path; return false; }
        }
        if (rtHeaderSha != AsarUtil.Sha256Hex(layout0.HeaderJson))
        {
            detail = "round-trip header JSON is not byte-identical";
            return false;
        }
        if (layout1.BaseOffset != layout0.BaseOffset || layout1.DataLength != layout0.DataLength)
        {
            detail = "round-trip data region geometry changed";
            return false;
        }

        // 2) Patch: replace shared dedupe member, main entry, add new files.
        byte[] newDup = Encoding.UTF8.GetBytes("new dup2 content that is different\n");
        byte[] hookedMain = Encoding.UTF8.GetBytes("HOOK\n" + Encoding.UTF8.GetString(AsarUtil.ReadFileBytes(layout0, layout0.Find("main.js")!)));
        var replacements = new Dictionary<string, byte[]>
        {
            ["dir/dup2.txt"] = newDup,
            ["main.js"] = hookedMain,
        };
        var additions = new Dictionary<string, byte[]>
        {
            [".codex-plugin/x.js"] = Encoding.UTF8.GetBytes("module.exports = 1;\n"),
            [".codex-plugin/nested/y.txt"] = Encoding.UTF8.GetBytes("y\n"),
        };
        byte[] patched = AsarPatcher.Build(original, replacements, additions, out string newHeaderSha, out _);
        if (!AsarValidator.ValidateStructure(patched, out string e5)) { detail = "patched structure: " + e5; return false; }
        if (!AsarValidator.ValidateIntegrity(patched, out string e6)) { detail = "patched integrity: " + e6; return false; }
        var layout2 = AsarLayout.Parse(patched);
        if (AsarUtil.Sha256Hex(layout2.HeaderJson) != newHeaderSha) { detail = "patched header sha mismatch"; return false; }
        var dup1 = AsarUtil.ReadFileBytes(layout2, layout2.Find("dir/dup1.txt")!);
        if (!dup1.AsSpan().SequenceEqual(Encoding.UTF8.GetBytes("shared-content\n"))) { detail = "dedupe sibling changed unexpectedly"; return false; }
        if (!AsarUtil.ReadFileBytes(layout2, layout2.Find("dir/dup2.txt")!).AsSpan().SequenceEqual(newDup)) { detail = "dup2 not replaced"; return false; }
        if (!AsarUtil.ReadFileBytes(layout2, layout2.Find("main.js")!).AsSpan().SequenceEqual(hookedMain)) { detail = "main.js not replaced"; return false; }
        if (!AsarUtil.ReadFileBytes(layout2, layout2.Find(".codex-plugin/x.js")!).AsSpan().SequenceEqual(additions[".codex-plugin/x.js"])) { detail = "added x.js mismatch"; return false; }
        if (!AsarUtil.ReadFileBytes(layout2, layout2.Find(".codex-plugin/nested/y.txt")!).AsSpan().SequenceEqual(additions[".codex-plugin/nested/y.txt"])) { detail = "added nested y.txt mismatch"; return false; }
        if (!layout2.Find("native.node")!.Unpacked) { detail = "unpacked entry lost after patch"; return false; }

        detail = "round-trip byte-identical; patch/dedupe/empty/unpacked/nested-add OK";
        return true;
    }

    private static string TestRealInstallation(Action<string> output, IReadOnlyList<string>? overrideDirectories)
    {
        var state = PatchStateStore.Load();
        var installs = PackageLocator.Locate(state, overrideDirectories);
        foreach (var inst in installs)
        {
            if (inst.State == InstallState.Ready && (!inst.SelectableForInject ||
                inst.Manifest?.OriginalExeSha256 != inst.ExeSha256 || inst.Manifest.OriginalAsarSha256 != inst.AsarSha256))
                throw new InvalidOperationException("Unverified installation selectable");
            if (inst.SelectableForReinject)
            {
                var targets = Injector.CheckReinjectTargets(state, installs, [inst.Id]);
                if (targets.Count != 1 || targets[0].Install != inst)
                    throw new InvalidOperationException("Reinject preflight selected the wrong installation");
                output("重新注入预检通过（只读） " + inst.DisplayName);
            }
            output($"{inst.DisplayName} {inst.Compatibility} {inst.Reason}");
        }
        return $"checked {installs.Count} installation(s), {installs.Count(i => i.IsKnownBuild)} known, {installs.Count(i => i.IsCompatibleBuild)} compatible";
    }
}
