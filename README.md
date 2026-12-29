<!--
  ELIXPO README - follows the canonical Elixpo README template (STANDARDS.md §4).
  Keep the section order. The "Exclusive" section is "None" for this repo.
-->

<p align="center">
  <img src="public/chat.elixpo.png" alt="Elixpo Chat icon" width="100" height="100" />
</p>

<h1 align="center">Elixpo Chat</h1>

<p align="center">
  <strong>Ask, search the web, make media and build small apps in one workspace.</strong><br/>
  Free and open source, part of the Elixpo ecosystem built by a global community of 45+ contributors.
</p>

<p align="center">
  <a href="https://elixpo.com/projects/chat">Project page</a> ·
  <a href="https://elixpo.com">Elixpo</a> ·
  <a href="https://github.com/orgs/elixpo/discussions">Discussions</a> ·
  <a href="https://github.com/elixpo/elixpo_chapter">Monorepo</a> ·
  <a href="https://github.com/sponsors/Circuit-Overtime">Sponsor</a>
</p>

<p align="center">
  <a href="https://github.com/elixpo/chat.elixpo/stargazers"><img src="https://img.shields.io/github/stars/elixpo/chat.elixpo?style=for-the-badge&logo=github&color=3F7DEE&labelColor=17231B" alt="GitHub stars" /></a>
  <a href="https://github.com/elixpo/chat.elixpo/issues"><img src="https://img.shields.io/github/issues/elixpo/chat.elixpo?style=for-the-badge&logo=github&color=F3B52B&labelColor=17231B" alt="GitHub issues" /></a>
  <a href="https://github.com/elixpo/chat.elixpo/actions/workflows/code-quality.yml"><img src="https://img.shields.io/github/actions/workflow/status/elixpo/chat.elixpo/code-quality.yml?branch=main&style=for-the-badge&label=checks&labelColor=17231B" alt="Checks" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-E85D3F?style=for-the-badge&labelColor=17231B" alt="MIT license" /></a>
</p>

<p align="center">
  <img src="public/og-image.png" alt="Elixpo Chat: ask it, find it, make it" width="100%" />
</p>

---

