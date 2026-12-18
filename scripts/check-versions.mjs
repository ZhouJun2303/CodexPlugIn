// One version, taken from CodexPlugIn.App.csproj, must match CodexMonitor, the docs, manifest and tag.
// Usage: node scripts/check-versions.mjs [--tag v1.0.0] [--release]
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function read(path) {
  return readFileSync(join(root, path), "utf8");
}

const args = process.argv.slice(2);
const tagIndex = args.indexOf("--tag");
const tag = tagIndex >= 0 ? args[tagIndex + 1] : null;
const release = args.includes("--release");

const csproj = read("src/CodexPlugIn.App/CodexPlugIn.App.csproj");
const csprojVersion = csproj.match(/<Version>(\d+\.\d+\.\d+)<\/Version>/)?.[1];
if (!csprojVersion) {
  console.error("CodexPlugIn.App.csproj has no valid <Version>x.y.z</Version>");
  process.exit(1);
}

const problems = [];

const readmeVersion = read("README.md").match(/当前版本：(\d+\.\d+\.\d+)/)?.[1];
if (readmeVersion !== csprojVersion) problems.push(`README.md 当前版本 is ${readmeVersion ?? "missing"}, expected ${csprojVersion}`);

const monitorProject = "src/CodexMonitor/CodexMonitor.csproj";
if (!existsSync(join(root, monitorProject))) {
  problems.push("src/CodexMonitor/CodexMonitor.csproj is missing");
} else {
  const monitorVersion = read(monitorProject).match(/<Version>(\d+\.\d+\.\d+)<\/Version>/)?.[1];
  if (monitorVersion !== csprojVersion) {
    problems.push(`CodexMonitor.csproj <Version> is ${monitorVersion ?? "missing"}, expected ${csprojVersion}`);
  }
}

try {
  const latest = JSON.parse(read("latest.json"));
  if (latest.appVersion !== csprojVersion) {
    problems.push(`latest.json appVersion is ${latest.appVersion ?? "missing"}, expected ${csprojVersion}`);
  }
  if (!latest.downloads || typeof latest.downloads.windows !== "object") problems.push("latest.json missing downloads.windows");
  if (!Number.isInteger(latest.appCode) || latest.appCode < 1) problems.push("latest.json appCode must be a positive integer");
  if (release) {
    const windows = latest.downloads?.windows || {};
    const expectedUrl = `https://github.com/ZhouJun2303/CodexPlugIn/releases/download/v${csprojVersion}/CodexPlugIn.exe`;
    if (windows.url !== expectedUrl) problems.push(`latest.json windows.url is ${windows.url || "missing"}, expected ${expectedUrl}`);
    if (!/^[a-f0-9]{64}$/i.test(String(windows.sha256 ?? ""))) problems.push("latest.json windows.sha256 must be 64 hex characters");
    if (!Number.isInteger(windows.size) || windows.size <= 0) problems.push("latest.json windows.size must be a positive integer");
  } else if (latest.downloads?.windows) {
    const windows = latest.downloads.windows;
    if (windows.url && !/^https:\/\/github\.com\/ZhouJun2303\/CodexPlugIn\/releases\//.test(String(windows.url))) {
      problems.push("latest.json windows.url must point at the CodexPlugIn GitHub releases");
    }
    if (windows.sha256 && !/^[a-f0-9]{64}$/i.test(String(windows.sha256))) {
      problems.push("latest.json windows.sha256 must be 64 hex characters when present");
    }
  }
} catch (error) {
  problems.push("latest.json is not valid JSON: " + error.message);
}

if (tag !== null) {
  const trimmed = tag.startsWith("v") ? tag.slice(1) : tag;
  if (trimmed !== csprojVersion) problems.push(`tag ${tag} does not match csproj version ${csprojVersion}`);
}

if (problems.length) {
  for (const problem of problems) console.error("version check: " + problem);
  process.exit(1);
}
console.log(`version ${csprojVersion} checks passed${tag ? ` (tag ${tag})` : ""}${release ? " [release]" : ""}`);
