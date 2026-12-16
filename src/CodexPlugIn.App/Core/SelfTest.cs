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
            if (TestCopyMirror(out string copyDetail)) Ok("copy-mode mirror & safe cleanup", copyDetail);
            else Fail("copy-mode mirror & safe cleanup", copyDetail);
        }
        catch (Exception ex) { Fail("copy-mode mirror & safe cleanup", ex.ToString()); }

        try
        {
            if (TestSyntheticAsar(out string synDetail)) Ok("synthetic asar round-trip & patch", synDetail);
            else Fail("synthetic asar round-trip & patch", synDetail);
        }
        catch (Exception ex) { Fail("synthetic asar round-trip & patch", ex.ToString()); }

        try
        {
            string detail = TestRealInstallation(output, overrideDirectories);
            if (detail.StartsWith("FAIL", StringComparison.Ordinal)) Fail("real installation patch (in-memory)", detail[5..].TrimStart(' ', ':'));
            else Ok("real installation patch (in-memory)", detail);
        }
        catch (Exception ex) { Fail("real installation patch (in-memory)", ex.ToString()); }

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

    private static bool TestCopyMirror(out string detail)
    {
        detail = "";
        string root = Path.Combine(Path.GetTempPath(), "codexplugin-selftest-" + Guid.NewGuid().ToString("N"));
        try
        {
            string srcApp = Path.Combine(root, "src", "app");
            string dstApp = Path.Combine(root, "dst", "app");
            void WriteRel(string baseDir, string rel, string text)
            {
                string p = Path.Combine(baseDir, rel.Replace('/', Path.DirectorySeparatorChar));
                Directory.CreateDirectory(Path.GetDirectoryName(p)!);
                File.WriteAllText(p, text, Encoding.UTF8);
            }
            WriteRel(srcApp, "ChatGPT.exe", "orig-exe");
            WriteRel(srcApp, "chrome.dll", "orig-dll");
            WriteRel(srcApp, "resources/app.asar", "orig-asar");
            WriteRel(srcApp, "resources/webview.asar", "orig-webview");
            WriteRel(srcApp, "resources/locales.json", "locales-json");
            WriteRel(srcApp, "resources/native/windows-updater.node", "node-binary");
            WriteRel(srcApp, "resources/app.asar.unpacked/node_modules/x/index.js", "unpacked-x");
            WriteRel(srcApp, "locales/zh-CN.pak", "pak-data");

            byte[] patchedAsar = Encoding.UTF8.GetBytes("patched-asar-123");
            byte[] patchedExe = Encoding.UTF8.GetBytes("patched-exe-456");
            int logLines = 0;
            CopyInjector.CreateMirror(srcApp, dstApp, patchedAsar, patchedExe, _ => logLines++);

            if (logLines == 0) { detail = "mirror log was empty"; return false; }
            string Read(string rel) => File.ReadAllText(Path.Combine(dstApp, rel.Replace('/', Path.DirectorySeparatorChar)), Encoding.UTF8);
            if (Read("ChatGPT.exe") != "patched-exe-456") { detail = "patched exe not written"; return false; }
            if (Read("resources/app.asar") != "patched-asar-123") { detail = "patched asar not written"; return false; }
            foreach (var (rel, expected) in new[]
            {
                ("chrome.dll", "orig-dll"),
                ("resources/webview.asar", "orig-webview"),
                ("resources/locales.json", "locales-json"),
                ("resources/native/windows-updater.node", "node-binary"),
                ("resources/app.asar.unpacked/node_modules/x/index.js", "unpacked-x"),
                ("locales/zh-CN.pak", "pak-data"),
            })
            {
                if (Read(rel) != expected) { detail = "mirrored file mismatch: " + rel; return false; }
            }
            if (Read("locales/zh-CN.pak") != "pak-data") { detail = "second read mismatch"; return false; }
            if (File.ReadAllText(Path.Combine(srcApp, "ChatGPT.exe")) != "orig-exe" ||
                File.ReadAllText(Path.Combine(srcApp, "resources", "app.asar")) != "orig-asar")
            {
                detail = "source installation was modified";
                return false;
            }
            foreach (var entry in Directory.EnumerateFileSystemEntries(dstApp, "*", SearchOption.AllDirectories))
            {
                if ((File.GetAttributes(entry) & FileAttributes.ReparsePoint) != 0)
                {
                    detail = "mirror contains a link/reparse point (must be fully self-contained): " + entry;
                    return false;
                }
            }
            // Remove the source tree to prove the mirror no longer depends on the original package.
            CopyInjector.DeleteTreeSafe(Path.Combine(root, "src"));
            if (Read("resources/native/windows-updater.node") != "node-binary" ||
                Read("resources/app.asar.unpacked/node_modules/x/index.js") != "unpacked-x" ||
                Read("locales/zh-CN.pak") != "pak-data")
            {
                detail = "mirror files vanished after source removal";
                return false;
            }

            CopyInjector.DeleteTreeSafe(dstApp);
            if (Directory.Exists(dstApp)) { detail = "copy destination still exists after cleanup"; return false; }
            detail = "patched exe/asar applied, mirror fully copied & independent, cleanup OK";
            return true;
        }
        finally
        {
            try { CopyInjector.DeleteTreeSafe(root); } catch { }
        }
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
        var ready = installs.Where(i => i.State == InstallState.Ready).ToList();
        if (ready.Count == 0)
        {
            output("SKIP  real installation: no Ready (original, supported) installation found");
            return "skipped (no supported original installation available)";
        }
        var runtimeFiles = RuntimeResources.LoadAll();
        var parts = new List<string>();
        foreach (var install in ready)
        {
            var manifest = install.Manifest!;
            var sw = Stopwatch.StartNew();
            byte[] asar = File.ReadAllBytes(install.AsarPath);
            byte[] exe = File.ReadAllBytes(install.ExePath);
            if (!AsarValidator.ValidateStructure(asar, out string se)) return "FAIL: original structure: " + se;
            if (!AsarValidator.ValidateIntegrity(asar, out string ie)) return "FAIL: original integrity: " + ie;

            var built = PatchBuilder.Build(asar, exe, manifest, runtimeFiles, "2000-01-01T00:00:00.0000000Z");
            if (built.PatchedExeSize != exe.LongLength) return "FAIL: patched exe size changed";
            if (!PatchBuilder.ContainsBytes(built.PatchedExe, Encoding.ASCII.GetBytes(built.NewHeaderSha256))) return "FAIL: new header hash missing in patched exe";
            if (PatchBuilder.ContainsBytes(built.PatchedExe, Encoding.ASCII.GetBytes(manifest.OriginalHeaderSha256))) return "FAIL: old header hash still present in patched exe";
            var layout = AsarLayout.Parse(built.PatchedAsar);
            if (layout.Find(".codex-plugin/bootstrap.js") == null) return "FAIL: bootstrap.js missing from patched asar";
            string mainText = Encoding.UTF8.GetString(AsarUtil.ReadFileBytes(layout, layout.Find(manifest.MainEntryPath)!));
            if (!mainText.StartsWith(manifest.HookLine, StringComparison.Ordinal)) return "FAIL: hook not at start of main entry";

            sw.Stop();
            parts.Add($"{manifest.Version}: OK in {sw.ElapsedMilliseconds} ms — asar {asar.LongLength} → {built.PatchedAsarSize} bytes (+{built.PatchedAsarSize - asar.LongLength}), added {built.AddedFileCount} files, header {built.NewHeaderSha256[..12]}…");
        }
        output("INFO  " + string.Join(Environment.NewLine + "      ", parts));
        return string.Join("; ", parts);
    }
}
