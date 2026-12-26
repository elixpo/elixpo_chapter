import Link from 'next/link'
import { CONTRIBUTING_URL, NEW_SKILL_ISSUE_URL, REPO, SKILL_ISSUES_URL, SKILL_REQUEST_LABEL } from '@/lib/catalog'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, Step, Steps } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Write a skill', description: 'Write a SKILL.md, try it in your own project, and send it to Crumb so everyone can use it.', path: '/docs/write-a-skill', keywords: ['write a skill', 'SKILL.md', 'contribute', 'skill-request', 'marketplace'] })

export default function WriteASkillPage() {
  return <article>
    <p className="docs-eyebrow">Extending Crumb</p>
    <h1>Write a skill</h1>
    <p className="docs-lede">A skill is one Markdown file that tells the agent how to do one job. You can write one in ten minutes, try it in your own project, and then share it.</p>
    <p>Every rule here comes from the <Link href="/docs/reference/skill-format">skill format</Link> (version 1), which Crumb and chat.elixpo share. A skill written to it works in both.</p>

    <h2 id="write">Write it</h2>
    <Steps>
      <Step title="Pick one job">
        <p>A good skill does one thing you repeat: review a migration, draft release notes, triage a failing build. Name it in lowercase with dashes, such as <code>release-notes</code>.</p>
      </Step>
      <Step title="Create the folder">
        <Code title="In your project">{'mkdir -p .crumb/skills/release-notes'}</Code>
      </Step>
      <Step title="Write SKILL.md">
        <p>Front matter with <code>name</code> and <code>description</code>, then the steps in plain Markdown. Say when to stop and ask.</p>
        <Code title=".crumb/skills/release-notes/SKILL.md">{`---
name: release-notes
description: Draft release notes from the commits since the last tag. Use when the user asks for release notes or a changelog entry.
license: MIT
---

1. Find the last release tag with \`git describe --tags --abbrev=0\`.
2. Read the commits since that tag.
3. Group them under Added, Changed and Fixed.
4. Show the draft and ask before writing CHANGELOG.md.`}</Code>
      </Step>
    </Steps>
    <Callout type="tip">The built-in <code>skill-authoring</code> skill can draft one with you: ask Crumb to &ldquo;write a skill that&hellip;&rdquo;.</Callout>

    <h2 id="rules">Keep it safe and small</h2>
    <ul>
      <li>Keep <code>SKILL.md</code> under 64 KiB. Put long reference material in a <code>references/</code> folder next to it.</li>
      <li>Don&apos;t ask for permissions in the text, and don&apos;t rely on fields like <code>allowed-tools</code>. A skill never grants a permission; every action still asks the person.</li>
      <li>No credentials, private logs or personal data. The whole file is sent to the model.</li>
      <li>If you adapt someone else&apos;s skill, keep their licence and say where it came from at the top of the file.</li>
    </ul>

    <h2 id="try">Try it</h2>
    <p>With the folder in <code>.crumb/skills/</code>, check that Crumb found it, then call it by name:</p>
    <Code>{'/skills\n/skills show release-notes\n@skill:release-notes draft notes for the next release'}</Code>
    <p>The agent also sees the skill&apos;s name and description in every turn and loads it on its own when a request fits. Crumb only reads the whole file in a turn that uses it.</p>

    <h2 id="share">Share it</h2>
    <p>Send your skill to <a href={REPO} target="_blank" rel="noreferrer">Crumb&apos;s repository</a> as a pull request. There are two places it can go:</p>
    <ul>
      <li><strong>Community skills</strong> in <code>skills/community/&lt;name&gt;/SKILL.md</code>. These ship inside Crumb. Add your folder with a <code>license</code> in the front matter; a maintainer adds it to the built-in list in <code>crates/crumb-cli/src/bundled_skills.rs</code>.</li>
      <li><strong>Marketplace packages</strong> in <code>marketplace/packages/&lt;package&gt;/skills/&lt;name&gt;/SKILL.md</code>. These are installed on request with <code>crumb skill install</code>. Each release is listed in <code>marketplace/catalog.json</code> with its version, licence, capabilities, and the size and SHA-256 of every file. Follow <a href={`${REPO}/blob/main/marketplace/README.md`} target="_blank" rel="noreferrer"><code>marketplace/README.md</code></a> and run <code>cargo test -p crumb-marketplace</code>.</li>
    </ul>
    <p>Not sure which? Open the pull request with the folder under <code>skills/community/</code> and say so; maintainers will help place it. Read the <a href={CONTRIBUTING_URL} target="_blank" rel="noreferrer">contributing guide</a> first.</p>
    <p>After a skill is merged, the <Link href="/skills">skills page</Link> lists it. The page is built from the repository by <code>.github/scripts/build-catalog-index.mjs</code>; run it with Node if your pull request adds or changes a skill.</p>
    <Code>{'node .github/scripts/build-catalog-index.mjs'}</Code>

    <h2 id="request">Or ask for one</h2>
    <p>You don&apos;t need to write the skill yourself. <a href={NEW_SKILL_ISSUE_URL} target="_blank" rel="noreferrer">Describe the job</a>, with two or three example requests and what the agent must never do. Requests carry the <a href={SKILL_ISSUES_URL} target="_blank" rel="noreferrer"><code>{SKILL_REQUEST_LABEL}</code></a> label; pick one up if you want to write a skill someone already asked for.</p>
  </article>
}
