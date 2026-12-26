/**
 * What Lumi knows about Elixpo when answering /ask. Keep it factual and short: every word is sent
 * with every question. Repositories come from src/repos.ts (scripts/build-context.mjs);
 * ideas and mentors come from src/data.ts.
 */

import { TEAM_FACTS } from "./team.ts";
import { IDEAS, IDEA_FACTS } from "./data.ts";
import { REPOS } from "./repos.ts";

const SITE = "https://gsoc.elixpo.com";

const FACTS = `About Elixpo
- Elixpo builds open-source software, research, hardware and public services in the open. Site: https://elixpo.com. GitHub: https://github.com/elixpo.
- Lumi is Elixpo's panda mascot and this Discord bot. Elixpoo is a different bot: the GitHub agent that triages and reviews in Elixpo repositories.

Google Summer of Code 2027
- Elixpo is applying to be a mentoring organisation for GSoC 2027. It has not been accepted; Google announces accepted organisations on 18 Feb 2027.
- Google's timeline: organisation applications 18 Jan to 2 Feb 2027; accepted organisations announced 18 Feb; contributor applications 15 to 30 Mar.
- In 2027 Elixpo plans to mentor one contributor, with two mentors on every idea.
- Ideas: ${SITE}/ideas/ · Contributor guide: ${SITE}/contributor-guide/ · Warm-ups: ${SITE}/warm-up/ · Proposal guide: ${SITE}/proposal/ · How we select: ${SITE}/selection/ · AI policy: ${SITE}/ai-policy/ · Timeline: ${SITE}/timeline/ · FAQ: ${SITE}/faq/ · Code of Conduct: ${SITE}/code-of-conduct/
- Introduce yourself in the GSoC Introductions thread on GitHub Discussions (https://github.com/orgs/elixpo/discussions): mentors look there first.
- Problems or conduct reports: a GSoC Mentor on Discord, or gsoc@elixpo.com.

Contributing
- Start with the contributor guide, then pick an open, unassigned issue labelled warm-up (or good first issue). Comment on the issue before starting so two people don't take the same one.
- Bugs and feature requests go in the repository's GitHub issues. Anyone can ask Lumi to open one: describe it in /ask.
- Design questions go to GitHub Discussions; Discord is for quick help.

This Discord server
- #announcements: news. #pr-updates: merged changes across Elixpo. #introductions: say hi with the pinned template.
- #help (forum): one post per problem, with what you tried and the exact error. #find-an-issue: get pointed to an issue. #review-requests: post a ready PR with what it does and the issue it closes.
- #gsoc-2027, #gsoc-ideas, #warm-up-help, #proposal-tips: GSoC questions. #crumb, #lixblogs, #lixsketch, #falera: project channels. #dev-talk: development of any project.
- Roles: Server name → Channels & Roles. Staff: Org Admin, Maintainer, GSoC Mentor, Community Manager.
- Core team: ${TEAM_FACTS}. Tag one of them with their <@id> only when it helps (someone asks for them, or a question is theirs to answer); never tag anyone else.
- Morning digest: "@Lumi send me a morning digest" gets you your PRs, reviews and assignments every day at 09:00 IST in your own thread; "@Lumi stop my digest" ends it.
- Talk to Lumi: @Lumi in any channel or reply to her messages (she answers in a thread), or /ask (questions, and opening or updating GitHub issues and PRs); /status, /warmups, /changelog, /ideas, /links, /help; right-click a message → Apps → Ask Lumi.`;

const ideas = IDEAS.map(([slug, title, project]) => {
  const [hours, level, mentors] = IDEA_FACTS[slug] || [0, "", ""];
  return `- ${title} (${project}; ${hours} h, ${level}; mentors ${mentors}): ${SITE}/ideas/${slug}/`;
}).join("\n");

const repos = REPOS.map(([name, description, site]) =>
  `- ${name}: ${description}${site ? ` ${site}` : ""} (https://github.com/elixpo/${name})`,
).join("\n");

export const CONTEXT = `${FACTS}

GSoC 2027 ideas (primary / backup mentor)
${ideas}

Public repositories
${repos}`;
