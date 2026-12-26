import Link from 'next/link'
import { LATEST_VERSION } from '@/lib/release'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Installation', description: 'Install Crumb on Linux, macOS or Windows with the install script, Homebrew, Scoop or apt, and update or remove it.', path: '/docs/installation', keywords: ['install Crumb', 'Homebrew', 'Scoop', 'apt', 'uninstall'] })

export default function InstallationPage() {
  return <article>
    <p className="docs-eyebrow">Getting started</p>
    <h1>Installation</h1>
    <p className="docs-lede">Crumb is a single program called <code>crumb</code>. Pick whichever install method you already use; they all give you the same program.</p>
    <div className="page-intro"><p>If you&apos;re unsure, use the install script for your system below. It needs no administrator rights and puts Crumb in your user folder.</p></div>

    <h2 id="requirements">Requirements</h2>
    <ul>
      <li><strong>Linux:</strong> x86_64 or ARM64, with glibc 2.31 or newer (Ubuntu 20.04, Debian 11, RHEL 9 and later).</li>
      <li><strong>macOS:</strong> Intel or Apple silicon.</li>
      <li><strong>Windows:</strong> PowerShell. Use Windows Terminal for the best display.</li>
    </ul>

    <h2 id="install-script">Install script (recommended)</h2>
    <Code title="macOS and Linux">{"curl --proto '=https' --tlsv1.2 -LsSf https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.sh | sh"}</Code>
    <Code title="Windows PowerShell">{'irm https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.ps1 | iex'}</Code>
    <p>The script downloads the latest release for your system, checks its SHA-256 checksum, and installs it for your user only. On Windows it also adds the install folder to your user <code>PATH</code>.</p>
    <OptionTable head={['Variable', 'What it changes', 'Default']} rows={[
      [<code key="v">CRUMB_VERSION</code>, `Install a specific release, such as v${LATEST_VERSION}.`, 'latest'],
      [<code key="d">CRUMB_INSTALL_DIR</code>, 'Where to put the crumb program.', <span key="dd"><code>~/.local/bin</code>; Windows: <code>%LOCALAPPDATA%\Programs\Crumb\bin</code></span>],
    ]} />
    <Code title="Pin a version">{`curl --proto '=https' --tlsv1.2 -LsSf https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.sh | CRUMB_VERSION=v${LATEST_VERSION} sh`}</Code>

    <h2 id="package-managers">Package managers</h2>
    <h3 id="homebrew">Homebrew (macOS and Linux)</h3>
    <Code>{'brew tap elixpo/crumb https://github.com/elixpo/crumb.elixpo\nbrew install elixpo/crumb/crumb'}</Code>
    <h3 id="scoop">Scoop (Windows)</h3>
    <Code>{'scoop bucket add elixpo https://github.com/elixpo/crumb.elixpo\nscoop install elixpo/crumb'}</Code>
    <h3 id="apt">Debian and Ubuntu</h3>
    <Code>{'sudo apt install crumb'}</Code>
    <Callout type="note">The Debian package is built by Debian from source and is in Debian testing and unstable and Ubuntu 27.04. It can trail the newest release by a version or two.</Callout>

    <h2 id="verify">Check that it works</h2>
    <Code>{'crumb --version'}</Code>
    <p>If your shell says <code>command not found</code>, open a new terminal so it picks up the updated <code>PATH</code>, or add <code>~/.local/bin</code> to your <code>PATH</code>.</p>

    <h2 id="update">Update</h2>
    <OptionTable head={['Installed with', 'Update with']} rows={[
      ['Install script', 'Run the same install command again.'],
      ['Homebrew', <code key="b">brew upgrade elixpo/crumb/crumb</code>],
      ['Scoop', <code key="s">scoop update crumb</code>],
      ['apt', <code key="a">sudo apt update && sudo apt upgrade</code>],
    ]} />

    <h2 id="uninstall">Uninstall</h2>
    <OptionTable head={['Installed with', 'Remove with']} rows={[
      ['Install script (macOS, Linux)', <code key="r">rm ~/.local/bin/crumb</code>],
      ['Install script (Windows)', 'Delete %LOCALAPPDATA%\\Programs\\Crumb'],
      ['Homebrew', <code key="b">brew uninstall crumb</code>],
      ['Scoop', <code key="s">scoop uninstall crumb</code>],
      ['apt', <code key="a">sudo apt remove crumb</code>],
    ]} />
    <p>Project settings in <code>.crumb/</code> folders stay where they are; delete them if you no longer want them.</p>

    <h2 id="next">Next</h2>
    <p>Start Crumb and try your first request in the <Link href="/docs/getting-started">Quickstart</Link>.</p>
  </article>
}
