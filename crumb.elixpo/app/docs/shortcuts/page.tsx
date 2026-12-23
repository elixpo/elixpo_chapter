import { pageMetadata } from '@/lib/seo'
import { Callout, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Keyboard shortcuts', description: 'Crumb keyboard shortcuts for editing, history, steering a running request, approvals and pickers.', path: '/docs/shortcuts', keywords: ['Crumb shortcuts', 'Shift+Enter', 'Ctrl+C', 'Ctrl+Enter queue'] })

const K = ({ children }: { children: string }) => <>{children.split(' + ').map((key, index) => <span key={key}>{index > 0 && ' + '}<kbd>{key}</kbd></span>)}</>

export default function ShortcutsPage() {
  return <article>
    <p className="docs-eyebrow">Using Crumb</p>
    <h1>Keyboard shortcuts</h1>
    <p className="docs-lede">The shortcuts Crumb adds on top of your terminal. Programs you run, such as editors and pagers, keep their own keys.</p>

    <h2 id="typing">While typing</h2>
    <OptionTable head={['Keys', 'Action']} rows={[
      [<K key="1">Enter</K>, 'Run the command or send the request.'],
      [<span key="2"><K>Shift + Enter</K> or <K>Alt + Enter</K></span>, 'New line.'],
      [<K key="3">Ctrl + J</K>, 'New line, for terminals that send Shift+Enter as Enter.'],
      [<K key="4">Tab</K>, <>Open suggestions for <code>/</code> commands and <code>@</code> context.</>],
      [<K key="5">Ctrl + R</K>, 'Search your history.'],
      [<K key="6">Ctrl + G</K>, <>Edit the current text in <code>$VISUAL</code> or <code>$EDITOR</code>.</>],
      [<K key="7">Ctrl + V</K>, 'Attach what is on the clipboard.'],
      [<span key="8"><K>Alt + P</K> / <K>Alt + X</K></span>, 'Preview or remove an attachment.'],
      [<span key="9"><K>PgUp</K> / <K>PgDn</K></span>, 'Scroll the conversation half a screen. The mouse wheel scrolls too.'],
      [<span key="11"><K>Ctrl + Home</K> / <K>Ctrl + End</K></span>, 'Jump to the oldest or the latest output. Clicking “↓ new below” also jumps to the latest.'],
      [<K key="12">Ctrl + O</K>, 'Expand or collapse the latest tool output. Click a tool output row to toggle that one.'],
      [<K key="14">Ctrl + F</K>, 'Search the fullscreen transcript (Enter to navigate, Enter/n next, N previous, / edit, Esc close).'],
      [<K key="13">F9</K>, "Select text: the terminal takes the mouse so you can select and copy. Press F9 again to scroll with the wheel."],
      [<K key="10">Ctrl + C</K>, 'Clear what you typed.'],
    ]} />

    <h2 id="running">While the agent is working</h2>
    <p>You can keep typing while a request runs. What you type is a follow-up:</p>
    <OptionTable head={['Keys', 'Action']} rows={[
      [<K key="1">Enter</K>, 'Steer: send the follow-up now, and the agent takes it into account.'],
      [<K key="2">Ctrl + Enter</K>, 'Queue: send the follow-up after the current request finishes.'],
      [<K key="3">Ctrl + U</K>, 'Clear the follow-up.'],
      [<span key="7"><K>Shift + Enter</K> or <K>Ctrl + J</K></span>, 'New line in the follow-up. Pasted text keeps its lines too.'],
      [<span key="8"><K>←</K> / <K>→</K> / <K>Ctrl + W</K> / <K>↑</K></span>, 'Move and edit in the follow-up as at the prompt; Up brings back an earlier follow-up.'],
      [<span key="4"><K>Esc</K> or <K>Ctrl + C</K></span>, 'Cancel the request, its tools and any command running underneath. Press it again to get the prompt back at once. With a follow-up typed, Esc clears it first.'],
      [<span key="6"><K>PgUp</K> / <K>PgDn</K> / <K>Ctrl + O</K> / <K>F9</K></span>, 'Scroll the conversation, expand tool output and select text, as while typing.'],
      [<K key="5">Ctrl + B</K>, 'Detach a request to another Crumb instance into the background.'],
    ]} />

    <h2 id="approvals">Approval prompts</h2>
    <OptionTable head={['Key', 'Answer']} rows={[
      [<span key="1"><K>Enter</K> or <K>y</K></span>, 'Allow this once.'],
      [<K key="2">a</K>, <>Always allow this tool. Saved for this project in <code>.crumb/agent.json</code>.</>],
      [<K key="3">s</K>, <>Switch to sensitive-only: ask only for sensitive actions from now on. Saved for this project.</>],
      [<K key="4">f</K>, <>Switch to full access: stop asking. Saved for this project.</>],
      [<span key="5"><K>n</K>, <K>Esc</K> or <K>Ctrl + C</K></span>, 'Deny.'],
      [<span key="6"><K>PgUp</K> / <K>PgDn</K> / wheel</span>, 'Scroll the conversation to check what the agent did; the prompt waits for your answer.'],
    ]} />

    <h2 id="pickers">Pickers</h2>
    <OptionTable head={['Keys', 'Action']} rows={[
      [<span key="1"><K>↑</K> / <K>↓</K></span>, 'Move.'],
      [<K key="2">Enter</K>, 'Open or resume the selected item.'],
      [<span key="3"><K>r</K> / <K>a</K></span>, 'In the session picker: rename, or archive and restore.'],
      [<span key="5"><K>l</K> / <K>o</K> / <K>e</K> / <K>x</K></span>, <>In the <code>/mcp</code> panel: sign in, sign out, enable or disable, and remove the selected server.</>],
      [<K key="4">Esc</K>, 'Close.'],
    ]} />

    <Callout type="tip" title="Shift+Enter in VS Code">VS Code&apos;s terminal sends Shift+Enter as a plain Enter. Run <code>/terminal-setup</code> once to fix that, or use <kbd>Ctrl</kbd> + <kbd>J</kbd>.</Callout>
  </article>
}
