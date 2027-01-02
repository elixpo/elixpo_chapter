import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkPortfolios } from "../scripts/check-portfolios.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "check-portfolios.mjs");

function makeTempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "check-portfolios-test-"));
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function writeDummyFile(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "RIFF....WEBP");
}

function seedValidPortfolio(rootDir, slug = "alice", { order = [slug] } = {}) {
  writeJson(path.join(rootDir, "content", "portfolio-order.json"), order);
  writeJson(path.join(rootDir, "content", slug, "profile.json"), {
    name: "Alice Example",
    siteName: "Alice",
    siteDescription: "Systems engineer",
    menuItems: ["Home", "About", "Projects", "Connect"],
  });
  writeJson(path.join(rootDir, "content", slug, "home.json"), {
    hero: {
      portrait: `/assets/${slug}/about/portrait.webp`,
      ctas: [{ label: "Projects", href: `/${slug}/projects` }],
    },
    techSection: {
      skills: [{ type: "image", src: "https://img.icons8.com/fluency/144/javascript.png", alt: "JS" }],
    },
  });
  writeJson(path.join(rootDir, "content", slug, "about.json"), {
    intro: { portraitImage: `/assets/${slug}/about/portrait.webp` },
    images: {
      banner: "Photography",
      gallery: [`/assets/${slug}/about/gallery.webp`],
    },
  });
  writeJson(path.join(rootDir, "content", slug, "projects.json"), {
    heroImage: `/assets/${slug}/projects/stamp.webp`,
    projects: [
      {
        name: "demo",
        url: "https://github.com/alice/demo",
        ownerLogo: "https://github.com/alice.png",
        topics: ["assets"],
      },
    ],
  });
  writeDummyFile(path.join(rootDir, "public", "assets", slug, "about", "landing-card.webp"));
  writeDummyFile(path.join(rootDir, "public", "assets", slug, "about", "portrait.webp"));
  writeDummyFile(path.join(rootDir, "public", "assets", slug, "about", "gallery.webp"));
  writeDummyFile(path.join(rootDir, "public", "assets", slug, "projects", "stamp.webp"));
}

