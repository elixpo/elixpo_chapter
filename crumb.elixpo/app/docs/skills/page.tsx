import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable, Step, Steps } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Skills', description: 'Install skills from the Crumb marketplace, turn them on, use the built-in skills, and write your own SKILL.md.', path: '/docs/skills', keywords: ['SKILL.md', 'marketplace', '/skills load', 'crumb skill install'] })

export default function SkillsDocsPage() {
  return <article>
    <p className="docs-eyebrow">Extending Crumb</p>
    <h1>Skills</h1>
    <p className="docs-lede">A skill is a written set of instructions for one kind of job. When the job comes up, the agent follows the skill: what to look at, which steps to take, when to stop and ask.</p>
    <div className="page-intro"><p>Skills are recipes. They are plain text, so anyone can read exactly what one tells the agent to do, and anyone can write one.</p></div>

    <h2 id="install">Install from the marketplace</h2>
    <Steps>
      <Step title="Browse"><Code>{'/marketplace'}</Code></Step>
      <Step title="Install"><p>Files are checked against the catalog, and nothing is turned on yet.</p><Code>{'/marketplace install crumb/code-review'}</Code></Step>
      <Step title="Turn it on"><p>Read what the skill does, then enable it:</p><Code>{'/skills load code-review'}</Code></Step>
    </Steps>
    <p>Add <code>--scope user</code> to install for every project instead of just this one. Project installs go to <code>.crumb/marketplace</code>, user installs to <code>~/.crumb/marketplace</code>.</p>

    <h2 id="built-in">Built-in skills</h2>
    <p>These come with Crumb and need no install:</p>
    <OptionTable rows={[
      [<code key="1">failure-autopsy</code>, 'Work out why something failed before changing anything.'],
      [<code key="2">test-repair</code>, 'Fix failing tests without weakening assertions or hiding real bugs.'],
      [<code key="3">safe-refactor</code>, 'Restructure code without changing behaviour.'],
      [<code key="4">security-review</code>, 'Look for security problems in a change.'],
      [<code key="5">plan-execute</code>, 'Plan a larger job, then carry it out step by step.'],
      [<code key="6">web-research</code>, 'Check current, unfamiliar or uncertain facts on the web.'],
      [<code key="7">github-workflow</code>, 'Work with GitHub issues, pull requests and reviews.'],
      [<code key="8">skill-authoring</code>, 'Help you write a new skill.'],
    ]} />

    <h2 id="commands">Commands</h2>
    <OptionTable head={['Command', 'What it does']} rows={[
      [<code key="1">/skill search [text]</code>, 'Find skills in the marketplace.'],
      [<code key="2">/skill inspect &lt;publisher/name&gt;</code>, 'See what a skill contains before installing.'],
      [<code key="3">/skill run &lt;publisher/name&gt; -- &lt;task&gt;</code>, 'Run one task with a skill.'],
      [<code key="4">/skill update | rollback | remove</code>, 'Update, go back to an earlier version, or uninstall.'],
      [<code key="7">/skills</code>, 'List every skill the agent can load, with its source.'],
      [<code key="8">/skills show &lt;name&gt;</code>, 'Print a skill.'],
      [<code key="5">/skills load | unload &lt;id&gt;</code>, 'Turn a skill on or off.'],
      [<code key="6">/skills add &lt;id&gt; &lt;path&gt;</code>, 'Register a skill file from disk (off until loaded).'],
    ]} />
    <p>The same operations are available from your shell as <code>crumb skill &lt;operation&gt;</code>.</p>

    <h2 id="write">Write your own</h2>
    <p>A skill is a <code>SKILL.md</code> file: a short header, then instructions in plain Markdown.</p>
    <Code title=".crumb/skills/release-notes/SKILL.md">{`---
name: release-notes
description: Draft release notes from the commits since the last tag.
---

1. Find the last release tag with git.
2. Read the commits since that tag.
3. Group them into Added, Changed and Fixed.
4. Show the draft and ask before writing CHANGELOG.md.`}</Code>
    <p>Save it in <code>.crumb/skills/&lt;name&gt;/</code> for this project or <code>~/.crumb/skills/&lt;name&gt;/</code> for every project. Crumb finds it on its own: the agent sees its name and description and loads it when it fits. Name it with <code>@skill:release-notes</code> to use it straight away.</p>
    <p>The <Link href="/docs/reference/skill-format">skill format</Link> lists every field, the size limits and where a downloaded skill goes. <Link href="/docs/write-a-skill">Write a skill</Link> walks through writing one and sending it to Crumb.</p>
    <Callout type="tip">The built-in <code>skill-authoring</code> skill can draft one with you. Every skill and plugin is listed on the <Link href="/skills">skills page</Link>.</Callout>
  </article>
}
