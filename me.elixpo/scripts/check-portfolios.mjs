// Validate portfolio folders under content/ and their referenced assets under public/.
//
// Usage:
//   node scripts/check-portfolios.mjs
//   node scripts/check-portfolios.mjs --all
//   node scripts/check-portfolios.mjs --base <git-ref> [--no-working-tree]
//   node scripts/check-portfolios.mjs <slug...>

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SLUG_PATTERN = /^[a-z]+$/;
const REQUIRED_PROFILE_FIELDS = ["name", "siteName", "siteDescription"];
const IMAGE_EXTENSIONS_RE = /\.(?:webp|png|jpe?g|gif|svg|avif|bmp|ico)$/i;
const LOCAL_PATH_PREFIX_RE = /^(?:\/assets\/|assets\/|public\/|\/images\/|\.\/|\.\.\/)/i;

// Fields that always store local portfolio images under public/ (never external URLs).
const LOCAL_IMAGE_KEY_RE = /(?:image|portrait|photo|avatar|thumbnail|cover)$/i;
const LOCAL_IMAGE_ARRAY_KEYS = new Set(["images", "gallery"]);

// Non-image navigation/link fields (only checked if they look like /assets/ paths or image files).
const LINK_KEYS = new Set(["href", "url", "link", "home", "allprojectsurl"]);

// Fields that intentionally permit external http(s):// image URLs on existing portfolios.
const EXTERNAL_IMAGE_URL_FIELDS = new Set(["ownerlogo", "src"]);

function toPosix(value) {
  return value.replace(/\\/g, "/");
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isHttpUrl(value) {
  return /^https?:\/\//i.test(value);
}

function unquoteGitPath(value) {
  return value.trim().replace(/^"(.*)"$/, "$1");
}

function formatKeyPath(parts) {
  let out = "";
  for (const part of parts) {
    if (typeof part === "number") {
      out += `[${part}]`;
    } else {
      out += out ? `.${part}` : part;
    }
  }
  return out || "(root)";
}

function collectJsonFiles(dir, prefix = "") {
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsonFiles(fullPath, relPath));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
      results.push({ relPath, fullPath });
    }
  }
  return results;
}

/**
 * Resolve path segments under baseDir with case-sensitive matching so local checks
 * on case-insensitive filesystems (Windows/macOS) catch casing mismatches before Linux CI.
 */
function findCaseSensitiveEntry(baseDir, segments) {
  if (segments.length === 0 || segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return { status: "invalid" };
  }

  let current = baseDir;
  const actualSegments = [];
  let hadCaseMismatch = false;

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!fs.existsSync(current)) {
      return { status: "missing" };
    }

    const entries = fs.readdirSync(current, { withFileTypes: true });
    let match = entries.find((entry) => entry.name === segment);
    if (!match) {
      match = entries.find((entry) => entry.name.toLowerCase() === segment.toLowerCase());
      if (!match) {
        return { status: "missing" };
      }
      hadCaseMismatch = true;
    }

    actualSegments.push(match.name);
    current = path.join(current, match.name);
    if (i < segments.length - 1 && !match.isDirectory()) {
      return { status: "missing" };
    }
  }

  const stat = fs.statSync(current);
  if (hadCaseMismatch) {
    return {
      status: "case-mismatch",
      actualPath: actualSegments.join("/"),
      isFile: stat.isFile(),
      isDirectory: stat.isDirectory(),
    };
  }

  return {
    status: "exact",
    actualPath: actualSegments.join("/"),
    isFile: stat.isFile(),
    isDirectory: stat.isDirectory(),
  };
}

