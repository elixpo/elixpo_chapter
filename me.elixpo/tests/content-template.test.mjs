import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  getMemberImagePath,
  getMemberSectionImagePath,
  getPersonContent,
  getPortfolioPersons,
  getValidPersons,
  publicAssetExists,
} from "../lib/content.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const TEMPLATE_DIR = path.join(REPO_ROOT, "content", "_template");
const EXPECTED_TEMPLATE_FILES = [
  "profile.json",
  "home.json",
  "about.json",
  "projects.json",
  "connect.json",
];

function getNonUnderscoreContentDirs(rootDir) {
  return fs
    .readdirSync(path.join(rootDir, "content"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
    .map((entry) => entry.name)
    .sort();
}

function collectImageStrings(value, refs = []) {
  if (typeof value === "string") {
    if (value.startsWith("/assets/") || /\.(?:webp|png|jpe?g|gif|svg|avif)$/i.test(value)) {
      refs.push(value);
    }
    return refs;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectImageStrings(item, refs);
    return refs;
  }
  if (value && typeof value === "object") {
    for (const val of Object.values(value)) collectImageStrings(val, refs);
  }
  return refs;
}

test("getValidPersons and getPortfolioPersons exclude _template while preserving existing portfolios", () => {
  const valid = getValidPersons();
  const ordered = getPortfolioPersons();
  const expectedDirs = getNonUnderscoreContentDirs(REPO_ROOT);
  const portfolioOrder = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "content", "portfolio-order.json"), "utf8"),
  );
  const expectedOrdered = portfolioOrder.filter((slug) => expectedDirs.includes(slug));

  assert.ok(!valid.includes("_template"), "getValidPersons must exclude _template");
  assert.ok(!ordered.includes("_template"), "getPortfolioPersons must exclude _template");
  assert.ok(expectedDirs.length > 0, "Expected at least one portfolio directory");
  assert.deepEqual([...valid].sort(), expectedDirs);
  assert.deepEqual(ordered, expectedOrdered);
  for (const slug of valid) {
    assert.ok(!slug.startsWith("_"), `Unexpected underscore directory in getValidPersons: ${slug}`);
  }
});

