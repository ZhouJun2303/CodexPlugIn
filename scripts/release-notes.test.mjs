import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildPrompt, sanitizeMarkdown, toPlainText } from "./release-notes.mjs";

const scriptPath = resolve(fileURLToPath(new URL("./release-notes.mjs", import.meta.url)));

test("strips fences and preamble, maps headings to the three sections", () => {
  const raw = [
    "好的，以下是更新说明：",
    "```markdown",
    "## 新功能",
    "* 悬浮卡片支持调整进度条",
    "- 更新面板显示下载速度",
    "",
    "## 改进",
    "* 打开设置更快",
    "",
    "## 修复",
    "- 修复发布时相对路径失效",
    "- **修复** 桌面卡片浅色背景看不清",
    "```",
    "希望有帮助。",
  ].join("\n");
  assert.equal(
    sanitizeMarkdown(raw),
    [
      "### ✨ 新功能",
      "",
      "- 悬浮卡片支持调整进度条",
      "- 更新面板显示下载速度",
      "",
      "### ⚡ 体验优化",
      "",
      "- 打开设置更快",
      "",
      "### 🐛 问题修复",
      "",
      "- 修复发布时相对路径失效",
      "- 修复 桌面卡片浅色背景看不清",
    ].join("\n"),
  );
});

test("sections keep a fixed order even when the model writes fixes first", () => {
  const raw = ["### 修复", "- 修好一个问题", "", "### 新功能", "- 增加一个功能"].join("\n");
  assert.equal(
    sanitizeMarkdown(raw),
    ["### ✨ 新功能", "", "- 增加一个功能", "", "### 🐛 问题修复", "", "- 修好一个问题"].join("\n"),
  );
});

test("drops duplicate bullets and prose between them", () => {
  const raw = ["### 新功能", "- 同一个改动", "这句是废话。", "- 同一个改动", "- 另一个改动"].join("\n");
  assert.equal(sanitizeMarkdown(raw), ["### ✨ 新功能", "", "- 同一个改动", "- 另一个改动"].join("\n"));
});

test("rejects an answer without bullets", () => {
  assert.throws(() => sanitizeMarkdown("抱歉，我无法整理这些提交。"), /没有返回可用的更新说明/);
});

test("plain text keeps one line per change and removes Markdown markers", () => {
  const markdown = ["### ✨ 新功能", "", "- **悬浮卡片** 使用深色背景", "- 打开 `设置` 更快[详情](https://example.com)"].join("\n");
  assert.equal(toPlainText(markdown), ["✨ 新功能", "", "· 悬浮卡片 使用深色背景", "· 打开 设置 更快详情"].join("\n"));
});

test("prompt asks for one line per small change and carries the commits", () => {
  const prompt = buildPrompt("@@ abc123 feat: 支持过滤\n src/a.ts | 2 +-", "2.0.1");
  assert.match(prompt, /2\.0\.1/);
  assert.match(prompt, /@@ abc123 feat: 支持过滤/);
  assert.match(prompt, /每个用户能感知的小改动单独写一条/);
  assert.match(prompt, /### 🐛 问题修复/);
});


test("generates Markdown and plain text through a detected Windows command shim", { skip: process.platform !== "win32" }, () => {
  const root = mkdtempSync(join(dirname(scriptPath), "..", ".codexplugin-release-notes-test-"));
  const bin = join(root, "bin");
  const repo = join(root, "repo");
  mkdirSync(bin);
  mkdirSync(repo);
  try {
    const git = (args) => {
      const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git(["init", "--quiet", "--initial-branch=main"]);
    git(["config", "user.name", "release notes test"]);
    git(["config", "user.email", "release-notes@example.invalid"]);
    writeFileSync(join(repo, "base.txt"), "base\n");
    git(["add", "base.txt"]);
    git(["commit", "-m", "chore: initial"]);
    const base = git(["rev-parse", "HEAD"]);
    writeFileSync(join(repo, "feature.txt"), "feature\n");
    git(["add", "feature.txt"]);
    git(["commit", "-m", "feat: 支持自动总结"]);

    writeFileSync(
      join(bin, "fake-agent.js"),
      [
        'import { writeFileSync } from "node:fs";',
        'const args = process.argv.slice(2);',
        'const index = args.indexOf("-o");',
        'if (index < 0 || !args[index + 1]) process.exit(2);',
        'writeFileSync(args[index + 1], "### 新功能\\n\\n- 支持自动总结\\n\\n### 问题修复\\n\\n- 修复显示问题\\n", "utf8");',
        '',
      ].join("\n"),
      "utf8",
    );
    writeFileSync(join(bin, "codex.cmd"), '@echo off\r\nnode "%~dp0fake-agent.js" %*\r\n', "ascii");

    const whereGit = spawnSync("where.exe", ["git"], { encoding: "utf8", windowsHide: true });
    assert.equal(whereGit.status, 0, whereGit.stderr);
    const gitDir = dirname(whereGit.stdout.split(/\r?\n/).find(Boolean).trim());
    const systemRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path") delete env[key];
    }
    env.PATH = [bin, dirname(process.execPath), gitDir, join(systemRoot, "System32")].join(";");
    const markdownPath = join(root, "notes.md");
    const textPath = join(root, "notes.txt");
    const result = spawnSync(
      process.execPath,
      [scriptPath, "generate", "--tool", "codex", "--root", repo, "--version", "1.1.0", "--base", base, "--md", markdownPath, "--text", textPath],
      { encoding: "utf8", cwd: root, env, windowsHide: true },
    );
    assert.equal(result.status, 0, result.stderr);
    const markdown = readFileSync(markdownPath, "utf8");
    const text = readFileSync(textPath, "utf8");
    assert.match(markdown, /### ✨ 新功能/);
    assert.match(markdown, /- 支持自动总结/);
    assert.match(markdown, /### 🐛 问题修复/);
    assert.match(text, /✨ 新功能/);
    assert.match(text, /· 支持自动总结/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
