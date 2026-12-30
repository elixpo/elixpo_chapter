const projects = ["crumb", "lixblogs", "lixsketch", "falera", "accounts", "mails", "elixpo", "agent", "status", "gsoc"];
const choices = projects.map((p) => ({ name: p, value: p }));

export const commands = [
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