test("routes and sitemap source portfolios through getValidPersons / getPortfolioPersons and disable dynamicParams", () => {
  const layoutSource = fs.readFileSync(path.join(REPO_ROOT, "app", "[person]", "layout.js"), "utf8");
  const pageSource = fs.readFileSync(path.join(REPO_ROOT, "app", "page.js"), "utf8");
  const sitemapSource = fs.readFileSync(path.join(REPO_ROOT, "app", "sitemap.js"), "utf8");

  assert.match(layoutSource, /export\s+const\s+dynamicParams\s*=\s*false/);
  assert.match(layoutSource, /getValidPersons\s*\(/);
  assert.match(pageSource, /getPortfolioPersons\s*\(/);
  assert.match(sitemapSource, /getPortfolioPersons\s*\(/);
});

test("content/_template contains valid placeholder JSON and existing /assets/shared/*.webp images", () => {
  assert.ok(fs.existsSync(TEMPLATE_DIR), "content/_template directory must exist");

  for (const filename of EXPECTED_TEMPLATE_FILES) {
    const filePath = path.join(TEMPLATE_DIR, filename);
    assert.ok(fs.existsSync(filePath), `Missing template file: ${filename}`);

    const raw = fs.readFileSync(filePath, "utf8");
    assert.ok(!/souvik/i.test(raw), `Template file ${filename} must not contain Souvik's details`);

    const parsed = JSON.parse(raw);
    for (const imgPath of collectImageStrings(parsed)) {
      assert.ok(imgPath.startsWith("/assets/shared/"), `Expected shared image in ${filename}, got ${imgPath}`);
      assert.ok(imgPath.endsWith(".webp"), `Expected .webp image in ${filename}, got ${imgPath}`);
      assert.ok(publicAssetExists(imgPath), `Template image missing under public/: ${imgPath}`);
    }
  }

  const profile = JSON.parse(fs.readFileSync(path.join(TEMPLATE_DIR, "profile.json"), "utf8"));
  assert.equal(profile.name, "Your Name");
  assert.ok(typeof profile.siteName === "string" && profile.siteName.trim().length > 0);
  assert.ok(typeof profile.siteDescription === "string" && profile.siteDescription.trim().length > 0);
});

test("excluding underscore directories and copying _template works end-to-end in an isolated workspace", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "content-template-test-"));
  try {
    fs.cpSync(path.join(REPO_ROOT, "content"), path.join(tempRoot, "content"), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, "public"), path.join(tempRoot, "public"), { recursive: true });

    // Create another underscore-prefixed directory to confirm prefix exclusion is general.
    fs.mkdirSync(path.join(tempRoot, "content", "_draft"), { recursive: true });
    fs.writeFileSync(
      path.join(tempRoot, "content", "_draft", "profile.json"),
      JSON.stringify({ name: "Draft", siteName: "Draft", siteDescription: "Unpublished" }),
    );

    // Stage A: copy content/_template -> content/yourname and edit profile.json only.
    fs.cpSync(path.join(tempRoot, "content", "_template"), path.join(tempRoot, "content", "yourname"), {
      recursive: true,
    });
    const profilePath = path.join(tempRoot, "content", "yourname", "profile.json");
    const profile = JSON.parse(fs.readFileSync(profilePath, "utf8"));
    profile.name = "Ada Lovelace";
    profile.siteName = "Ada";
    profile.siteDescription = "Analytical Engine Programmer";
    fs.writeFileSync(profilePath, `${JSON.stringify(profile, null, 2)}\n`);

    const contentModuleUrl = pathToFileURL(path.join(REPO_ROOT, "lib", "content.js")).href;
    const stageAProbe = `
      import assert from "node:assert/strict";
      import * as content from ${JSON.stringify(contentModuleUrl)};

      const valid = content.getValidPersons();
      const ordered = content.getPortfolioPersons();
      assert.ok(!valid.includes("_template"));
      assert.ok(!valid.includes("_draft"));
      assert.ok(valid.includes("yourname"), "getValidPersons should discover copied portfolio immediately");
      assert.ok(!ordered.includes("yourname"), "getPortfolioPersons should wait until portfolio-order.json lists yourname");

      const loadedProfile = content.getPersonContent("yourname", "profile");
      const loadedHome = content.getPersonContent("yourname", "home");
      const loadedAbout = content.getPersonContent("yourname", "about");
      const loadedProjects = content.getPersonContent("yourname", "projects");
      const loadedConnect = content.getPersonContent("yourname", "connect");

      assert.equal(loadedProfile.name, "Ada Lovelace");
      assert.ok(content.publicAssetExists(content.getMemberImagePath("yourname", loadedHome.hero.portrait)));
      assert.ok(content.publicAssetExists(content.getMemberSectionImagePath("yourname", "about", loadedAbout.intro.portraitImage)));
      assert.ok(content.publicAssetExists(content.getMemberSectionImagePath("yourname", "projects", loadedProjects.heroImage)));
      assert.ok(content.publicAssetExists(content.getMemberSectionImagePath("yourname", "connect", loadedConnect.heroImage)));
      assert.ok(content.publicAssetExists(loadedConnect.contactImage));
    `;

    let run = spawnSync(process.execPath, ["--input-type=module", "-e", stageAProbe], {
      cwd: tempRoot,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);

    // Stage B: add yourname (and attempt _template/_draft) to portfolio-order.json.
    const orderPath = path.join(tempRoot, "content", "portfolio-order.json");
    const order = JSON.parse(fs.readFileSync(orderPath, "utf8"));
    fs.writeFileSync(orderPath, `${JSON.stringify([...order, "_template", "_draft", "yourname"], null, 2)}\n`);

    const stageBProbe = `
      import assert from "node:assert/strict";
      import * as content from ${JSON.stringify(contentModuleUrl)};

      const ordered = content.getPortfolioPersons();
      assert.ok(!ordered.includes("_template"));
      assert.ok(!ordered.includes("_draft"));
      assert.ok(ordered.includes("yourname"), "yourname should appear in directory & sitemap order");

      // Mirror app/page.js landing card fallback resolution.
      const about = content.getPersonContent("yourname", "about");
      const catalogImage = "/assets/yourname/about/landing-card.webp";
      const resolvedCard = content.publicAssetExists(catalogImage)
        ? catalogImage
        : about.intro?.portraitImage || catalogImage;
      assert.ok(content.publicAssetExists(resolvedCard), "Landing card fallback must resolve to an existing asset");
    `;

    run = spawnSync(process.execPath, ["--input-type=module", "-e", stageBProbe], {
      cwd: tempRoot,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("documentation and setup instructions point to content/_template instead of copying content/souvik", () => {
  const filesToCheck = [
    "CONTRIBUTING.md",
    "SETUP.md",
    "README.md",
    path.join("app", "build", "page.js"),
    path.join("components", "CopyAgentPrompt.js"),
  ];

  for (const relPath of filesToCheck) {
    const text = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
    assert.ok(
      text.includes("content/_template") || text.includes("content\\_template"),
      `${relPath} should reference content/_template`,
    );
    assert.ok(
      !/cp\s+-r\s+content\/souvik|Copy-Item[^\n]*content\\souvik|Copy content\/souvik|\*\*Copy the example:\*\*\s*`content\/souvik`|Duplicate `content\/souvik`/i.test(text),
      `${relPath} still contains copy instruction referencing content/souvik`,
    );
  }
});

test("existing member content resolves cleanly", () => {
  for (const slug of getPortfolioPersons()) {
    const profile = getPersonContent(slug, "profile");
    assert.ok(profile.name || profile.siteName, `${slug}/profile.json missing name`);
  }
});
