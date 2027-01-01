import RegistryNav from "@/components/RegistryNav";
import CopyAgentPrompt from "@/components/CopyAgentPrompt";

const REPO = "https://github.com/elixpo/me.elixpo";
const DISCORD = "https://discord.gg/PpUYZy65G8";

export const metadata = {
  title: "Build your own portfolio",
  description:
    "Add your own page to Elixpo member portfolios with one pull request: copy a folder, write your details in JSON, add a photo, and open a PR.",
  alternates: { canonical: "/build" },
};

const steps = [
  {
    title: "Fork and run the site",
    body: (
      <>
        Fork <a href={REPO}>elixpo/me.elixpo</a>, clone your fork, then run <code>npm install</code> and{" "}
        <code>npm run dev</code>. The site opens at <code>http://localhost:3000</code>. You don&apos;t need any
        keys or secrets.
      </>
    ),
  },
  {
    title: "Pick your slug and copy a folder",
    body: (
      <>
        Your slug is your page address, for example <code>me.elixpo.com/yourname</code>: lowercase letters only.
        Copy an existing member as a starting point, for example <code>cp -r content/souvik content/yourname</code>,
        then replace every value with your own.
      </>
    ),
  },
  {
    title: "Write your details",
    body: (
      <>
        <code>profile.json</code> is the only required file: your name, a one-line description, location and
        links. <code>home.json</code>, <code>about.json</code> and <code>connect.json</code> fill the main pages.
        <code> projects</code>, <code>publications</code>, <code>blogs</code> and <code>talks</code> are optional.
        Delete any file you don&apos;t need, and that page shows &ldquo;coming soon&rdquo;.
      </>
    ),
  },
  {
    title: "Add your photos",
    body: (
      <>
        Put WebP images in <code>public/assets/yourname/</code>. The directory card uses{" "}
        <code>about/landing-card.webp</code> (a square portrait). Point the image paths in your JSON files at your
        own folder.
      </>
    ),
  },
  {
    title: "List yourself",
    body: (
      <>
        Add your slug to the end of <code>content/portfolio-order.json</code>. Check{" "}
        <code>localhost:3000/yourname</code> and every page in your menu.
      </>
    ),
  },
  {
    title: "Open a pull request",
    body: (
      <>
        Title it <code>feat: add yourname&apos;s portfolio</code> and post the link in{" "}
        <a href={DISCORD}>#review-requests on Discord</a>. A maintainer reviews it, and your page goes live when it
        merges.
      </>
    ),
  },
];

const rules = [
  "Only your own details. Never add someone else's email, phone number or photo.",
  "Every link must be real and yours: GitHub, LinkedIn, your site, your published work.",
  "Use images you have the right to publish.",
  "The Elixpo Code of Conduct applies to everything on the page.",
];

export default function BuildPage() {
  return (
    <main className="registry-page">
      <RegistryNav ctaHref={`${REPO}/fork`} ctaLabel="Fork me.elixpo" />

      <section className="portfolio-page-hero build-hero">
        <div className="portfolio-geometry" aria-hidden="true"><i /><i /><i /><i /></div>
        <div className="portfolio-page-hero-copy">
          <p className="portfolio-eyebrow">Guide / one pull request</p>
          <h1>Build your own <em>portfolio.</em></h1>
          <p className="portfolio-lede">
            Every page on me.elixpo.com is a folder of JSON files and a few photos in a public repository. Anyone
            can add theirs with one pull request, and it sits next to the people building Elixpo.
          </p>
          <div className="portfolio-actions">
            <a className="portfolio-button portfolio-button-dark" href={`${REPO}/fork`}>Fork me.elixpo <span aria-hidden="true">↗</span></a>
            <a className="portfolio-button portfolio-button-outline" href={`${REPO}/tree/main/content/souvik`}>See an example folder <span aria-hidden="true">↗</span></a>
          </div>
          <div className="build-agent">
            <CopyAgentPrompt />
            <p>Using Claude Code, Cursor, Copilot or another coding agent? Copy these instructions, paste them in, and it walks you through every step.</p>
          </div>
        </div>

        <aside className="build-preview" aria-label="What you add">
          <div className="build-preview-bar"><i /><i /><i /><span>your pull request</span></div>
          <ul className="build-tree">
            <li><b>content/</b></li>
            <li className="is-new">yourname/ <em>new</em></li>
            <li className="is-file">profile.json <small>required</small></li>
            <li className="is-file">home.json · about.json</li>
            <li className="is-file">projects.json · connect.json</li>
            <li><b>public/assets/</b></li>
            <li className="is-new">yourname/ <em>photos</em></li>
            <li className="is-file">about/landing-card.webp</li>
            <li><b>content/portfolio-order.json</b> <em>+1 line</em></li>
          </ul>
          <pre className="build-code"><code>{`{
  "name": "Your Name",
  "siteName": "Yourname",
  "siteDescription": "What you build",
  "location": "Your city",
  "socials": [{ "platform": "GitHub", ... }]
}`}</code></pre>
          <p className="build-preview-url">me.elixpo.com/<strong>yourname</strong></p>
        </aside>
      </section>

      <section className="portfolio-section build-guide">
        <p className="portfolio-eyebrow">Six steps</p>
        <ol className="build-steps">
          {steps.map((step, index) => (
            <li key={step.title}>
              <span>{String(index + 1).padStart(2, "0")}</span>
              <div>
                <h2>{step.title}</h2>
                <p>{step.body}</p>
              </div>
            </li>
          ))}
        </ol>

        <div className="build-rules">
          <p className="portfolio-eyebrow">Before you open the PR</p>
          <ul>{rules.map((rule) => <li key={rule}>{rule}</li>)}</ul>
          <p>
            Stuck? Ask in <a href={DISCORD}>Discord</a> or open an issue in{" "}
            <a href={`${REPO}/issues`}>elixpo/me.elixpo</a>.
          </p>
        </div>
      </section>
    </main>
  );
}
