/**
 * The documentation map. The sidebar, breadcrumbs, search, the
 * previous/next cards and the overview page all read from this list, so a
 * new guide only needs an entry here and a page under app/docs.
 */
export type DocsArt = 'terminal' | 'checklist' | 'recipe' | 'tools' | 'plug' | 'people' | 'shield' | 'key' | 'book'

export interface DocsPage {
  href: string
  title: string
  description: string
  /** Extra words people might search for. */
  keywords?: string
  art: DocsArt
}

export interface DocsGroup {
  title: string
  pages: DocsPage[]
}

export const DOCS_GROUPS: DocsGroup[] = [
  {
    title: 'Getting started',
    pages: [
      { href: '/docs', title: 'Overview', description: 'What Crumb is and where to start.', art: 'book' },
      { href: '/docs/getting-started', title: 'Quickstart', description: 'Install Crumb and run your first request in five minutes.', keywords: 'first steps begin tutorial', art: 'terminal' },
      { href: '/docs/installation', title: 'Installation', description: 'Every way to install, update and remove Crumb.', keywords: 'homebrew scoop apt debian ubuntu windows macos linux update uninstall', art: 'tools' },
    ],
  },
  {
    title: 'Using Crumb',
    pages: [
      { href: '/docs/cli', title: 'Commands and questions', description: 'How Crumb tells a command from a request, and how to give it context with @.', keywords: 'shell bash zsh powershell routing context @ file', art: 'checklist' },
      { href: '/docs/slash-commands', title: 'Slash commands', description: 'Every / command available inside Crumb.', keywords: 'help mode model skills marketplace agents', art: 'terminal' },
      { href: '/docs/shortcuts', title: 'Keyboard shortcuts', description: 'Editing, history, queueing and stopping.', keywords: 'keys ctrl enter esc', art: 'terminal' },
      { href: '/docs/permissions', title: 'Approvals and permissions', description: 'Choose what the agent may do without asking.', keywords: 'approve always-ask sensitive-only full-access mode', art: 'shield' },
      { href: '/docs/sessions', title: 'Sessions', description: 'Pick up where you left off.', keywords: 'resume history save', art: 'book' },
    ],
  },
  {
    title: 'Extending Crumb',
    pages: [
      { href: '/docs/skills', title: 'Skills', description: 'Teach the agent a way of working, from the marketplace or your own.', keywords: 'marketplace skill.md instructions', art: 'recipe' },
      { href: '/docs/write-a-skill', title: 'Write a skill', description: 'Write a SKILL.md, try it, and share it with everyone.', keywords: 'author create contribute submit skill-request pull request', art: 'recipe' },
      { href: '/docs/mcp', title: 'MCP servers', description: 'Give the agent tools through the Model Context Protocol.', keywords: 'plugins tools mcp server', art: 'tools' },
      { href: '/docs/hooks', title: 'Hooks', description: 'Run your own commands when the agent edits files.', keywords: 'post edit check lint format', art: 'checklist' },
    ],
  },
  {
    title: 'Automation and editors',
    pages: [
      { href: '/docs/exec', title: 'Headless mode', description: 'Run one agent request from scripts and CI with crumb exec.', keywords: 'ci json stream automation script exec', art: 'terminal' },
      { href: '/docs/github-action', title: 'GitHub Action', description: 'Answer issue and pull request comments that mention @crumb.', keywords: 'github actions workflow issue pull request comment ci', art: 'plug' },
      { href: '/docs/research-loop', title: 'Research loops', description: 'Leave the agent running experiments overnight, keeping only changes that improve a metric.', keywords: 'autoresearch karpathy experiment benchmark overnight unattended metric', art: 'checklist' },
      { href: '/docs/editors', title: 'Editor integration', description: 'Use Crumb as the coding agent in Zed, JetBrains, Neovim and Emacs.', keywords: 'zed jetbrains intellij neovim emacs acp agent client protocol ide', art: 'tools' },
      { href: '/docs/other-agents', title: 'Use Crumb with other agents', description: 'Find the coding agents on your machine and get ready-to-paste Crumb setup for each.', keywords: 'claude code codex gemini opencode cursor aider zed detect connectors memory harness', art: 'plug' },
    ],
  },
  {
    title: 'Accounts',
    pages: [
      { href: '/docs/authentication', title: 'Signing in', description: 'The website, your terminal and Pollinations: three separate sign-ins.', keywords: 'login auth device', art: 'key' },
      { href: '/docs/pollinations', title: 'Connect Pollinations', description: 'Give the agent its AI models without copying a key.', keywords: 'models provider oauth', art: 'plug' },
      { href: '/docs/chat-elixpo', title: 'Use your chat.elixpo plan', description: 'Sign in to chat.elixpo, use its models and credits, and continue its sessions here.', keywords: 'chat elixpo plan credits teleport device login models sessions', art: 'key' },
      { href: '/docs/local-models', title: 'Local models', description: 'Run the agent on Ollama, LM Studio, llama.cpp or vLLM on your own machine.', keywords: 'ollama lm studio llama.cpp llama-server vllm offline local model num_ctx context tools', art: 'plug' },
      { href: '/docs/discord', title: 'Discord', description: 'Set up your own bot and post to your server by asking Crumb.', keywords: 'discord bot server link relay post message', art: 'people' },
    ],
  },
  {
    title: 'Security',
    pages: [
      { href: '/docs/security', title: 'Security model', description: 'The rules that keep the agent from doing more than you allowed.', keywords: 'safety secrets', art: 'shield' },
      { href: '/docs/sandbox', title: 'Sandbox', description: 'How agent commands are confined on Linux.', keywords: 'landlock write paths', art: 'shield' },
    ],
  },
  {
    title: 'Reference',
    pages: [
      { href: '/docs/reference/cli', title: 'CLI reference', description: 'Every crumb subcommand and flag.', keywords: 'flags arguments usage', art: 'book' },
      { href: '/docs/configuration', title: 'Configuration', description: 'Project and user settings in .crumb/agent.json.', keywords: 'agent.json settings config', art: 'tools' },
      { href: '/docs/reference/skill-format', title: 'Skill format', description: 'Version 1 of the SKILL.md contract shared with chat.elixpo.', keywords: 'skill.md front matter name description zip chat.elixpo limits', art: 'book' },
      { href: '/docs/reference/environment', title: 'Environment variables', description: 'Every CRUMB_* variable and what it does.', keywords: 'env CRUMB_INLINE CRUMB_PLAIN', art: 'book' },
      { href: '/docs/troubleshooting', title: 'Troubleshooting', description: 'Fixes for the problems people hit most.', keywords: 'error help doctor problem', art: 'checklist' },
    ],
  },
]

export const DOCS_PAGES: Array<DocsPage & { group: string }> = DOCS_GROUPS.flatMap(group => group.pages.map(page => ({ ...page, group: group.title })))

export function docsPage(href: string) {
  return DOCS_PAGES.find(page => page.href === href)
}

/** Source file of a docs page, for "Edit this page on GitHub". */
export function docsSourcePath(href: string) {
  const slug = href.replace(/^\/docs\/?/, '')
  return `crumb.elixpo/app/docs/${slug ? `${slug}/` : ''}page.tsx`
}