> [!NOTE]
> The new version is being prepared for launch at **chat.elixpo.com**. Progress is tracked in
> [#42](https://github.com/elixpo/chat.elixpo/issues/42).

## About

**Elixpo Chat** is a workspace where one conversation can search the web, read files, make
images, video, speech and music, and build documents and small apps. News, podcast and
weather pages come with it.

It replaces **Elixpo Art**. Everything in `art.elixpo` is now here, including its full commit
history, and that repository stays archived.

### What you can do

- **💬 Chat with tools.** The agent picks a tool, shows each step and lists its sources. Replies
  can be read aloud, and you can dictate a message or share a conversation.
- **🎙️ Talk to Lumi.** Call the assistant, interrupt it, and let it search while you speak. The
  call is saved as a chat.
- **🔬 Research.** It shows a plan and the cost first, then writes a report and checks each cited
  sentence against its source.
- **🧑‍💻 Work on code.** Give [Crumb](https://github.com/elixpo/crumb.elixpo) a repository, a zip or an
  empty folder. It works in a sandbox, and you review every change before opening a pull request.
- **📚 Reuse skills, schedule tasks.** Write down how you like something done, or have a request
  run every day, week or month.
- **🎨 Make media.** Ask in a chat, or use the Studio for images and video with
  recipes and styles.
- **🧩 Build artifacts.** Documents, pages and small apps open next to the chat, where you can
  run, edit, compare versions, download and publish them.
- **🗂️ Keep work together.** Projects share files and instructions. The library holds everything
  you made or attached, and replies cite pages of PDF and Office files.
- **🔌 Connect your apps.** Write for LixBlogs, draw on a LixSketch canvas, or add any remote MCP
  server. It asks before it changes anything.
- **⚡ Choose the effort.** Four model packs: Quick, Balanced, Deep and Code. If a model fails,
  the next one in the pack takes over.
- **🔒 Store files in your own cloud.** Connect your Cloudinary account and new files go there
  instead of to Elixpo.

<p align="center">
  <img src="docs/images/studio.png" alt="The Studio, with styles on the left and recipes below the result" width="85%" />
</p>

### Running locally

Needs Node 22.13 or later. No keys are needed: the mock answers for Pollinations and Cloudinary.

1. Install, and create the local database:

   ```bash
   npm install
   npm run db:migrate
   ```

2. Create `.env.development.local`:

   ```bash
   DEV_SKIP_AUTH=true
   POLLINATIONS_BASE_URL=http://127.0.0.1:4010
   CLOUDINARY_BASE_URL=http://127.0.0.1:4010
   CLOUDINARY_CLOUD_NAME=platform
   CLOUDINARY_API_KEY=key
   CLOUDINARY_API_SECRET=platform-secret
   ```

3. Start the mock and the app, each in its own terminal:

   ```bash
   npm run mock
   npm run dev
   ```

4. Open [localhost:3000](http://localhost:3000).

Ask it to "search", "draw", "build an app" or "speak" to see each tool. For real models,
copy `.env.example` to `.env.local` and fill it in.

| Command | What it does |
| --- | --- |
| `npm run dev:voice` | Adds voice calls to `npm run dev`, on port 8787. Needs real keys and `CRON_SECRET` in `.env.local` |
| `npm test` | Tests, with no network |
| `npm run test:browser` | Browser tests against the mock. Set `CHROMIUM_PATH` to use a browser you already have |
| `npm run typecheck` | TypeScript |
| `./biome.sh` | Formats and fixes. `./biome.sh ci` only checks |
| `npm run models:check` | Says whether the committed model list is out of date |
| `npm run preview` | Cloudflare build and local Worker |
| `npm run deploy` | Cloudflare build and deploy |
| `npm run shows` | Make the day's podcast and news ([docs](docs/SHOWS.md)) |

## The ecosystem

| Tool | What it does | Link |
| --- | --- | --- |
| ✍️ **Elixpo Blogs** | A rich, modern writing and publishing space | [blogs.elixpo.com](https://blogs.elixpo.com) |
| 🖊️ **LixSketch** | A hand-drawn style whiteboard for ideas and diagrams | [sketch.elixpo.com](https://sketch.elixpo.com) |
| 💬 **Elixpo Chat** | Chat, search, media and artifacts, including the former Elixpo Art _(this repo)_ | [chat.elixpo.com](https://chat.elixpo.com) |
| 🔎 **Elixpo Search** | Fast, AI-assisted search | [search.elixpo.com](https://search.elixpo.com) |
| 👤 **Elixpo Accounts** | One identity (SSO) across the ecosystem | [accounts.elixpo.com](https://accounts.elixpo.com) |
| 📬 **Elixpo Mails** | Branded transactional email, triggered by your product's events | [mails.elixpo.com](https://mails.elixpo.com) |
| 💳 **Elixpo Pay** | Payments, subscriptions, and payouts | [payouts.elixpo.com](https://payouts.elixpo.com) |
| 🔗 **lixrl** | Our flagship URL shortener | [lixrl.com](https://lixrl.com) |
| 🪪 **Portfolios** | Personal pages to showcase your work | [me.elixpo.com](https://me.elixpo.com) |
| 🐼 **Falera** | The open conference badge and FaleraOS | [falera.elixpo.com](https://falera.elixpo.com) |

Developers can drop our editors into their own projects with the
**`@elixpo/lixsketch`** and **`@elixpo/lixeditor`** packages, on npm and as VS
Code extensions.

## Architecture

One Next.js 16 app on **Cloudflare Workers**. A message goes to the agent, which calls models and
tools until it has an answer, and streams each step back to the browser.

```mermaid
flowchart LR
  user["Browser"]
  api["App and API<br/>Cloudflare Workers"]
  agent["Agent"]
  tools["Tools<br/>search, media,<br/>artifacts, memory"]
  models["Pollinations<br/>models"]
  db[("D1<br/>chats, projects,<br/>usage")]
  media[("Cloudinary<br/>Elixpo's or<br/>your own")]
  services["Elixpo Accounts,<br/>Pay and Mails"]

  user <--> api
  api --> agent
  agent <--> tools
  agent --> models
  tools --> models
  api --> db
  api --> media
  api --> services

  classDef ink fill:#17231b,stroke:#8b958e,color:#ffffff
  classDef blue fill:#3f7dee,stroke:#2f62c4,color:#ffffff
  classDef gold fill:#f3b52b,stroke:#c98f12,color:#17231b
  classDef paper fill:#fbfbf8,stroke:#8b958e,color:#17231b
  class user ink
  class api,agent,tools blue
  class models gold
  class db,media,services paper
```

| Area | Where |
| --- | --- |
| Agent, tools and events | `src/lib/agent`, `src/lib/chat` |
| Chat interface | `src/components/chat` |
| Studio, library and projects | `src/components/app`, `src/lib/studio` |
| Model catalogue and packs | `src/lib/models` |
| Plans and credits | `src/lib/billing` |
| Code sessions and Python | `src/lib/code`, `src/lib/sandbox` |
| Documents and research | `src/lib/documents`, `src/lib/research` |
| Skills and published pages | `src/lib/skills`, `src/lib/publish` |
| News, podcast and weather | `scripts/daily-shows.mjs`, `src/lib/shows.ts`, `src/lib/weather.ts` |

- **In depth:** [architecture](docs/ARCHITECTURE.md), [file storage](docs/STORAGE.md),
  [code sessions](docs/CODE_SESSIONS.md), [documents and research](docs/DOCUMENTS_AND_RESEARCH.md),
  [publishing](docs/PUBLISHING.md) and
  [database migrations](migrations/README.md).
- **Planning:** [feature comparison](docs/FEATURE_GAPS.md), [keys](docs/KEYS.md)
  and [going live](docs/LAUNCH.md).
- **The whole ecosystem:** [elixpo.com/architecture](https://elixpo.com/architecture).

## Built by the community

Elixpo is made by people, in the open. **45+ contributors** have shaped these
tools, with a small core team steering the way:

- **Ayushman Bhattacharya** - Founder & Lead ([@Circuit-Overtime](https://github.com/Circuit-Overtime))
- **Vivek Yadav** - Lead Co-Dev ([@ez-vivek](https://github.com/ez-vivek))
- **Anwesha Chakraborty** - Core Maintainer ([@anwe-ch](https://github.com/anwe-ch))

Everyone is welcome. See **[CONTRIBUTING.md](CONTRIBUTING.md)** and our
**[Code of Conduct](CODE_OF_CONDUCT.md)**.

## Recognition & programs

Elixpo has taken part in and been supported by **GSSOC**, **Hacktoberfest**,
**Pollinations.AI**, **MS Startup Foundations**, and **OSCI**.

## Get involved

- 💬 **Join the conversation** in [GitHub Discussions](https://github.com/orgs/elixpo/discussions).
- 🚀 **Submit your project** to be featured across the ecosystem.
- 🛠️ **Contribute** - browse good first issues in the [monorepo](https://github.com/elixpo/elixpo_chapter).
- ❤️ **Support us** via [GitHub Sponsors](https://github.com/sponsors/Circuit-Overtime).

Report security issues privately, as described in [SECURITY.md](SECURITY.md).
Questions and bugs: [SUPPORT.md](SUPPORT.md).

## Brand assets

Brand-ready marks and per-service icons live under [`public/`](public/), and the
brand source of truth (mascot, palette, rules) is maintained in the
[elixpo](https://github.com/elixpo) repository. A browsable kit is at
**[elixpo.com/assets](https://elixpo.com/assets)**.

## License

Elixpo uses one **licensing standard** across every repository:

- **Code** - [MIT](LICENSES/preferred/MIT) (with the [Lumi-trademarks exception](LICENSES/exceptions/Lumi-trademarks)).
- **Brand & visual assets** - [CC-BY-4.0](LICENSES/preferred/CC-BY-4.0) (with the same exception).

The Lumi mascot, the chest E-badge, and the "Elixpo" and "Lumi" names, domains,
and palette are reserved - this protects the brand and its royalties while
keeping the code and assets free. See [`LICENSE`](LICENSE) and the per-product
notice board, [`NOTICE`](LICENSES/NOTICE).

## Exclusive

> Per-repo "exclusive" artifacts (an npm package, a VS Code extension, a hosted
> SaaS, a paid tier) are declared here and in [`NOTICE`](LICENSES/NOTICE).

**This repository:** no npm package, extension or separate binary. It is the source for the hosted
Elixpo Chat service, which has a free plan and paid plans. The source is MIT.

---

<p align="center">
  <sub>Made in the open, together. © 2023-2026 Elixpo.</sub>
</p>
