// One version, taken from CodexPlugIn.App.csproj, must match the docs and be tag-consistent.
// Usage: node scripts/check-versions.mjs [--tag v1.0.0]
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function read(path) {
  return readFileSync(join(root, path), "utf8");
}

const args = process.argv.slice(2);
const tagIndex = args.indexOf("--tag");
const tag = tagIndex >= 0 ? args[tagIndex + 1] : null;

const csproj = read("src/CodexPlugIn.App/CodexPlugIn.App.csproj");
const csprojVersion = csproj.match(/<Version>(\d+\.\d+\.\d+)<\/Version>/)?.[1];
if (!csprojVersion) {
  console.error("CodexPlugIn.App.csproj has no valid <Version>x.y.z</Version>");
  process.exit(1);
}

const problems = [];

const readmeVersion = read("README.md").match(/当前版本：(\d+\.\d+\.\d+)/)?.[1];
if (readmeVersion !== csprojVersion) problems.push(`README.md 当前版本 is ${readmeVersion ?? "missing"}, expected ${csprojVersion}`);

try {
  const latest = JSON.parse(read("latest.json"));
  if (!/^\d+\.\d+\.\d+$/.test(String(latest.appVersion ?? ""))) problems.push("latest.json appVersion is not x.y.z");
  if (!latest.downloads || typeof latest.downloads.windows !== "object") problems.push("latest.json missing downloads.windows");
  if (typeof latest.appCode !== "number") problems.push("latest.json appCode must be a number");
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
console.log(`version ${csprojVersion} checks passed${tag ? ` (tag ${tag})` : ""}`);
