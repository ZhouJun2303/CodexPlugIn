using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json.Nodes;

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
            Ok("unlisted versions, protected packages, pending recovery and known hash mismatch");
        }
        catch (Exception ex) { Fail("compatibility", ex.ToString()); }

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
            if (TestSyntheticAsar(out string synDetail)) Ok("synthetic asar round-trip & patch", synDetail);
            else Fail("synthetic asar round-trip & patch", synDetail);
        }
        catch (Exception ex) { Fail("synthetic asar round-trip & patch", ex.ToString()); }

        try
        {
            string detail = TestRealInstallation(output, overrideDirectories);
            if (detail.StartsWith("FAIL", StringComparison.Ordinal)) Fail("read-only compatibility", detail[5..].TrimStart(' ', ':'));
            else Ok("read-only compatibility", detail);
        }
        catch (Exception ex) { Fail("read-only compatibility", ex.ToString()); }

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
        if (!bootstrap.Contains("plugin.js") || !ui.Contains("__codexPluginApply"))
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
        if (packaged.State != InstallState.Protected || packaged.SelectableForInject) throw new Exception(packaged.Reason);
        packaged.Version = PatchManifest.All[0].Version;
        PackageLocator.Evaluate(packaged, null, true);
        if (packaged.State != InstallState.UnsupportedBuild) throw new Exception("Known mismatch accepted");
        bytes[^1] ^= 1;
        File.WriteAllBytes(rec.AsarPath, bytes);
        var damaged = Probe(true);
        if (damaged.State != InstallState.Invalid || AsarUtil.Sha256File(rec.AsarPath) != AsarUtil.Sha256Hex(bytes))
            throw new Exception("Damaged archive was accepted or changed");
    }

    private static void TestConfigRecovery()
    {
        using var test = new TemporaryInstall();
        var dir = test.Record.AppDir;
        string config = Path.Combine(dir, "config.toml");
        string backup = Path.Combine(dir, "original-config.toml");
        var original = AsarUtil.Utf8("\uFEFF# user\r\nmodel_provider = \"demo\"\r\n");
        var applied = AsarUtil.Utf8(ConfigRecovery.StartMark + "\n" + ConfigRecovery.EndMark);
        File.WriteAllBytes(config, applied);
        File.WriteAllBytes(backup, original);
        var snapshot = new JsonObject
        {
            ["existed"] = true,
            ["originalHash"] = AsarUtil.Sha256Hex(original),
            ["appliedHash"] = AsarUtil.Sha256Hex(applied),
        };
        File.WriteAllText(Path.Combine(dir, "overlay-state.json"), snapshot.ToJsonString());
        if (!ConfigRecovery.Recover(config, dir, _ => {}) || !File.ReadAllBytes(config).SequenceEqual(original))
            throw new Exception("Original bytes did not round trip");
        File.WriteAllBytes(config, applied);
        File.AppendAllText(config, "\n# edited");
        try { ConfigRecovery.Recover(config, dir, _ => {}); throw new Exception("External config edit overwritten"); }
        catch (InvalidDataException) { }
        File.WriteAllBytes(config, applied);
        File.WriteAllText(backup, "corrupt");
        try { ConfigRecovery.Recover(config, dir, _ => {}); throw new Exception("Corrupted config accepted"); }
        catch (InvalidDataException) { }
        if (!File.ReadAllBytes(config).SequenceEqual(applied)) throw new Exception("Config changed on error");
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
    }

    private sealed class TemporaryInstall : IDisposable
    {
        readonly string root = Directory.CreateTempSubdirectory("cp-recovery-").FullName;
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
            if (inst.Protected && inst.SelectableForInject) throw new InvalidOperationException("Protected installation selectable");
            output($"{inst.DisplayName} {inst.Compatibility} {inst.Reason}");
        }
        return $"checked {installs.Count} installation(s), {installs.Count(i => i.IsKnownBuild)} verified builds";
    }
}
