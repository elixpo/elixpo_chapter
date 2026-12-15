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
      { href: '/docs/mcp', title: 'MCP servers', description: 'Give the agent tools through the Model Context Protocol.', keywords: 'plugins tools mcp server', art: 'tools' },
      { href: '/docs/hooks', title: 'Hooks', description: 'Run your own commands when the agent edits files.', keywords: 'post edit check lint format', art: 'checklist' },
    ],
  },
  {
    title: 'Automation and editors',
    pages: [
      { href: '/docs/exec', title: 'Headless mode', description: 'Run one agent request from scripts and CI with crumb exec.', keywords: 'ci json stream automation script exec', art: 'terminal' },
      { href: '/docs/editors', title: 'Editor integration', description: 'Use Crumb as the coding agent in Zed and other ACP editors.', keywords: 'zed acp agent client protocol ide', art: 'tools' },
    ],
  },
  {
    title: 'Accounts',
    pages: [
      { href: '/docs/authentication', title: 'Signing in', description: 'The website, your terminal and Pollinations: three separate sign-ins.', keywords: 'login auth device', art: 'key' },
      { href: '/docs/pollinations', title: 'Connect Pollinations', description: 'Give the agent its AI models without copying a key.', keywords: 'models provider oauth', art: 'plug' },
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
