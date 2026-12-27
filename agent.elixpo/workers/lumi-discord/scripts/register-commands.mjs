// Registers Lumi's slash commands in the Elixpo server (guild commands update instantly).
// Usage: DISCORD_BOT_TOKEN=... DISCORD_APPLICATION_ID=... node scripts/register-commands.mjs
// Optional: DISCORD_GUILD_ID (defaults to the Elixpo server). Reads no files and prints no secrets.

const token = process.env.DISCORD_BOT_TOKEN;
const app = process.env.DISCORD_APPLICATION_ID;
const guild = process.env.DISCORD_GUILD_ID || "1582072918311960668";
if (!token || !app) {
  console.error("Set DISCORD_BOT_TOKEN and DISCORD_APPLICATION_ID.");
  process.exit(1);
}

const projects = ["crumb", "lixblogs", "lixsketch", "falera", "accounts", "mails", "elixpo", "agent", "status", "gsoc"];
const choices = projects.map((p) => ({ name: p, value: p }));

const commands = [
  { name: "help", description: "What Lumi can do" },
  {
    name: "ask",
    description: "Ask Lumi anything, or ask her to open or update GitHub issues and PRs",
    options: [
      { type: 3, name: "question", description: "Say it all in one go: the question, or what to change and where", required: true, max_length: 3000 },
      { type: 5, name: "private", description: "Only you see the answer", required: false },
    ],
  },
  { type: 3, name: "Ask Lumi" }, // message command: right-click a message → Apps → Ask Lumi
  { name: "status", description: "Health of Elixpo services, from status.elixpo.com" },
  {
    name: "warmups",
    description: "Open, unassigned warm-up issues",
    options: [{ type: 3, name: "project", description: "Only this project", required: false, choices }],
  },
  {
    name: "changelog",
    description: "Recently merged pull requests in a project",
    options: [{ type: 3, name: "project", description: "Which project", required: true, choices }],
  },
  { name: "ideas", description: "Elixpo's GSoC 2027 project ideas" },
  { name: "links", description: "Elixpo's important links" },
];

const res = await fetch(`https://discord.com/api/v10/applications/${app}/guilds/${guild}/commands`, {
  method: "PUT",
  headers: { authorization: `Bot ${token}`, "content-type": "application/json" },
  body: JSON.stringify(commands),
});
const text = await res.text();
if (!res.ok) {
  console.error(`Discord answered ${res.status}: ${text.slice(0, 400)}`);
  process.exit(1);
}
console.log(`Registered ${JSON.parse(text).length} commands: ${commands.map((c) => (c.type === 3 ? `"${c.name}"` : "/" + c.name)).join(" ")}`);