function classifyStringValue(value, pathParts) {
  const lastProp = [...pathParts].reverse().find((part) => typeof part === "string") || "";
  const lastPropLower = lastProp.toLowerCase();
  const inArray = typeof pathParts[pathParts.length - 1] === "number";

  if (EXTERNAL_IMAGE_URL_FIELDS.has(lastPropLower) && isHttpUrl(value)) {
    return null;
  }

  const isLocalOnlyField =
    (!inArray && LOCAL_IMAGE_KEY_RE.test(lastProp) && lastPropLower !== "banner") ||
    (inArray && LOCAL_IMAGE_ARRAY_KEYS.has(lastPropLower));

  if (isLocalOnlyField) {
    return { kind: "required-local-image" };
  }

  if (LINK_KEYS.has(lastPropLower)) {
    const clean = value.split(/[?#]/, 1)[0];
    if (LOCAL_PATH_PREFIX_RE.test(clean) || (!isHttpUrl(value) && IMAGE_EXTENSIONS_RE.test(clean))) {
      return { kind: "local-image-candidate" };
    }
    return null;
  }

  if (isHttpUrl(value) || /^mailto:/i.test(value) || value.startsWith("#") || value.startsWith("//")) {
    return null;
  }

  const clean = value.split(/[?#]/, 1)[0];
  if (LOCAL_PATH_PREFIX_RE.test(clean)) {
    return { kind: "local-image-candidate" };
  }
  if (clean.startsWith("/") && /\.[a-z0-9]{2,5}$/i.test(clean)) {
    return { kind: "local-image-candidate" };
  }
  if (!/\s/.test(clean) && IMAGE_EXTENSIONS_RE.test(clean)) {
    return { kind: "local-image-candidate" };
  }

  return null;
}

function collectImageReferences(data, pathParts = [], refs = []) {
  if (typeof data === "string") {
    const classification = classifyStringValue(data, pathParts);
    if (classification) {
      refs.push({ keyPath: formatKeyPath(pathParts), value: data });
    }
    return refs;
  }

  if (Array.isArray(data)) {
    for (let i = 0; i < data.length; i += 1) {
      collectImageReferences(data[i], [...pathParts, i], refs);
    }
    return refs;
  }

  if (isPlainObject(data)) {
    for (const [key, val] of Object.entries(data)) {
      collectImageReferences(val, [...pathParts, key], refs);
    }
  }

  return refs;
}

function validateImageReference({ slug, relJsonPath, keyPath, value, publicDir, errors }) {
  const prefix = `content/${slug}/${relJsonPath} (${keyPath})`;
  const trimmed = value.trim();

  if (!trimmed) {
    errors.push(
      `${prefix}: image path is empty. Set a WebP path under public/, e.g. "/assets/${slug}/about/portrait.webp".`,
    );
    return;
  }

  if (isHttpUrl(trimmed) || trimmed.startsWith("//")) {
    errors.push(
      `${prefix}: image "${trimmed}" must be a local .webp file under public/ (starting with "/assets/${slug}/..."), not an external URL.`,
    );
    return;
  }

  if (trimmed.includes("\\")) {
    errors.push(
      `${prefix}: image path "${trimmed}" must use forward slashes ("/"), e.g. "/${toPosix(trimmed).replace(/^\/+/, "")}".`,
    );
    return;
  }

  const cleanPath = trimmed.split(/[?#]/, 1)[0];

  if (!cleanPath.startsWith("/")) {
    const suggestion = cleanPath.replace(/^public\//i, "").replace(/^\/+/, "");
    errors.push(
      `${prefix}: image path "${trimmed}" must start with "/" (relative to public/), e.g. "/${suggestion}".`,
    );
    return;
  }

  if (!cleanPath.endsWith(".webp")) {
    errors.push(`${prefix}: image "${trimmed}" must be a .webp file (lowercase .webp extension).`);
  }

  if (cleanPath.toLowerCase().startsWith("/public/")) {
    errors.push(
      `${prefix}: image path "${trimmed}" should not include "/public/" — use "/${cleanPath.slice("/public/".length)}" instead.`,
    );
    return;
  }

  const segments = cleanPath.replace(/^\/+/, "").split("/");
  const lookup = findCaseSensitiveEntry(publicDir, segments);

  if (lookup.status === "invalid") {
    errors.push(`${prefix}: invalid image path "${trimmed}" (contains empty or relative segments).`);
    return;
  }
  if (lookup.status === "case-mismatch") {
    errors.push(
      `${prefix}: image "${trimmed}" does not match exact casing on disk (found "public/${lookup.actualPath}").`,
    );
    return;
  }
  if (lookup.status === "missing" || !lookup.isFile) {
    errors.push(`${prefix}: image "${trimmed}" does not exist at public/${segments.join("/")}.`);
  }
}

function runGit(rootDir, args) {
  return execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function getChangedEntriesSinceBase(rootDir, baseRef, includeWorkingTree) {
  const changed = new Map();

  const record = (filePath, status) => {
    const normalized = toPosix(unquoteGitPath(filePath));
    if (!normalized) return;
    const prev = changed.get(normalized);
    if (!prev || status !== "D") {
      changed.set(normalized, status);
    }
  };

  let diffOutput = "";
  try {
    diffOutput = runGit(rootDir, ["diff", "--name-status", "--no-renames", `${baseRef}...HEAD`]);
  } catch {
    diffOutput = runGit(rootDir, ["diff", "--name-status", "--no-renames", baseRef, "HEAD"]);
  }

  for (const line of diffOutput.split(/\r?\n/)) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    record(line.slice(tab + 1), line.slice(0, tab).trim().charAt(0));
  }

  if (includeWorkingTree) {
    const statusOutput = runGit(rootDir, ["status", "--porcelain", "--untracked-files=all"]);
    for (const line of statusOutput.split(/\r?\n/)) {
      if (!line) continue;
      const code = line.slice(0, 2);
      const rawEntry = line.slice(3);
      if (rawEntry.includes(" -> ")) {
        const [oldPath, newPath] = rawEntry.split(" -> ").map(unquoteGitPath);
        record(oldPath, "D");
        record(newPath, "M");
        continue;
      }
      const status = code.includes("D") ? "D" : "M";
      record(rawEntry, status);
    }
  }

  return changed;
}

function resolveTargetSlugs({ rootDir, contentDir, slugs, baseRef, includeWorkingTree }) {
  if (slugs && slugs.length > 0) {
    return { targetSlugs: [...new Set(slugs)], portfolioOrderChanged: false, mode: "explicit" };
  }

  if (baseRef) {
    const changed = getChangedEntriesSinceBase(rootDir, baseRef, includeWorkingTree);
    const targetSlugs = new Set();
    let portfolioOrderChanged = false;

    for (const [filePath, status] of changed.entries()) {
      if (filePath === "content/portfolio-order.json") {
        portfolioOrderChanged = true;
        continue;
      }

      const contentMatch = filePath.match(/^content\/([^/]+)\//);
      if (contentMatch) {
        const slug = contentMatch[1];
        if (slug.startsWith("_")) continue;
        const slugLookup = findCaseSensitiveEntry(contentDir, [slug]);
        if (slugLookup.status === "exact" && slugLookup.isDirectory) {
          targetSlugs.add(slug);
        }
        continue;
      }

      const assetMatch = filePath.match(/^public\/assets\/([^/]+)\//);
      if (assetMatch) {
        const slug = assetMatch[1];
        if (slug === "shared") continue;
        const slugLookup = findCaseSensitiveEntry(contentDir, [slug]);
        const contentExists = slugLookup.status === "exact" && slugLookup.isDirectory;
        const assetLookup = findCaseSensitiveEntry(path.join(rootDir, "public", "assets"), [slug]);
        const activeAssetEdit = status !== "D" && assetLookup.status !== "missing";
        if (contentExists || activeAssetEdit) {
          targetSlugs.add(slug);
        }
      }
    }

    return { targetSlugs: [...targetSlugs].sort(), portfolioOrderChanged, mode: "diff" };
  }

  if (!fs.existsSync(contentDir)) {
    return { targetSlugs: [], portfolioOrderChanged: false, mode: "all" };
  }

  const allDirs = fs
    .readdirSync(contentDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
    .map((entry) => entry.name)
    .sort();

  return { targetSlugs: allDirs, portfolioOrderChanged: true, mode: "all" };
}

function loadPortfolioOrder(contentDir, errors) {
  const orderLookup = findCaseSensitiveEntry(contentDir, ["portfolio-order.json"]);
  if (orderLookup.status !== "exact" || !orderLookup.isFile) {
    const detail =
      orderLookup.status === "case-mismatch"
        ? `found "content/${orderLookup.actualPath}" — filename must be "portfolio-order.json"`
        : "file is missing";
    errors.push(`content/portfolio-order.json: ${detail}.`);
    return null;
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(contentDir, "portfolio-order.json"), "utf8"));
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string" || !item.trim())) {
      errors.push("content/portfolio-order.json: must be a JSON array of non-empty slug strings.");
      return null;
    }
    return parsed;
  } catch (error) {
    errors.push(`content/portfolio-order.json: invalid JSON — ${error.message}`);
    return null;
  }
}

function validateSinglePortfolio({ slug, contentDir, publicDir, portfolioOrder, errors }) {
  // 1. Slug must be lowercase letters only.
  if (!SLUG_PATTERN.test(slug)) {
    errors.push(`content/${slug}: invalid slug "${slug}" — folder name must be lowercase letters only (a-z).`);
  }

  // 2. Slug must be listed in content/portfolio-order.json.
  if (portfolioOrder && !portfolioOrder.includes(slug)) {
    errors.push(
      `content/portfolio-order.json: slug "${slug}" is not listed. Add "${slug}" to content/portfolio-order.json.`,
    );
  }

  // 3. Portfolio landing card image must exist with exact casing.
  const landingCardLookup = findCaseSensitiveEntry(publicDir, ["assets", slug, "about", "landing-card.webp"]);
  if (landingCardLookup.status === "case-mismatch") {
    errors.push(
      `public/assets/${slug}/about/landing-card.webp: casing mismatch (found "public/${landingCardLookup.actualPath}").`,
    );
  } else if (landingCardLookup.status !== "exact" || !landingCardLookup.isFile) {
    errors.push(`public/assets/${slug}/about/landing-card.webp: missing required portfolio card image.`);
  }

  const slugLookup = findCaseSensitiveEntry(contentDir, [slug]);
  if (slugLookup.status !== "exact" || !slugLookup.isDirectory) {
    const detail =
      slugLookup.status === "case-mismatch"
        ? `folder casing mismatch (found "content/${slugLookup.actualPath}")`
        : "portfolio folder does not exist";
    errors.push(`content/${slug}: ${detail}.`);
    return;
  }

  // 4. Every .json file in content/<slug>/ must parse, and image references must resolve to existing .webp files.
  const slugDir = path.join(contentDir, slug);
  const jsonFiles = collectJsonFiles(slugDir);
  let profileParsed = null;

  for (const { relPath, fullPath } of jsonFiles) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(fullPath, "utf8"));
    } catch (error) {
      errors.push(`content/${slug}/${relPath}: invalid JSON — ${error.message}`);
      continue;
    }

    if (relPath === "profile.json") {
      profileParsed = data;
    }

    for (const ref of collectImageReferences(data)) {
      validateImageReference({
        slug,
        relJsonPath: relPath,
        keyPath: ref.keyPath,
        value: ref.value,
        publicDir,
        errors,
      });
    }
  }

  // 5. profile.json must exist with exact casing and have name, siteName, and siteDescription.
  const profileLookup = findCaseSensitiveEntry(slugDir, ["profile.json"]);
  if (profileLookup.status === "case-mismatch") {
    errors.push(
      `content/${slug}/profile.json: filename must be lowercase "profile.json" (found "content/${slug}/${profileLookup.actualPath}").`,
    );
    return;
  }
  if (profileLookup.status !== "exact" || !profileLookup.isFile) {
    errors.push(`content/${slug}/profile.json: missing required file.`);
    return;
  }
  if (profileParsed === null) {
    return; // Invalid JSON error already recorded above.
  }

  if (!isPlainObject(profileParsed)) {
    errors.push(`content/${slug}/profile.json: must be a JSON object with name, siteName, and siteDescription.`);
    return;
  }

  for (const field of REQUIRED_PROFILE_FIELDS) {
    if (typeof profileParsed[field] !== "string" || !profileParsed[field].trim()) {
      errors.push(`content/${slug}/profile.json: missing or empty required field "${field}".`);
    }
  }
}

export function checkPortfolios({
  rootDir = process.cwd(),
  slugs = null,
  baseRef = null,
  includeWorkingTree = true,
} = {}) {
  const contentDir = path.join(rootDir, "content");
  const publicDir = path.join(rootDir, "public");
  const errors = [];

  const { targetSlugs, portfolioOrderChanged, mode } = resolveTargetSlugs({
    rootDir,
    contentDir,
    slugs,
    baseRef,
    includeWorkingTree,
  });

  if (targetSlugs.length === 0 && !portfolioOrderChanged) {
    return { checkedSlugs: [], errors: [], mode };
  }

  const portfolioOrder = loadPortfolioOrder(contentDir, errors);

  for (const slug of targetSlugs) {
    validateSinglePortfolio({ slug, contentDir, publicDir, portfolioOrder, errors });
  }

  return { checkedSlugs: targetSlugs, errors, mode };
}

function parseCliArgs(argv) {
  let baseRef = null;
  let all = false;
  let includeWorkingTree = true;
  const slugs = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--all") {
      all = true;
      continue;
    }
    if (arg === "--no-working-tree") {
      includeWorkingTree = false;
      continue;
    }
    if (arg === "--base" || arg.startsWith("--base=")) {
      baseRef = arg === "--base" ? argv[++i] : arg.slice("--base=".length);
      if (!baseRef) throw new Error("--base requires a git ref or SHA argument");
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`Unknown flag: ${arg}`);
    slugs.push(arg);
  }

  if (all && baseRef) {
    throw new Error("--all and --base cannot be used together");
  }

  return { help: false, baseRef, slugs, includeWorkingTree };
}

function printUsage() {
  console.log(`Usage:
  node scripts/check-portfolios.mjs [--all]
  node scripts/check-portfolios.mjs --base <git-ref> [--no-working-tree]
  node scripts/check-portfolios.mjs <slug...>`);
}

function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    printUsage();
    process.exit(2);
  }

  if (options.help) {
    printUsage();
    return;
  }

  const result = checkPortfolios({
    rootDir: process.cwd(),
    slugs: options.slugs,
    baseRef: options.baseRef,
    includeWorkingTree: options.includeWorkingTree,
  });

  if (result.errors.length > 0) {
    console.error(`Portfolio check failed (${result.errors.length} problem${result.errors.length === 1 ? "" : "s"}):`);
    for (const err of result.errors) {
      console.error(`- ${err}`);
    }
    process.exit(1);
  }

  if (result.checkedSlugs.length === 0) {
    console.log("Portfolio check passed: no portfolio folders changed.");
    return;
  }

  console.log(
    `Portfolio check passed (${result.checkedSlugs.length} portfolio${result.checkedSlugs.length === 1 ? "" : "s"}: ${result.checkedSlugs.join(", ")}).`,
  );
}

const isEntrypoint =
  process.argv[1] &&
  pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  main();
}
