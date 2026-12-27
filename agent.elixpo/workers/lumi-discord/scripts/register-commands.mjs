// Registers Lumi's slash commands in the Elixpo server (guild commands update instantly).
// Usage: DISCORD_BOT_TOKEN=... DISCORD_APPLICATION_ID=... node scripts/register-commands.mjs
// Optional: DISCORD_GUILD_ID (defaults to the Elixpo server). Reads no files and prints no secrets.

import { commands } from "../src/commands.ts";

const token = process.env.DISCORD_BOT_TOKEN;
const app = process.env.DISCORD_APPLICATION_ID;
const guild = process.env.DISCORD_GUILD_ID || "1582072918311960668";
if (!token || !app) {
  console.error("Set DISCORD_BOT_TOKEN and DISCORD_APPLICATION_ID.");
  process.exit(1);
}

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
