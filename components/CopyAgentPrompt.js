"use client";

import { useState } from "react";

export const AGENT_PROMPT = `You are helping me add my portfolio to me.elixpo.com (repository: elixpo/me.elixpo). Work in my clone of my fork.

1. Read SETUP.md and the "Add your portfolio" section of CONTRIBUTING.md.
2. Ask me for: my slug (lowercase letters only), full name, a one-line description, location, my links (GitHub, LinkedIn, website), a short bio, my projects (name, one line, link), and my photos.
3. Copy content/souvik to content/<slug> and public/assets/souvik to public/assets/<slug>. Replace every value with mine and change every /assets/souvik/ path to /assets/<slug>/. Never keep Souvik's details. Delete the JSON files I have no content for, and remove those pages from "menuItems" in profile.json.
4. Convert my photos to WebP and save them over the copied images with the same file names. about/landing-card.webp is a square portrait.
5. Add "<slug>" to the end of content/portfolio-order.json.
6. Run npm install and npm run dev, open http://localhost:3000/<slug>, check every page in my menu, and make sure every JSON file parses.
7. Use only details I give you: do not invent links, jobs, projects or publications. Do not change other people's folders or any other files.
8. Create the branch add-<slug>, commit "feat: add <slug>'s portfolio", push it, and open a pull request to elixpo/me.elixpo with the checklist from the PR template filled in.`;

export default function CopyAgentPrompt({ className = "portfolio-button portfolio-button-outline" }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(AGENT_PROMPT);
    } catch {
      const area = document.createElement("textarea");
      area.value = AGENT_PROMPT;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2200);
  }

  return (
    <button type="button" className={className} onClick={copy} aria-live="polite">
      {copied ? "Copied! Paste it into your agent" : "Copy instructions for your AI agent"} <span aria-hidden="true">{copied ? "✓" : "⧉"}</span>
    </button>
  );
}
