// The chat's `/` commands, under the names other coding agents use. A custom
// command of the same name wins, and an unknown name goes to Crumb as text.

/** Commands the extension runs itself. */
export const ACTIONS: Record<string, string> = {
  new: "Start a new chat",
  clear: "Start a new chat",
  resume: "Resume an earlier session",
  compact: "Summarise earlier turns to free context",
  context: "Show how much context is used",
  status: "Show the session, folder and settings",
  model: "Choose the model",
  effort: "Choose the reasoning effort",
  mode: "Choose the mode",
  plan: "Switch to plan mode",
  permissions: "Choose what runs without asking",
  tools: "Choose which tools stay on",
  agents: "Show sub-agents and running tasks",
  tasks: "Show the task list",
  memory: "Show this project's memory",
  mcp: "Attach a resource from an MCP server",
  screenshot: "Attach a screenshot of part of the screen",
  customize: "Open agents, skills, instructions and hooks",
  skills: "Open skills",
  hooks: "Open hooks",
  plugins: "Open plugins",
  rewind: "Show checkpoints",
  undo: "Undo Crumb's last edit",
  redo: "Bring back the last undone edit",
  copy: "Copy the last answer",
  export: "Open this chat as Markdown",
  settings: "Open Crumb settings",
  config: "Open Crumb settings",
  login: "Sign in",
  logout: "Sign out, in a terminal",
  doctor: "Check the setup, in a terminal",
  cost: "Show usage and cost, in a terminal",
  terminal: "Continue this session in the terminal",
  help: "List the commands",
};

interface Template {
  description: string;
  prompt: string;
  /** Takes the editor's selection when nothing is attached. */
  selection?: boolean;
}

/** Commands that send a prepared request; text after the name is added to it. */
export const PROMPTS: Record<string, Template> = {
  explain: { description: "Explain the selected code", prompt: "Explain how this code works.", selection: true },
  fix: { description: "Fix a problem", prompt: "Find the cause of the problem here and fix it.", selection: true },
  tests: { description: "Write tests", prompt: "Write tests for this code and run them.", selection: true },
  docs: { description: "Document the code", prompt: "Add concise documentation to this code.", selection: true },
  optimize: {
    description: "Improve performance",
    prompt: "Find the main performance cost here and improve it without changing behaviour.",
    selection: true,
  },
  review: {
    description: "Review the uncommitted changes",
    prompt: "Review the uncommitted changes. Report bugs and risks with file and line. Change nothing.",
  },
  "security-review": {
    description: "Review the changes for security problems",
    prompt: "Review the uncommitted changes for security vulnerabilities, with file and line. Change nothing.",
  },
  commit: {
    description: "Commit the changes",
    prompt: "Look at the uncommitted changes, write a short commit message for them and commit. Do not push.",
  },
  init: {
    description: "Write an AGENTS.md for this project",
    prompt: "Study this repository and create or update AGENTS.md with its build, test and style rules. Keep it short.",
  },
};

/** `/name rest`; a path such as `/usr/bin` is not a command. */
export function parseSlash(text: string): { name: string; args: string } | undefined {
  const match = /^\/([a-z]+(?:-[a-z]+)*)(?:\s+([\s\S]*))?$/.exec(text);
  return match ? { name: match[1], args: (match[2] ?? "").trim() } : undefined;
}

export function expandPrompt(name: string, args: string): string {
  const template = Object.hasOwn(PROMPTS, name) ? PROMPTS[name].prompt : "";
  return args ? `${template}\n\n${args}` : template;
}
