import { PlainWords } from '@/app/components/Story'
import { pageMetadata } from '@/lib/seo'
import { Callout, Code, Step, Steps } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Editor integration', description: 'Use Crumb as the coding agent inside Zed and other editors that support the Agent Client Protocol.', path: '/docs/editors', keywords: ['Zed', 'ACP', 'Agent Client Protocol', 'editor agent'] })

export default function EditorsPage() {
  return <article>
    <p className="docs-eyebrow">Automation and editors</p>
    <h1>Editor integration</h1>
    <p className="docs-lede"><code>crumb acp</code> runs Crumb as an <a href="https://agentclientprotocol.com" target="_blank" rel="noreferrer">Agent Client Protocol</a> agent, so editors such as Zed can use it as their coding agent.</p>
    <PlainWords><p>Instead of switching to a terminal, you chat with Crumb in your editor&apos;s side panel. It&apos;s the same agent, with the same approvals and project settings.</p></PlainWords>

    <h2 id="zed">Set up Zed</h2>
    <Steps>
      <Step title="Install Crumb"><p>Make sure <code>crumb --version</code> works in a terminal.</p></Step>
      <Step title="Add Crumb to Zed's settings"><p>Open Zed&apos;s <code>settings.json</code> and add:</p>
        <Code title="settings.json">{`{
  "agent_servers": {
    "Crumb": {
      "type": "custom",
      "command": "crumb",
      "args": ["acp"],
      "env": {}
    }
  }
}`}</Code></Step>
      <Step title="Start a thread"><p>Open the agent panel and choose <strong>Crumb</strong>.</p></Step>
    </Steps>

    <h2 id="what-works">What you get</h2>
    <ul>
      <li>Crumb&apos;s text, reasoning and tool calls, with their output, stream into the editor.</li>
      <li>Approvals appear as the editor&apos;s permission prompts.</li>
      <li>Sessions can be listed and resumed.</li>
    </ul>

    <h2 id="approvals">Override approvals</h2>
    <p>Add <code>--approvals</code> to <code>args</code> to override the project&apos;s approval mode:</p>
    <Code>{'"args": ["acp", "--approvals", "sensitive-only"]'}</Code>

    <Callout type="note" title="Not supported yet">Crumb speaks ACP version 1. Image and audio prompts, and MCP servers offered by the editor, are not supported yet.</Callout>
  </article>
}
