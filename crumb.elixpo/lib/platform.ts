export type Platform = 'linux' | 'macos' | 'windows'

export interface InstallMethod {
  id: string
  label: string
  command: string
  note: string
}

const SCRIPT = "curl --proto '=https' --tlsv1.2 -LsSf https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.sh | sh"
const POWERSHELL = 'irm https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.ps1 | iex'
const HOMEBREW = 'brew tap elixpo/crumb https://github.com/elixpo/crumb.elixpo && brew install elixpo/crumb/crumb'

export const PLATFORMS: Record<Platform, { label: string; methods: InstallMethod[] }> = {
  linux: {
    label: 'Linux',
    methods: [
      { id: 'script', label: 'Install script', command: SCRIPT, note: 'Installs the latest release for your user. Checks the SHA-256 checksum; no sudo needed.' },
      { id: 'apt', label: 'Debian · Ubuntu', command: 'sudo apt install crumb', note: 'Built by Debian from source. In Debian testing and unstable, and Ubuntu 27.04; can trail the latest release.' },
      { id: 'brew', label: 'Homebrew', command: HOMEBREW, note: 'For Homebrew on Linux.' },
    ],
  },
  macos: {
    label: 'macOS',
    methods: [
      { id: 'brew', label: 'Homebrew', command: HOMEBREW, note: 'Updates with the rest of your Homebrew packages.' },
      { id: 'script', label: 'Install script', command: SCRIPT, note: 'Installs the latest release for your user. Checks the SHA-256 checksum; no sudo needed.' },
    ],
  },
  windows: {
    label: 'Windows',
    methods: [
      { id: 'powershell', label: 'PowerShell', command: POWERSHELL, note: 'Installs the latest release for your user. Checks the SHA-256 checksum; no administrator needed.' },
      { id: 'scoop', label: 'Scoop', command: 'scoop bucket add elixpo https://github.com/elixpo/crumb.elixpo; scoop install elixpo/crumb', note: 'Updates with the rest of your Scoop packages.' },
    ],
  },
}

/** First things to type after installing. The same on every platform. */
export const FIRST_COMMANDS = [
  { command: 'crumb', what: 'Start Crumb in any folder. Your normal commands work right away.' },
  { command: '/auth login', what: 'Sign in so the agent can use Pollinations.' },
  { command: 'explain this project in two sentences', what: 'Ask in plain English; the agent reads the files it needs.' },
  { command: '/marketplace', what: 'Browse skills and tools to install.' },
] as const

/** Best guess from a User-Agent string; Linux is the fallback. */
export function platformFromUserAgent(userAgent: string | null | undefined): Platform {
  const agent = userAgent || ''
  if (/Windows/i.test(agent)) return 'windows'
  if (/Macintosh|Mac OS X/i.test(agent) && !/iPhone|iPad/i.test(agent)) return 'macos'
  return 'linux'
}
