import { InfoPage } from '@/app/components/InfoPage'
import { pageMetadata } from '@/lib/seo'

export const metadata = pageMetadata({ title: 'Privacy', description: 'What the Crumb website stores about your account, your Pollinations connection and your terminal sign-ins, and how to remove it.', path: '/privacy' })

export default function PrivacyPage() {
  return <InfoPage
    href="/privacy"
    eyebrow="Privacy"
    title="What Crumb keeps, and how to remove it."
    intro="The Crumb program runs on your computer. This page is about the website, crumb.elixpo.com, and the small amount it stores so you can sign in and connect Pollinations."
    art="shield"
    summary={<p>The website stores your account name and email, your sign-in sessions, an encrypted Pollinations token if you connect it, and the date your terminal last signed in. It never sees your files, commands or conversations with the agent. Deleting your Elixpo account removes all of it.</p>}
  >
    <h2>Your account</h2>
    <p>When you sign in with Elixpo Accounts, Crumb stores your account ID, email address and display name, plus a record of each browser session (when it started, when it expires, and the browser&apos;s user-agent so you can recognise it). You can see and revoke sessions under <a href="/profile/sessions">website sessions</a>.</p>
    <h2>Pollinations</h2>
    <p>If you connect Pollinations, Crumb stores the access token Pollinations gives it, encrypted, along with the permissions it was granted and when it expires. Disconnecting on the <a href="/connect">Connect</a> page deletes it. To cut off access everywhere, also revoke Crumb in your Pollinations account.</p>
    <h2>Terminal sign-ins</h2>
    <p>When you run <code>crumb auth login</code>, the website records the first and most recent time your account signed in from a terminal. That is how the home page knows to skip the install step. It does not store device names, IP addresses or anything from your computer.</p>
    <h2>What the website never sees</h2>
    <p>Your files, commands, terminal history and the agent&apos;s conversations stay on your computer. When the agent uses a model, the request goes from your terminal to Pollinations, not through this website.</p>
    <h2>Deleting your data</h2>
    <p>Deleting your Elixpo account removes your Crumb account, sessions, Pollinations connection and terminal sign-in record. Crumb is pre-release software, and this page will change as the hosted service does.</p>
  </InfoPage>
}
