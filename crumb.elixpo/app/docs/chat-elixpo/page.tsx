import { pageMetadata } from '@/lib/seo'
import { Callout, Code, OptionTable } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Use your chat.elixpo plan in Crumb', description: 'Sign in to chat.elixpo from Crumb, use the models and credits of your plan, and continue chat.elixpo code sessions in your terminal.', path: '/docs/chat-elixpo', keywords: ['crumb chat login', 'chat.elixpo plan', 'crumb --teleport', 'chat.elixpo credits'] })

export default function ChatElixpoPage() {
  return <article>
    <p className="docs-eyebrow">Accounts</p>
    <h1>Use your chat.elixpo plan in Crumb.</h1>
    <p className="docs-lede">With a chat.elixpo account, Crumb can use the models of your plan, charge them to your chat.elixpo credits, and continue a code session you started on chat.elixpo.</p>
    <div className="page-intro"><p>This is optional. Pollinations stays Crumb&apos;s default, and nothing changes until you sign in and choose a <code>chat/</code> model.</p></div>

    <h2 id="sign-in">Sign in</h2>
    <Code title="Shell">{'crumb chat login'}</Code>
    <p>Crumb prints a link and a code, and offers to open the link:</p>
    <Code>{'Sign in to chat.elixpo to use your plan in Crumb:\n  1. Go to https://chat.elixpo.com/device\n  2. Enter the code WDJB-MJHT\n  Open it in your browser now? [Y/n]'}</Code>
    <p>Check that the page shows the same code, then approve. Crumb waits until you do. If you decline, or the code expires after 10 minutes, run the command again.</p>
    <p>chat.elixpo lists the terminal as &quot;Crumb on Linux&quot; (or macOS, Windows). To give it another name, for example your computer&apos;s, use <code>crumb chat login --device-name &quot;work laptop&quot;</code>.</p>
    <p><code>crumb chat status</code> shows your name, plan and credits. A sign-in lasts 90 days. When it ends, or you sign the terminal out on chat.elixpo, Crumb deletes it and asks you to sign in again.</p>

    <h2 id="models">Choose a chat.elixpo model</h2>
    <p>After sign-in, the models of your plan appear in <code>/model</code> under the <code>chat/</code> provider: the packs <code>chat/quick</code>, <code>chat/balanced</code>, <code>chat/deep</code> and <code>chat/code</code>, and the named models your plan includes. chat.elixpo lists only models that can use tools, which the agent needs.</p>
    <Code title="Inside Crumb">{'/model use chat/balanced'}</Code>
    <p>To go back to Pollinations, pick a Pollinations pack again, for example <code>/pack use balanced</code>. <code>crumb chat models</code> refreshes the list, for example after you change plan. The <code>chat/</code> models run on chat.elixpo&apos;s servers: they are a remote, connected provider, not a model on your computer.</p>

    <h2 id="credits">Credits</h2>
    <p>Each request is charged to your chat.elixpo credits, the daily ones first. When they run out, Crumb says so and names your plan; daily credits renew each day. Some models need a higher plan, and Crumb tells you when you pick one. chat.elixpo may shorten the longest answer a request can get to what your credits cover.</p>
    <p>Some keys issued for sandboxes have their own spending limit; Crumb says when it is reached. If the model provider behind chat.elixpo fails, Crumb says so and you can try again; it does not sign you out.</p>
    <p>chat.elixpo allows 120 requests a minute per sign-in; Crumb waits and retries when it is told to slow down, for up to a minute. One request can be at most 4 MiB. If a long session goes over, run <code>/compact</code> or start a new session.</p>

    <h2 id="teleport">Continue a chat.elixpo session</h2>
    <p>List your code sessions, then continue one in the folder where you want to work, usually a checkout of the same repository:</p>
    <Code title="Shell">{'crumb chat sessions\ncrumb --teleport <session id>'}</Code>
    <p>Crumb downloads the session, adds it to this folder under a new id, shows its summary and continues it. If the session was on another git branch, Crumb asks before it fetches and switches to it. Later, <code>crumb --resume &lt;new id&gt;</code> opens it again.</p>
    <p>What comes across: your requests and the answer text (known kinds of keys removed), the repository, branch and commit, and the list of changed files. What does not: tool output, keys, and changes that were not pushed. The summary says when changes exist only on the website. Very long sessions keep their newest turns.</p>
    <Callout type="note">If a name is both a session id and a file in the current folder, the file wins. You can still pass a session file or an <code>https://</code> link.</Callout>
    <OptionTable head={['Message', 'What to do']} rows={[
      ['not found, or it is not yours', <>Check the id with <code key="1">crumb chat sessions</code>.</>],
      ['a turn is still running on the web', 'Wait for it to finish, or stop it on chat.elixpo.'],
      ['chat.elixpo allows 30 every 10 minutes', 'Wait the time Crumb shows, up to 10 minutes. Crumb does not wait for you.'],
      ['needs sign-in to chat.elixpo', <>Run <code key="1">crumb chat login</code>.</>],
    ]} />

    <h2 id="sign-out">Sign out</h2>
    <Code title="Shell">{'crumb chat logout'}</Code>
    <p>Crumb ends the sign-in on chat.elixpo and deletes it from this computer. If chat.elixpo cannot be reached, the token is still deleted here; remove the terminal in chat.elixpo Settings, under Account, or let it end after 90 days.</p>

    <h2 id="privacy">Privacy</h2>
    <ul>
      <li><strong>What is sent to chat.elixpo:</strong> the terminal&apos;s label, your requests to a <code>chat/</code> model (the conversation, the tools the agent may use and their results), and the session ids you continue. Requests to Pollinations or other providers never go to chat.elixpo.</li>
      <li><strong>Where the token lives:</strong> in your operating system&apos;s keyring or, where there is none, in <code>~/.crumb/chat-elixpo/token</code>, readable only by you. It is separate from your crumb.elixpo sign-in.</li>
      <li><strong>Who gets the token:</strong> only <code>https://chat.elixpo.com</code>. Crumb checks the exact origin before every request and never follows a redirect to another site with it.</li>
      <li><strong>What never has it:</strong> logs, sessions, the model&apos;s context, and the commands the agent runs. Agent commands cannot read <code>~/.crumb/chat-elixpo</code>, and a command that names it asks you first.</li>
      <li><strong>Cached on your computer:</strong> your plan name and the model list, in <code>~/.crumb/chat-elixpo</code>. Signing out deletes them.</li>
    </ul>
  </article>
}
