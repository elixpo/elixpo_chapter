import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";

const contentDir = path.join(process.cwd(), "content");
const publicDir = path.join(process.cwd(), "public");
const buildTime = new Date();
const lastModifiedCache = new Map();
let memberSeoCache;

const memberSectionImages = {
  about: ["about/sq-11.webp", "about.webp"],
  blogs: ["websiteSection/human-think1.webp", "blogs.webp"],
  connect: ["websiteSection/sq-seal1.webp", "connect.webp"],
  projects: ["projects/stamp-2.webp", "projects.webp"],
  publications: ["publication/sq-2.webp", "publications.webp"],
  talks: ["punchlineSection/hz-pic1.webp", "talks.webp"],
};

export function getPersonContent(person, file) {
  const filePath = path.join(contentDir, person, `${file}.json`);
  const raw = fs.readFileSync(filePath, "utf-8");
  return JSON.parse(raw);
}

export function getValidPersons() {
  return fs
    .readdirSync(contentDir)
    .filter(
      (entry) =>
        !entry.startsWith("_") &&
        fs.statSync(path.join(contentDir, entry)).isDirectory()
    );
}

export function getPortfolioPersons() {
  const orderPath = path.join(contentDir, "portfolio-order.json");
  const order = JSON.parse(fs.readFileSync(orderPath, "utf-8"));
  const validPersons = new Set(getValidPersons());

  return order.filter((person) => validPersons.has(person));
}

export function getMemberSeo(person) {
  if (!memberSeoCache) {
    const seoPath = path.join(contentDir, "member-seo.json");
    memberSeoCache = JSON.parse(fs.readFileSync(seoPath, "utf-8"));
  }

  return memberSeoCache[person] || {};
}


export function publicAssetExists(assetPath) {
  return fs.existsSync(path.join(publicDir, assetPath));
}

function availableImage(image) {
  if (typeof image !== "string" || !image) return false;
  if (!image.startsWith("/") || image.startsWith("//")) return true;
  return publicAssetExists(image.split(/[?#]/, 1)[0]);
}

export function getMemberImagePath(person, image) {
  if (availableImage(image)) return image;
  const portrait = `/assets/${person}/about/landing-card.webp`;
  return publicAssetExists(portrait) ? portrait : "/assets/shared/landing-card.webp";
}

export function getMemberSectionImagePath(person, section, image) {
  if (availableImage(image)) return image;
  const sectionImages = memberSectionImages[section];
  if (!sectionImages) return getMemberImagePath(person);

  if (section === "about" && person === "bhumika") {
    const avatar = "/assets/bhumika/bhumika-avatar.webp";
    if (publicAssetExists(avatar)) return avatar;
  }

  const [memberFile, sharedFile] = sectionImages;
  const memberImage = `/assets/${person}/${memberFile}`;
  return publicAssetExists(memberImage) ? memberImage : `/assets/shared/${sharedFile}`;
}

// Last commit date touching any of the given repo-relative paths. Needs full
// git history (fetch-depth: 0 in CI); falls back to the build time otherwise.
export function getContentLastModified(...paths) {
  const key = paths.join("\0");
  if (lastModifiedCache.has(key)) return lastModifiedCache.get(key);

  let lastModified = buildTime;
  try {
    const output = execFileSync("git", ["log", "-1", "--format=%cI", "--", ...paths], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (output) lastModified = new Date(output);
  } catch {
    // Not a git checkout; keep the build time.
  }

  lastModifiedCache.set(key, lastModified);
  return lastModified;
}
