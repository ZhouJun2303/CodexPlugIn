// Builds the updater manifest (latest.json), SHA256SUMS.txt and release notes for a GitHub release.
// Usage:
//   node scripts/write-latest.mjs --version 1.0.1 --tag v1.0.1 --exe publish/CodexPlugIn.exe \
//     --out publish/latest.json --sums publish/SHA256SUMS.txt --notes-out publish/release-notes.md \
//     [--repo owner/name] [--notes "text"] [--app-code 3] [--root .]
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function fail(message) {
  console.error("write-latest: " + message);
  process.exit(1);
}

const args = process.argv.slice(2);
const defaultRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
function option(name, fallback = "") {
  const index = args.indexOf("--" + name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
}

const version = option("version");
const tag = option("tag", "v" + version);
const root = resolve(option("root", defaultRoot));
const exeArg = option("exe");
const exePath = exeArg ? resolve(root, exeArg) : "";
const outArg = option("out");
const outPath = outArg ? resolve(root, outArg) : "";
const sumsArg = option("sums");
const sumsPath = sumsArg ? resolve(root, sumsArg) : "";
const notesOutArg = option("notes-out");
const notesOutPath = notesOutArg ? resolve(root, notesOutArg) : "";
const repo = option("repo", process.env.GITHUB_REPOSITORY || "ZhouJun2303/CodexPlugIn");
const notesArg = option("notes");
const appCodeArg = option("app-code");

if (!/^\d+\.\d+\.\d+$/.test(version)) fail("--version must be x.y.z");
if (tag !== "v" + version) fail(`--tag ${tag} must equal v${version}`);
if (!exeArg || !existsSync(exePath)) fail("--exe file not found: " + exeArg);
if (!outPath) fail("--out is required");
if (!repo.includes("/")) fail("--repo must be owner/name");

const exeBytes = readFileSync(exePath);
const exeName = basename(exePath);
if (!/^[A-Za-z0-9._-]+\.exe$/i.test(exeName)) fail("exe file name contains unsupported characters: " + exeName);
const sha256 = createHash("sha256").update(exeBytes).digest("hex");

let previous = { appVersion: "", appCode: 0 };
const rootLatest = join(root, "latest.json");
if (existsSync(rootLatest)) {
  try { previous = JSON.parse(readFileSync(rootLatest, "utf8")); } catch { /* ignore broken template */ }
}
const prevCode = Number.isInteger(previous.appCode) ? previous.appCode : 0;
let appCode;
if (appCodeArg) {
  if (!/^\d+$/.test(appCodeArg) || Number(appCodeArg) < 1) fail("--app-code must be a positive integer");
  appCode = Number(appCodeArg);
} else {
  appCode = prevCode + 1;
}

function gitLogNotes() {
  let prevTag = "";
  for (const revision of [`${tag}^`, "HEAD"]) {
    try {
      const found = execFileSync("git", ["describe", "--tags", "--abbrev=0", "--match", "v*", revision], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (found && found !== tag) {
        prevTag = found;
        break;
      }
    } catch { /* first release or shallow history */ }
  }
  const ranges = prevTag ? [`${prevTag}..HEAD`] : [];
  let lines = [];
  try {
    const out = execFileSync("git", ["log", "--no-merges", "--pretty=format:%s", "-n", "30", ...ranges, "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    lines = out ? out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
  } catch { /* git unavailable */ }
  lines = lines.filter((line) => !/^chore:\s*(版本|发布|合并|恢复.*发布清单)(\s|$)/.test(line));
  if (lines.length === 0) return `· 版本 ${version}`;
  return ["✨ 更新内容", ...lines.map((line) => (line.startsWith("· ") || line.startsWith("- ") ? line : "· " + line))].join("\n");
}

const previousNotes = previous.appVersion === version && typeof previous.notes === "string" ? previous.notes.trim() : "";
const notes = notesArg && notesArg.trim() ? notesArg.trim() : (previousNotes || gitLogNotes());
const releasesPage = `https://github.com/${repo}/releases/latest`;
const downloadUrl = `https://github.com/${repo}/releases/download/${tag}/${exeName}`;

const latest = {
  appVersion: version,
  appCode,
  notes,
  downloadUrl: releasesPage,
  releaseUrl: releasesPage,
  downloads: {
    windows: {
      url: downloadUrl,
      sha256,
      size: exeBytes.length,
    },
  },
};

function ensureParent(file) {
  mkdirSync(dirname(resolve(file)), { recursive: true });
}

ensureParent(outPath);
writeFileSync(outPath, JSON.stringify(latest, null, 2) + "\n", "utf8");
console.log(`latest.json written: ${outPath} (version ${version}, appCode ${appCode}, ${exeBytes.length} bytes, sha256 ${sha256})`);

if (sumsPath) {
  ensureParent(sumsPath);
  writeFileSync(sumsPath, `${sha256}  ${exeName}\n`, "utf8");
  console.log(`SHA256SUMS written: ${sumsPath}`);
}

if (notesOutPath) {
  ensureParent(notesOutPath);
  writeFileSync(notesOutPath, `# CodexPlugIn ${version}\n\n${notes}\n\n**SHA-256** \`${sha256}\`\n`, "utf8");
  console.log(`release notes written: ${notesOutPath}`);
}
