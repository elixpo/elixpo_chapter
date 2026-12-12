import { InfoPage } from '@/app/components/InfoPage'
import { pageMetadata } from '@/lib/seo'

export const metadata = pageMetadata({ title: 'Terms', description: 'Terms for using Crumb, the open-source terminal, and its website services.', path: '/terms' })

export default function TermsPage() {
  return <InfoPage
    href="/terms"
    eyebrow="Terms"
    title="Using Crumb, in plain terms."
    intro="Crumb is free, open-source software under the MIT license. These terms cover the program and the website services around it."
    art="book"
    summary={<p>Crumb is free to use and change. You decide what the agent may do, so you are responsible for the actions you approve. Pollinations and Elixpo Accounts have their own terms. The software comes without a warranty, as the MIT license says.</p>}
  >
    <h2>Your responsibility</h2>
    <p>Crumb asks before risky actions, but you are responsible for the commands and changes you approve, including their effects on your files, systems, accounts and other services.</p>
    <h2>Other services</h2>
    <p>Connected services such as Elixpo Accounts and Pollinations have their own terms and availability. Crumb keeps working as a terminal when they are unavailable.</p>
    <h2>The license</h2>
    <p>The software is provided under the <a href="https://github.com/elixpo/crumb.elixpo/blob/main/LICENSE">MIT license</a>, which includes its warranty terms. Website features may change while the project is in development.</p>
  </InfoPage>
}
