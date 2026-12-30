/**
 * The Elixpo core team in the Discord server: who they are on Discord and GitHub. Lumi uses this
 * to know who is asking, to look up "my" pull requests, and to tag the team (only them) when useful.
 */

export interface Member {
  name: string;
  github: string;
  discord: string; // username
  id: string; // Discord user id, for <@id> tags
}

export const TEAM: Member[] = [
  { name: "Ayushman", github: "Circuit-Overtime", discord: "elixpo", id: "738661669332320287" },
  { name: "Vivek", github: "ez-vivek", discord: "vivekintech", id: "1083410267607683153" },
  { name: "Divyanshu", github: "divyanshuj91", discord: "divyanshu_91", id: "1092811280794013837" },
  { name: "Souvik Das", github: "dasouvik122005", discord: "souvik1210_02919", id: "1316764765628137509" },
  { name: "Anwesha", github: "anwe-ch", discord: "sparkly_eyes", id: "1361415457554567330" },
];

/** Replies may ping the team when Lumi tags them, and nobody else. */
export const TEAM_PINGS = { parse: [] as string[], users: TEAM.map((m) => m.id) };

/** A team member by first name, full name, Discord username, GitHub username or Discord id. */
export function member(who: string): Member | undefined {
  const k = who.replace(/^@/, "").replace(/^<@!?(\d+)>$/, "$1").trim().toLowerCase();
  if (!k) return undefined;
  return TEAM.find((m) => [m.name, m.name.split(" ")[0], m.github, m.discord, m.id].some((v) => v.toLowerCase() === k));
}

/** The facts line for the system prompt. */
export const TEAM_FACTS = TEAM.map((m) => `${m.name} (Discord ${m.discord}, tag <@${m.id}>; GitHub ${m.github})`).join("; ");

/** Turns team names, usernames or broken <@username> tags into real Discord tags; anyone else stays plain text. */
export function fixTeamTags(text: string): string {
  return text.replace(/<@!?([^>\s]+)>/g, (raw, who) => {
    if (/^\d+$/.test(who)) return raw;
    const m = member(who);
    return m ? `<@${m.id}>` : `@${who}`;
  });
}
