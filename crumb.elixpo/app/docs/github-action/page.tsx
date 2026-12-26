import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable, Step, Steps } from '../DocsKit'

export const metadata = pageMetadata({ title: 'GitHub Action', description: 'Answer issue and pull request comments that mention @crumb, with a read-only agent by default.', path: '/docs/github-action', keywords: ['github action', 'issue comment', 'pull request', 'ci agent', '@crumb'] })

const WORKFLOW = `name: Crumb
on:
  issue_comment:
    types: [created]
  pull_request_review_comment:
    types: [created]
  issues:
    types: [labeled]
permissions: {}
jobs:
  crumb:
    if: >-
      (github.event_name == 'issues' && github.event.label.name == 'crumb') ||
      (github.event_name != 'issues' &&
      contains(github.event.comment.body, '@crumb') &&
      contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association))
    runs-on: ubuntu-latest
    timeout-minutes: 20
    permissions:
      contents: read
      issues: write
      pull-requests: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: elixpo/crumb.elixpo/integrations/github-action@<sha>
        with:
          pollinations-api-key: \${{ secrets.POLLINATIONS_API_KEY }}
          trigger-label: crumb`

export default function GitHubActionPage() {
  return <article>
    <p className="docs-eyebrow">Automation and editors</p>
    <h1>GitHub Action</h1>
    <p className="docs-lede">Mention <code>@crumb</code> in an issue or pull request comment and Crumb answers on the thread. It reads the code by default. Edits are opt-in and arrive as a draft pull request.</p>
    <div className="page-intro"><p>The Action installs a verified Crumb release on the runner, runs one <Link href="/docs/exec">headless</Link> turn on the comment and posts the answer.</p></div>

    <h2 id="setup">Set it up</h2>
    <Steps>
      <Step title="Add the key">Add your Pollinations API key as a repository secret named <code>POLLINATIONS_API_KEY</code>.</Step>
      <Step title="Add the workflow">Save the workflow below as <code>.github/workflows/crumb.yml</code>, and pin the Action to a commit SHA of <code>elixpo/crumb.elixpo</code>.</Step>
      <Step title="Ask">Comment <code>@crumb why does the login test fail on Windows?</code>. Crumb reacts with 👀, then posts its answer with a link to the run.</Step>
    </Steps>
    <Code title=".github/workflows/crumb.yml">{WORKFLOW}</Code>

    <h2 id="inputs">Inputs</h2>
    <OptionTable head={['Input', 'What it does', 'Default']} rows={[
      [<code key="1">pollinations-api-key</code>, 'The model key, from a repository secret.', 'none'],
      [<code key="2">trigger-phrase</code>, 'Text a comment must contain. Case is ignored.', <code key="d">@crumb</code>],
      [<code key="3">trigger-label</code>, 'Adding this label to an issue also starts Crumb.', 'off'],
      [<code key="4">allowed-associations</code>, 'Whose comments may start Crumb.', <code key="d">OWNER,MEMBER,COLLABORATOR</code>],
      [<code key="5">approvals</code>, <><code>always-ask</code> or <code>sensitive-only</code>. <code>full-access</code> is refused.</>, <code key="d">always-ask</code>],
      [<code key="6">allow-edits</code>, 'Let Crumb edit files and open a draft pull request.', <code key="d">false</code>],
      [<code key="7">model</code>, <><code>&lt;provider&gt;/&lt;model&gt;</code> for this run.</>, 'Crumb\'s default'],
      [<code key="8">max-steps</code>, 'Upper limit on model steps. Needs v2.5.0 or newer.', '60'],
      [<code key="9">crumb-version</code>, <>Release tag to install, or <code>latest</code> for the newest published release. Pin a tag, such as <code>v2.6.0</code>, for reproducible runs.</>, <code key="d">latest</code>],
      [<code key="10">dry-run</code>, 'Check the trigger and install Crumb without calling the model or posting.', <code key="d">false</code>],
    ]} />

    <h2 id="security">Security model</h2>
    <ul>
      <li><strong>Trusted commenters only.</strong> Comments from anyone outside <code>allowed-associations</code>, from bots, and Crumb&apos;s own replies are ignored.</li>
      <li><strong>Comment text never reaches a shell.</strong> The Action reads comments from the event payload into a file and passes them to <code>crumb exec</code> as one argument. Never write <code>{'${{ github.event.comment.body }}'}</code> inside a <code>run:</code> script in your own steps.</li>
      <li><strong>The key stays secret.</strong> It comes from a repository secret, is masked, and reaches Crumb only through the environment. Commands the agent runs don&apos;t get credential variables, and the GitHub token is not passed to Crumb.</li>
      <li><strong>Read-only by default.</strong> With <code>always-ask</code> nobody can approve anything in CI, so Crumb can read and answer but not write files or run commands.</li>
      <li><strong>Fork code is only read.</strong> On pull requests from forks the Action forces read-only mode and turns edits off. Don&apos;t combine <code>pull_request_target</code> with a checkout of the pull request head.</li>
      <li><strong>Minimal permissions.</strong> <code>contents: read</code> plus write access to issues and pull requests for the reply. Add <code>contents: write</code> only with <code>allow-edits</code>.</li>
    </ul>
    <Callout type="warning">With <code>allow-edits: true</code> the Action switches to <code>sensitive-only</code>, commits Crumb&apos;s changes to a <code>crumb/</code> branch and opens a draft pull request. Turn on &ldquo;Allow GitHub Actions to create and approve pull requests&rdquo; in the repository settings, and review every change before you merge it.</Callout>

    <p>The full guide, including how to test the Action in a fork, is in <a href="https://github.com/elixpo/crumb.elixpo/blob/main/docs/guides/github-action.md">docs/guides/github-action.md</a>.</p>
  </article>
}
