import Link from 'next/link'
import { pageMetadata } from '@/lib/seo'
import { Callout, Step, Steps } from '../DocsKit'

export const metadata = pageMetadata({ title: 'Discord', description: 'Set up your own Crumb Discord bot, post to your server by asking Crumb in the terminal, or link your account to use other Crumb bots.', path: '/docs/discord', keywords: ['Crumb Discord bot', 'Discord AI assistant', 'link Discord'] })

export default function DiscordDocsPage() {
  return <article>
    <p className="docs-eyebrow">Accounts</p>
    <h1>Discord</h1>
    <p className="docs-lede">Run your own Crumb bot and post to your server just by asking Crumb in the terminal. The bot token stays on your computer, so this needs no sign-in on this website.</p>

    <h2 id="own-bot">Set up your own bot</h2>
    <p>You need Crumb <Link href="/docs/installation">installed</Link>, a model connected, and permission to add bots to a Discord server.</p>
    <Steps>
      <Step title="Create the application"><p>Open the <a href="https://discord.com/developers/applications">Discord Developer Portal</a>, choose <strong>New Application</strong>, then open <strong>Bot</strong>.</p></Step>
      <Step title="Copy the token and allow message text"><p>Press <strong>Reset Token</strong> and copy it. Treat it like a password. On the same page, turn on <strong>Message Content Intent</strong>.</p></Step>
      <Step title="Give Crumb the token"><p>Run <code>crumb discord login</code> and paste it. Open the invite link it prints and add the bot to your server.</p></Step>
      <Step title="Copy three ids"><p>In Discord, turn on <strong>Settings → Advanced → Developer Mode</strong>. Right-click your name, your server and a channel, and choose the copy ID option for each.</p></Step>
      <Step title="Say where the bot may act"><p>In your project folder, run <code>crumb discord init --owner YOUR_ID --server SERVER_ID --channel CHANNEL_ID</code>. The bot can only read and post in listed channels.</p></Step>
      <Step title="Start the bot"><p>Run <code>crumb discord serve</code> in the same folder. It is online while this runs.</p></Step>
    </Steps>

    <h2 id="ask">Post by asking</h2>
    <p>Start <code>crumb</code> in the same folder and type a normal sentence. No prefix is needed:</p>
    <pre><code>search for the latest Rust release and post a short summary in the general channel of my server</code></pre>
    <p>Crumb searches, writes the message and shows you the server, channel and text. Nothing is sent until you approve. If your sentence starts with the name of a shell command, such as <code>find</code>, put <code>:</code> in front.</p>
    <p>To send your own words without a model, run <code>crumb discord post CHANNEL_ID &quot;Build is green&quot;</code>.</p>

    <h2 id="chat">Talk to the bot in Discord</h2>
    <ul>
      <li>Send the bot a direct message. It answers you there.</li>
      <li>Mention the bot in a listed channel. It sends you a draft to approve, edit or reject.</li>
    </ul>
    <Callout type="note" title="No answer?">
      <p>Check that <code>crumb discord serve</code> is running, that the channel is listed in <code>.crumb/discord.json</code>, and that you mentioned the bot user and not a role with the same name. <code>crumb discord status</code> shows mistakes in the setup.</p>
    </Callout>

    <h2 id="how-it-works">Using someone else&apos;s Crumb bot</h2>
    <Callout type="note" title="Not available yet">
      <p>Account linking is not switched on. Today a bot answers only as its owner&apos;s Crumb. The rest of this page describes how linking will work.</p>
    </Callout>
    <p>There is no shared, hosted Crumb bot. Each server owner runs their own. You can link your Discord account so that mentioning their bot runs the turn on your Crumb: the Crumb relay sends the message to your Crumb, you approve the reply, and their bot posts it. The server owner&apos;s channel and posting rules still apply.</p>
    <p>If you haven&apos;t linked Discord, the bot asks you to link your account here first. Nobody else&apos;s Crumb or balance answers for you.</p>
    <Callout type="note" title="Keep Crumb running">
      <p>Your Crumb must be running (in the terminal, in VS Code, or as the background job) for your mentions to be answered. Otherwise the bot tells you your Crumb is offline.</p>
    </Callout>

    <h2 id="link">Link your Discord account</h2>
    <Steps>
      <Step title="Sign in"><p>Sign in to crumb.elixpo.com with your Elixpo account.</p></Step>
      <Step title="Open the Discord page"><p>Go to <Link href="/connect/discord">Connect → Discord</Link> and choose <strong>Link Discord</strong>.</p></Step>
      <Step title="Approve at Discord"><p>Discord asks you to let Crumb know who you are (the <code>identify</code> permission). Approve, and you come back to Crumb with your Discord username shown.</p></Step>
    </Steps>
    <p>A Discord account can be linked to one Crumb account at a time. To move it, unlink it from the other account first. Linking again from the same Crumb account replaces the old link.</p>

    <h2 id="what-is-stored">What is stored</h2>
    <p>For your own bot, this website stores nothing. When you link an account, it stores:</p>
    <ul>
      <li>Your Discord user ID and username, and the date you linked them.</li>
    </ul>
    <p>Crumb does not store your Discord messages or any Discord token. The token Discord gives Crumb during linking is used once to read your user ID and is then revoked. The relay passes messages between the bot and your Crumb without storing them.</p>
    <p>Unlink on the <Link href="/connect/discord">Discord page</Link> to delete the link. Deleting your Elixpo account deletes it too.</p>
  </article>
}
