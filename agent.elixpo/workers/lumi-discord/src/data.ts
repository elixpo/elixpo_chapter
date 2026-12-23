/** Elixpo facts the commands share: projects, their look, and the GSoC 2027 ideas. */

import { BRAND, ELIXPO_ICON } from "./ui.ts";

// Repos the /changelog and /warmups commands accept (public repos only).
export const PROJECTS: Record<string, string> = {
  crumb: "crumb.elixpo",
  lixblogs: "blogs.elixpo",
  lixsketch: "sketch.elixpo",
  falera: "falera",
  accounts: "accounts.elixpo",
  mails: "mails.elixpo",
  elixpo: "elixpo",
  agent: "agent.elixpo",
  status: "status.elixpo",
  gsoc: "gsoc",
};

// From elixpo/gsoc content/ideas/*.md (slug, title, project).
export const IDEAS: [string, string, string][] = [
  ["oreo-badge-simulator", "Falera Simulator: FaleraOS and its CLI without a badge", "Falera"],
  ["falera-update-trust", "FaleraOS update trust: signed OTA and App Store", "Falera"],
  ["crumb-sandbox", "Crumb Sandbox: one policy for everything an agent runs", "Crumb"],
  ["crumb-connector-contract", "Crumb connector contract and offline conformance kit", "Crumb"],
  ["lixblogs-read-access-policy", "LixBlogs Access Policy: one read rule for every route", "LixBlogs"],
  ["lixsketch-agent-editing", "LixSketch collaborative agent editing", "LixSketch"],
  ["accessible-lixsketch-canvas", "Accessible LixSketch canvas", "LixSketch"],
  ["lixblogs-markdown-converter", "LixBlogs Markdown converter: one round trip for every path", "LixBlogs"],
];

// Mentors per idea, from each idea's frontmatter on gsoc.elixpo.com (hours, difficulty, primary / backup).
export const IDEA_FACTS: Record<string, [number, string, string]> = {
  "oreo-badge-simulator": [175, "Intermediate", "Ayushman / Vivek"],
  "falera-update-trust": [175, "Hard", "Ayushman / Divyanshu"],
  "crumb-sandbox": [350, "Hard", "Ayushman / Vivek"],
  "crumb-connector-contract": [175, "Hard", "Vivek / Ayushman"],
  "lixblogs-read-access-policy": [350, "Hard", "Vivek / Divyanshu"],
  "lixsketch-agent-editing": [175, "Intermediate", "Ayushman / Divyanshu"],
  "accessible-lixsketch-canvas": [175, "Intermediate", "Divyanshu / Vivek"],
  "lixblogs-markdown-converter": [90, "Intermediate", "Divyanshu / Souvik"],
};

// Look of each project: logo, colour and emoji. Keys match PROJECTS.
export const LOOK: Record<string, { icon: string; color: number; emoji: string; name: string }> = {
  crumb: { icon: "https://crumb.elixpo.com/icon-512.png", color: 0xb7410e, emoji: "🦀", name: "Crumb" },
  lixblogs: { icon: `${BRAND}/blogs.elixpo.webp`, color: 0x6b5bd2, emoji: "✍️", name: "LixBlogs" },
  lixsketch: { icon: `${BRAND}/sketch.elixpo.webp`, color: 0xe91e8c, emoji: "🎨", name: "LixSketch" },
  falera: { icon: `${BRAND}/oreo.elixpo.webp`, color: 0x2d9cdb, emoji: "🐼", name: "Falera" },
  accounts: { icon: `${BRAND}/accounts.elixpo.webp`, color: 0x0b623c, emoji: "🔐", name: "Accounts" },
  mails: { icon: `${BRAND}/mail.elixpo.webp`, color: 0x0b623c, emoji: "✉️", name: "Mails" },
  elixpo: { icon: ELIXPO_ICON, color: 0x0b623c, emoji: "🏠", name: "Elixpo" },
  agent: { icon: `${BRAND}/agent.elixpo.webp`, color: 0x0b623c, emoji: "🤖", name: "Elixpoo" },
  status: { icon: `${BRAND}/admin.elixpo.webp`, color: 0x0b623c, emoji: "📡", name: "Status" },
  gsoc: { icon: "https://gsoc.elixpo.com/icon-512.png", color: 0x0b623c, emoji: "🌱", name: "GSoC site" },
};