function getExpectedPortfolioSlugs(rootDir) {
  return fs
    .readdirSync(path.join(rootDir, "content"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
    .map((entry) => entry.name)
    .sort();
}

test("all existing non-underscore portfolios in repository pass full validation", () => {
  const expectedSlugs = getExpectedPortfolioSlugs(REPO_ROOT);
  const result = checkPortfolios({ rootDir: REPO_ROOT });
  assert.deepEqual(result.errors, []);
  assert.ok(expectedSlugs.length > 0, "Expected at least one portfolio directory");
  assert.deepEqual(result.checkedSlugs, expectedSlugs);
});

test("valid portfolio passes without false positives on prose, headings, routes, or external URLs", () => {
  const root = makeTempWorkspace();
  try {
    seedValidPortfolio(root, "alice");
    writeJson(path.join(root, "content", "alice", "work.json"), [
      { jobTitle: "Lead", description: "Handled digital/media branding assets and docs." },
    ]);
    writeJson(path.join(root, "content", "alice", "custom.json"), {
      route: "/alice/projects",
      note: "Check out me.png in prose",
      version: "v2.4.1",
    });

    const result = checkPortfolios({ rootDir: root });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.checkedSlugs, ["alice"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("invalid slug formats fail with exact folder error", () => {
  for (const badSlug of ["Alice", "john-doe", "john_doe", "alice2"]) {
    const root = makeTempWorkspace();
    try {
      seedValidPortfolio(root, badSlug);
      const result = checkPortfolios({ rootDir: root });
      assert.ok(
        result.errors.some((e) => e.includes(`content/${badSlug}: invalid slug "${badSlug}"`)),
        `Expected slug error for ${badSlug}, got: ${result.errors.join("; ")}`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("missing profile.json, wrong case Profile.json, or missing required fields fail clearly", () => {
  const root1 = makeTempWorkspace();
  try {
    seedValidPortfolio(root1, "alice");
    fs.unlinkSync(path.join(root1, "content", "alice", "profile.json"));
    const res1 = checkPortfolios({ rootDir: root1 });
    assert.ok(res1.errors.some((e) => e.includes("content/alice/profile.json: missing required file")));
  } finally {
    fs.rmSync(root1, { recursive: true, force: true });
  }

  const root2 = makeTempWorkspace();
  try {
    seedValidPortfolio(root2, "alice");
    fs.renameSync(
      path.join(root2, "content", "alice", "profile.json"),
      path.join(root2, "content", "alice", "Profile.json"),
    );
    const res2 = checkPortfolios({ rootDir: root2 });
    assert.ok(
      res2.errors.some((e) => e.includes("content/alice/profile.json:") && e.includes("Profile.json")),
      `Expected casing error for Profile.json, got: ${res2.errors.join("; ")}`,
    );
  } finally {
    fs.rmSync(root2, { recursive: true, force: true });
  }

  const root3 = makeTempWorkspace();
  try {
    seedValidPortfolio(root3, "alice");
    writeJson(path.join(root3, "content", "alice", "profile.json"), {
      name: "Alice",
      siteName: "   ",
    });
    const res3 = checkPortfolios({ rootDir: root3 });
    assert.ok(res3.errors.some((e) => e.includes('required field "siteName"')));
    assert.ok(res3.errors.some((e) => e.includes('required field "siteDescription"')));
  } finally {
    fs.rmSync(root3, { recursive: true, force: true });
  }
});

test("malformed JSON files (including uppercase .JSON and nested directories) fail with exact path", () => {
  const root = makeTempWorkspace();
  try {
    seedValidPortfolio(root, "alice");
    fs.writeFileSync(path.join(root, "content", "alice", "blogs.JSON"), "{ invalid uppercase json");
    fs.mkdirSync(path.join(root, "content", "alice", "nested"), { recursive: true });
    fs.writeFileSync(path.join(root, "content", "alice", "nested", "extra.json"), "{ invalid nested json");

    const result = checkPortfolios({ rootDir: root });
    assert.ok(result.errors.some((e) => e.includes("content/alice/blogs.JSON: invalid JSON")));
    assert.ok(result.errors.some((e) => e.includes("content/alice/nested/extra.json: invalid JSON")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("malformed or missing portfolio-order.json and unlisted slugs fail", () => {
  const root1 = makeTempWorkspace();
  try {
    seedValidPortfolio(root1, "alice", { order: ["someoneelse"] });
    const res1 = checkPortfolios({ rootDir: root1 });
    assert.ok(res1.errors.some((e) => e.includes('slug "alice" is not listed')));
  } finally {
    fs.rmSync(root1, { recursive: true, force: true });
  }

  const root2 = makeTempWorkspace();
  try {
    seedValidPortfolio(root2, "alice");
    fs.writeFileSync(path.join(root2, "content", "portfolio-order.json"), "{ not an array");
    const res2 = checkPortfolios({ rootDir: root2 });
    assert.ok(res2.errors.some((e) => e.includes("content/portfolio-order.json: invalid JSON")));
  } finally {
    fs.rmSync(root2, { recursive: true, force: true });
  }
});

test("missing landing-card.webp or uppercase landing-card.WEBP fails clearly", () => {
  const root1 = makeTempWorkspace();
  try {
    seedValidPortfolio(root1, "alice");
    fs.unlinkSync(path.join(root1, "public", "assets", "alice", "about", "landing-card.webp"));
    const res1 = checkPortfolios({ rootDir: root1 });
    assert.ok(res1.errors.some((e) => e.includes("public/assets/alice/about/landing-card.webp: missing")));
  } finally {
    fs.rmSync(root1, { recursive: true, force: true });
  }

  const root2 = makeTempWorkspace();
  try {
    seedValidPortfolio(root2, "alice");
    fs.renameSync(
      path.join(root2, "public", "assets", "alice", "about", "landing-card.webp"),
      path.join(root2, "public", "assets", "alice", "about", "landing-card.WEBP"),
    );
    const res2 = checkPortfolios({ rootDir: root2 });
    assert.ok(res2.errors.some((e) => e.includes("landing-card.webp: casing mismatch") && e.includes("landing-card.WEBP")));
  } finally {
    fs.rmSync(root2, { recursive: true, force: true });
  }
});

test("image path checks catch nested assets, uppercase extensions, missing files, external URLs, backslashes, and case mismatches", () => {
  const root = makeTempWorkspace();
  try {
    seedValidPortfolio(root, "alice");
    writeDummyFile(path.join(root, "public", "assets", "alice", "about", "photo.png"));
    writeDummyFile(path.join(root, "public", "assets", "alice", "about", "upper.WEBP"));
    writeDummyFile(path.join(root, "public", "assets", "alice", "projects", "2026", "nested.webp"));

    writeJson(path.join(root, "content", "alice", "about.json"), {
      intro: { portraitImage: "/assets/alice/about/photo.png" },
      images: {
        banner: "Photography",
        gallery: [
          "/assets/alice/about/upper.WEBP",
          "/assets/alice/about/missing.webp",
          "assets/alice/about/portrait.webp",
          "/public/assets/alice/about/portrait.jpg",
          "/assets/alice/About/portrait.webp",
          "\\assets\\alice\\about\\portrait.webp",
          "/assets/alice/projects/2026/nested.webp",
        ],
      },
    });
    writeJson(path.join(root, "content", "alice", "home.json"), {
      hero: { portrait: "https://drive.google.com/file/d/123" },
    });

    const result = checkPortfolios({ rootDir: root });
    assert.ok(result.errors.some((e) => e.includes("content/alice/about.json (intro.portraitImage)") && e.includes(".webp")));
    assert.ok(result.errors.some((e) => e.includes("images.gallery[0]") && e.includes("upper.WEBP") && e.includes(".webp")));
    assert.ok(result.errors.some((e) => e.includes("images.gallery[1]") && e.includes("missing.webp") && e.includes("does not exist")));
    assert.ok(result.errors.some((e) => e.includes("images.gallery[2]") && e.includes('must start with "/"')));
    assert.ok(result.errors.some((e) => e.includes("images.gallery[3]") && e.includes('not include "/public/"') ));
    assert.ok(result.errors.some((e) => e.includes("images.gallery[3]") && e.includes(".webp")));
    assert.ok(result.errors.some((e) => e.includes("images.gallery[4]") && e.includes("does not match exact casing")));
    assert.ok(result.errors.some((e) => e.includes("images.gallery[5]") && e.includes("forward slashes")));
    assert.ok(result.errors.some((e) => e.includes("content/alice/home.json (hero.portrait)") && e.includes("not an external URL")));
    assert.ok(!result.errors.some((e) => e.includes("nested.webp")), "Valid nested asset should pass");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("git diff mode handles valid PRs, invalid PRs, renames, nested content, shared edits, partial deletes, and full deletes", () => {
  const root = makeTempWorkspace();
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

  try {
    git("init", "-b", "main");
    git("config", "user.name", "Tester");
    git("config", "user.email", "tester@example.com");

    seedValidPortfolio(root, "alice");
    writeDummyFile(path.join(root, "public", "assets", "shared", "about.webp"));
    git("add", ".");
    git("commit", "-m", "base main");
    const baseSha = git("rev-parse", "HEAD");

    // 1. Valid PR adding Bob
    git("checkout", "-b", "pr-valid");
    seedValidPortfolio(root, "bob", { order: ["alice", "bob"] });
    git("add", ".");
    git("commit", "-m", "feat: add bob");
    let run = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--no-working-tree", "--base", baseSha],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /\bbob\b/);

    // 2. Invalid PR adding Charlie without landing-card.webp or order entry
    git("checkout", "-b", "pr-invalid", baseSha);
    seedValidPortfolio(root, "charlie", { order: ["alice"] });
    fs.unlinkSync(path.join(root, "public", "assets", "charlie", "about", "landing-card.webp"));
    git("add", ".");
    git("commit", "-m", "feat: broken charlie");
    run = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--no-working-tree", "--base", baseSha],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(run.status, 1);
    assert.match(run.stderr, /landing-card\.webp/);
    assert.match(run.stderr, /portfolio-order\.json/);

    // 3. Committed rename of landing-card.webp -> other.webp fails
    git("checkout", "-b", "pr-rename-asset", baseSha);
    git("mv", "public/assets/alice/about/landing-card.webp", "public/assets/alice/about/other.webp");
    git("commit", "-m", "chore: rename landing card");
    run = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--no-working-tree", "--base", baseSha],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(run.status, 1);
    assert.match(run.stderr, /landing-card\.webp/);

    // 4. Committed rename content/alice -> content/Alice (two-step for Windows NTFS) fails slug rule
    git("checkout", "-b", "pr-rename-slug", baseSha);
    git("mv", "content/alice", "content/alicetmp");
    git("mv", "content/alicetmp", "content/Alice");
    git("commit", "-m", "chore: uppercase slug");
    run = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--no-working-tree", "--base", baseSha],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(run.status, 1);
    assert.match(run.stderr, /invalid slug "Alice"/);

    // 4b. Uncommitted working-tree rename is detected in default --base mode
    git("checkout", "-b", "pr-worktree-rename", baseSha);
    git("mv", "content/alice/about.json", "content/alice/about-renamed.json");
    fs.writeFileSync(path.join(root, "content", "alice", "about-renamed.json"), "{ bad json");
    run = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--base", baseSha],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(run.status, 1);
    assert.match(run.stderr, /content\/alice\/about-renamed\.json: invalid JSON/);
    fs.rmSync(path.join(root, "content", "alice"), { recursive: true, force: true });
    git("reset", "--hard", "HEAD");

    // 5. Nested file under content/alice/nested/ triggers validation for alice
    git("checkout", "-b", "pr-nested", baseSha);
    fs.mkdirSync(path.join(root, "content", "alice", "nested"), { recursive: true });
    fs.writeFileSync(path.join(root, "content", "alice", "nested", "bad.json"), "{");
    git("add", ".");
    git("commit", "-m", "chore: add broken nested json");
    run = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--no-working-tree", "--base", baseSha],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(run.status, 1);
    assert.match(run.stderr, /content\/alice\/nested\/bad\.json: invalid JSON/);

    // 6. PR touching only public/assets/shared/ exits 0
    git("checkout", "-b", "pr-shared", baseSha);
    fs.appendFileSync(path.join(root, "public", "assets", "shared", "about.webp"), "x");
    git("add", ".");
    git("commit", "-m", "chore: update shared image");
    run = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--no-working-tree", "--base", baseSha],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /no portfolio folders changed/i);

    // 7. PR deleting alice/profile.json while leaving alice/home.json fails
    git("checkout", "-b", "pr-partial-delete", baseSha);
    fs.unlinkSync(path.join(root, "content", "alice", "profile.json"));
    git("add", "-A");
    git("commit", "-m", "chore: delete profile.json");
    run = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--no-working-tree", "--base", baseSha],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(run.status, 1);
    assert.match(run.stderr, /content\/alice\/profile\.json: missing required file/);

    // 8. PR deleting all of alice cleanly exits 0
    git("checkout", "-b", "pr-full-delete", baseSha);
    fs.rmSync(path.join(root, "content", "alice"), { recursive: true, force: true });
    fs.rmSync(path.join(root, "public", "assets", "alice"), { recursive: true, force: true });
    git("add", "-A");
    git("commit", "-m", "chore: remove alice");
    run = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--no-working-tree", "--base", baseSha],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);

    // 9. PR adding assets/dave without content/dave fails
    git("checkout", "-b", "pr-assets-only", baseSha);
    writeDummyFile(path.join(root, "public", "assets", "dave", "about", "landing-card.webp"));
    git("add", ".");
    git("commit", "-m", "feat: assets without content");
    run = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--no-working-tree", "--base", baseSha],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(run.status, 1);
    assert.match(run.stderr, /content\/dave: portfolio folder does not exist/);

    // 10. PR adding underscore-prefixed directories (e.g. content/_template, content/_draft) is ignored in diff and full check modes
    git("checkout", "-b", "pr-template-only", baseSha);
    writeJson(path.join(root, "content", "_template", "profile.json"), {
      name: "Your Name",
      siteName: "Yourname",
      siteDescription: "One-line bio",
    });
    writeJson(path.join(root, "content", "_draft", "profile.json"), {
      name: "Draft",
      siteName: "Draft",
      siteDescription: "Work in progress",
    });
    git("add", ".");
    git("commit", "-m", "feat: add starter template and draft folder");
    run = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--no-working-tree", "--base", baseSha],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /no portfolio folders changed/i);

    const allWithTemplate = checkPortfolios({ rootDir: root });
    assert.deepEqual(allWithTemplate.errors, []);
    assert.deepEqual(allWithTemplate.checkedSlugs, ["alice"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI --help, explicit slug mode, and invalid flags behave as expected", () => {
  const helpRun = spawnSync(process.execPath, [SCRIPT_PATH, "--help"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /Usage:/);

  const singleSlugRun = spawnSync(process.execPath, [SCRIPT_PATH, "prodipta"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(singleSlugRun.status, 0, singleSlugRun.stderr || singleSlugRun.stdout);
  assert.match(singleSlugRun.stdout, /1 portfolio: prodipta/);

  const badFlagRun = spawnSync(process.execPath, [SCRIPT_PATH, "--bogus"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(badFlagRun.status, 2);
  assert.match(badFlagRun.stderr, /Unknown flag: --bogus/);
});
