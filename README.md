<!--
  ELIXPO README - follows the standard template (see STANDARDS.md §4 in the
  elixpo/elixpo canonical repo). Keep the section order. The product story,
  screenshots, and run docs are folded under "About" and the product sections.
-->

<p align="center">
  <img src="public/og-image.png" alt="LixSketch - infinite-canvas hand-drawn whiteboard and Notion-like docs editor" width="100%" />
</p>

<h1 align="center">LixSketch</h1>

<p align="center">
  <strong>An infinite-canvas, hand-drawn style whiteboard with a Notion-like docs editor.</strong><br/>
  Part of the open, ethical, and accessible Elixpo ecosystem - built by a global community of 45+ contributors.
</p>

<p align="center">
  <a href="https://sketch.elixpo.com">sketch.elixpo.com</a> ·
  <a href="https://elixpo.com">Elixpo</a> ·
  <a href="https://github.com/orgs/elixpo/discussions">Discussions</a> ·
  <a href="https://github.com/elixpo/elixpo_chapter">Monorepo</a>
</p>

<p align="center">
  <a href="https://github.com/elixpo/sketch.elixpo/stargazers"><img src="https://img.shields.io/github/stars/elixpo/sketch.elixpo?style=for-the-badge&logo=github&color=5B57D1&labelColor=1a1a2e" alt="GitHub Stars" /></a>
  <a href="https://github.com/elixpo/sketch.elixpo/network/members"><img src="https://img.shields.io/github/forks/elixpo/sketch.elixpo?style=for-the-badge&logo=github&color=8B88E8&labelColor=1a1a2e" alt="GitHub Forks" /></a>
  <a href="https://github.com/elixpo/sketch.elixpo/issues"><img src="https://img.shields.io/github/issues/elixpo/sketch.elixpo?style=for-the-badge&logo=github&color=c873e4&labelColor=1a1a2e" alt="GitHub Issues" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/elixpo/sketch.elixpo?style=for-the-badge&color=4A90D9&labelColor=1a1a2e" alt="License" /></a>
</p>

<p align="center">
  <a href="https://sketch.elixpo.com"><img src="https://img.shields.io/badge/Website-sketch.elixpo.com-5B57D1?style=flat-square&logo=googlechrome&logoColor=white" alt="Website" /></a>
  <a href="https://sketch.elixpo.com/docs"><img src="https://img.shields.io/badge/Docs-LixScript-8B88E8?style=flat-square&logo=bookstack&logoColor=white" alt="Docs" /></a>
  <a href="https://www.npmjs.com/package/@elixpo/lixsketch"><img src="https://img.shields.io/npm/v/@elixpo/lixsketch?style=flat-square&logo=npm&logoColor=white&color=CB3837" alt="npm" /></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=elixpo.lixsketch"><img src="https://img.shields.io/badge/VS%20Code-Extension-007ACC?style=flat-square&logo=visualstudiocode&logoColor=white" alt="VS Code" /></a>
</p>

---

## About

**LixSketch** is an open-source, freemium platform for collaborative canvas -
technical presentations, modelling, wireframes, and more. It pairs an
**infinite, hand-drawn style whiteboard** with a **Notion-like docs editor**, so
you can sketch ideas and write them up in the same place. The official hosted
deployment lives at **[sketch.elixpo.com](https://sketch.elixpo.com)**.

> It was one of my most favourite projects to build. It took 11 months to reach
> the stage where I could write this README and ship the MVP -
> [LixSketch](https://sketch.elixpo.com).

LixSketch is part of the **Elixpo** ecosystem - an open, ethical, and accessible
set of AI and developer tools, free to use and shaped by contributors from
around the world.

<img width="1866" height="886" alt="LixSketch canvas" src="https://github.com/user-attachments/assets/a0b93c41-32ce-44a1-ac37-4c3f9eb555cd" />

## The ecosystem

| Tool | What it does | Link |
| --- | --- | --- |
| 🎨 **Elixpo Art** | AI image generation _(under dev)_ | [art.elixpo.com](https://elixpo.com) |
| ✍️ **Elixpo Blogs** | A rich, modern writing and publishing space | [blogs.elixpo.com](https://blogs.elixpo.com) |
| 🖊️ **LixSketch** | A hand-drawn style whiteboard for ideas and diagrams | [sketch.elixpo.com](https://sketch.elixpo.com) |
| 💬 **Elixpo Chat** | A fluid, real-time AI chat experience _(under dev)_ | [chat.elixpo.com](https://chat.elixpo.com) |
| 🔎 **Elixpo Search** | Fast, AI-assisted search | [search.elixpo.com](https://search.elixpo.com) |
| 👤 **Elixpo Accounts** | One identity (SSO) across the ecosystem | [accounts.elixpo.com](https://accounts.elixpo.com) |
| 🔗 **lixrl** | Our flagship URL shortener | [lixrl.com](https://lixrl.com) |
| 🪪 **Portfolios** | Personal pages to showcase your work | [me.elixpo.com](https://me.elixpo.com) |
| 🐼 **Falera** | The open conference badge and FaleraOS | [falera.elixpo.com](https://falera.elixpo.com) |

Developers can drop our editors into their own projects with the
**`@elixpo/lixsketch`** and **`@elixpo/lixeditor`** packages, on npm and as VS
Code extensions.

## Why LixSketch?

LixSketch offers technical / professional proficiency in quick canvases used for
any technical interview, presentation, workshop, or classroom in a collaborative
fashion — sharable with anyone at any time in a matter of a click.

<img width="1867" height="874" alt="LixSketch collaboration" src="https://github.com/user-attachments/assets/9971cf94-dba8-4436-b858-4d80e99b246d" />

## What Makes LixSketch Stand Out

| | Feature |
|---|---|
| 🔓 | **No login required** — start drawing instantly as a guest |
| 🎁 | **Generous freemium model** — powerful tools at zero cost |
| 📜 | **LixScript** — our own [diagram scripting language](https://sketch.elixpo.com/docs) |
| 📄 | **`.lixsketch` files** — readable, diff-friendly scene files ([format & DSL reference](https://sketch.elixpo.com/docs/lixsketch-dsl)) |
| 🧜 | **Mermaid import** — flowchart, sequence, ER, pie and XY charts as editable shapes ([what's supported](https://sketch.elixpo.com/docs/mermaid)) |
| 🧩 | **All-in-one workspace** — combines Excalidraw + TLDraw + Eraser.io |
| 🛡️ | **E2E encrypted sharing** — your data stays yours |
| 📂 | **Open Source** — MIT licensed, built in public |
| ⚡ | **Fast & free** — generous guest mode, no paywall |

<img width="1858" height="884" alt="LixSketch features" src="https://github.com/user-attachments/assets/de4565a2-c6b5-4392-8de2-e76b6b1f5c1e" />

## Use LixSketch Everywhere

<div align="center">

| | Platform | Description |
|---|---|---|
| 🌐 | **[Web App](https://sketch.elixpo.com)** | Full collaborative canvas in the browser |
| 🖥️ | **[VS Code Extension](https://marketplace.visualstudio.com/items?itemName=elixpo.lixsketch)** | Draw diagrams right inside your editor — open any `.lixsketch` file |
| 📦 | **[NPM Package](https://www.npmjs.com/package/@elixpo/lixsketch)** | Embed the engine in your own app with `npm install @elixpo/lixsketch` |

</div>

### VS Code Extension

Draw diagrams, sketch ideas, and build visual documents — without leaving your
editor. Just create a `.lixsketch` file and start drawing.

```
ext install elixpo.lixsketch
```

<img width="1866" height="886" alt="LixSketch VS Code Extension" src="./packages/vscode/media/vs-code-etension-hero.png" />

### NPM Package

Build your own whiteboard, diagramming tool, or collaborative canvas with a few
lines of code.

```bash
npm install @elixpo/lixsketch
```

```javascript
import { createSketchEngine, TOOLS } from '@elixpo/lixsketch';

const engine = createSketchEngine(svgElement);
await engine.init();
engine.setActiveTool(TOOLS.RECTANGLE);
```

Full API docs and examples in the [engine README](./packages/lixsketch/README.md).

## Monorepo layout

This repository is a workspace monorepo. The website/app lives at the root, and
the publishable artifacts live under `packages/`:

| Package | What it is | Published as |
| --- | --- | --- |
| `packages/lixsketch` | The SVG whiteboard engine + React canvas component | npm **[`@elixpo/lixsketch`](https://www.npmjs.com/package/@elixpo/lixsketch)** |
| `packages/vscode` | The LixSketch custom editor for `.lixsketch` files | VS Code Marketplace **[`elixpo.lixsketch`](https://marketplace.visualstudio.com/items?itemName=elixpo.lixsketch)** |

## Tech Stack

<div align="center">

![Next.js](https://img.shields.io/badge/Next.js-000?style=flat-square&logo=nextdotjs&logoColor=white)
![RoughJS](https://img.shields.io/badge/RoughJS-333?style=flat-square&logo=javascript&logoColor=F7DF1E)
![Cloudflare](https://img.shields.io/badge/Cloudflare-F38020?style=flat-square&logo=cloudflare&logoColor=white)
![D1](https://img.shields.io/badge/D1_Database-F38020?style=flat-square&logo=cloudflare&logoColor=white)
![WebSocket](https://img.shields.io/badge/WebSocket-010101?style=flat-square&logo=socket.io&logoColor=white)
![Zustand](https://img.shields.io/badge/Zustand-443E38?style=flat-square&logo=react&logoColor=white)

</div>

## Documentation

We have a dedicated section for our [LixSketch Docs](https://sketch.elixpo.com/docs)
with a rich definition on how we implemented our architecture and product in the
open source with security and transparency.

- [`.lixsketch` format & DSL reference](https://sketch.elixpo.com/docs/lixsketch-dsl) — every shape, property, binding and the EBNF grammar ([source](src/content/docs/lixsketch-dsl.md))
- [Mermaid support](https://sketch.elixpo.com/docs/mermaid) — supported diagram types, syntax subset and limitations ([source](src/content/docs/mermaid.md))
- [LixScript tour](LIXSCRIPT.md)

<img width="1861" height="863" alt="LixSketch docs" src="https://github.com/user-attachments/assets/03130310-9ebb-4916-b0af-ee1c3c78ec60" />

## Warm-up (no keys)

<!-- Commands match .github/workflows/quality-gate.yml, which reads ci.test_cmd and ci.build_cmd from .elixpo/project.yml and uses Node 22. -->

You need Node.js 22 (see [`.nvmrc`](.nvmrc)) on Linux, macOS, or Windows via
WSL. No Elixpo keys, accounts or `.env.local` are needed.

```bash
npm ci
npm test
npm run build
```

**What works:** installing from the lockfile, the root, engine and VS Code
extension tests, and the production build. `npm run dev` then
starts the canvas at [http://localhost:3000](http://localhost:3000) and the
local collaboration worker on port 8787; encrypted values in the committed
`.env` are ignored. **What is skipped:** sign-in and anything that needs an
Elixpo Accounts client or another key. **Expected result:** every test passes
and the build finishes without errors. If something asks you for a secret,
open an issue instead of working around it.

Pull requests also run browser tests, which need a one-time Chromium install.
See [Tests in CONTRIBUTING.md](CONTRIBUTING.md#tests).

## Configuration and access

This repository keeps configuration encrypted with SOPS. Applicants do not need
any keys: setup, tests and warm-up tasks run locally without decrypting
configuration. Once accepted, contributors receive SOPS access scoped to their
work (for example integration tests or staging), revoked when the programme
ends. Do not try to decrypt or commit configuration; if setup asks for a
secret, open an issue.

## Running this project locally

```bash
npm install
npm run dev
```

This runs the Next.js app and the Cloudflare Worker together. Then open
[http://localhost:3000](http://localhost:3000).

> **Local collaboration:** `npm run dev` starts both Next.js and the `ROOM`
> Durable Object worker on port 8787. The client defaults to
> `ws://localhost:8787`; set `NEXT_PUBLIC_ROOM_WS_URL` in `.env.local` to
> override that endpoint.

## Built by the community

Elixpo is made by people, in the open. **45+ contributors** have shaped these
tools, with a small core team steering the way:

- **Ayushman Bhattacharya** - Founder & Lead ([@Circuit-Overtime](https://github.com/Circuit-Overtime))
- **Vivek Yadav** - Lead Co-Dev ([@ez-vivek](https://github.com/ez-vivek))
- **Anwesha Chakraborty** - Core Maintainer ([@anwe-ch](https://github.com/anwe-ch))

Everyone is welcome. See **[CONTRIBUTING.md](CONTRIBUTING.md)** and our
**[Code of Conduct](CODE_OF_CONDUCT.md)**. Found a bug on the platform? Let us
know from the [Issues Tab](https://github.com/elixpo/sketch.elixpo/issues).

<img width="1866" height="877" alt="LixSketch community" src="https://github.com/user-attachments/assets/a0c53df1-86bb-47f9-a062-1b8dee0999f6" />

## Recognition & programs

Elixpo has taken part in and been supported by **GSSOC**, **Hacktoberfest**,
**Pollinations.AI**, **MS Startup Foundations**, and **OSCI**.

### Google Summer of Code 2027

Elixpo is applying to be a mentoring organisation for Google Summer of Code
2027 (organisation applications run 18 January – 2 February 2027). LixSketch hosts
two project ideas, final since 21 December 2026:

| Idea | Size | Difficulty | Mentors (primary / backup) | Idea issue |
| --- | --- | --- | --- | --- |
| [LixSketch agent editing: concurrent edits that merge](https://gsoc.elixpo.com/ideas/lixsketch-agent-editing/) | 175 h (350 h extended) | Intermediate | [Souvik Das](https://github.com/dasouvik122005) / [Divyanshu Jha](https://github.com/divyanshuj91) | [#235](https://github.com/elixpo/sketch.elixpo/issues/235) |
| [Accessible LixSketch canvas](https://gsoc.elixpo.com/ideas/accessible-lixsketch-canvas/) | 175 h | Intermediate | [Divyanshu Jha](https://github.com/divyanshuj91) / [Vivek Yadav](https://github.com/ez-vivek) | [#213](https://github.com/elixpo/sketch.elixpo/issues/213) |

Each idea is split into milestone issues labelled
[`gsoc-2027-locked`](https://github.com/elixpo/sketch.elixpo/issues?q=label%3Agsoc-2027-locked).
They are reserved for the contributor selected for that idea, so please don't
open implementation pull requests for them before the programme. Design
questions and proposal drafts are welcome on the idea issue. To get to know the
codebase now, take an [open, unassigned `warm-up` issue](https://github.com/elixpo/sketch.elixpo/issues?q=is%3Aissue+is%3Aopen+label%3Awarm-up+no%3Aassignee).

**How to start**

1. Read the idea page and the programme site at [gsoc.elixpo.com](https://gsoc.elixpo.com).
2. Run LixSketch locally by following
   [Running this project locally](#running-this-project-locally); no keys
   are needed for the local canvas (see "Configuration and access" below).
3. Read [CONTRIBUTING.md](CONTRIBUTING.md) (including how to run the tests),
   then try the canvas with only a keyboard and note what you cannot do.
4. Pick a small issue from the [issue tracker](https://github.com/elixpo/sketch.elixpo/issues)
   to learn the codebase and review process.

**Configuration and access**

This repository keeps configuration encrypted with SOPS. Applicants do not need
any keys: the warm-up tasks and the core of the idea run locally without
decrypting configuration. Once accepted, contributors receive SOPS access
scoped to their project (for example for integration tests or staging), which
is revoked when the programme ends.

Questions about an idea go to its Discussions thread ([LixSketch agent editing](https://github.com/orgs/elixpo/discussions/93) and [Accessible LixSketch canvas](https://github.com/orgs/elixpo/discussions/92));
programme questions to **gsoc@elixpo.com**. For quick help, join the
[Elixpo Discord](https://discord.gg/j22vEqEy4b).

_Google Summer of Code is a programme of Google LLC; Elixpo is applying as a
mentoring organisation and is not affiliated with or endorsed by Google._

## Get involved

- 💬 **Join the conversation** in [GitHub Discussions](https://github.com/orgs/elixpo/discussions).
- 🚀 **Submit your project** to be featured across the ecosystem.
- 🛠️ **Contribute** - browse good first issues in the [monorepo](https://github.com/elixpo/elixpo_chapter).

## Brand assets

Brand-ready marks and per-service icons are part of the Elixpo brand kit. The
brand source of truth (mascot, palette, rules) lives in the
[canonical elixpo repository](https://github.com/elixpo/elixpo), and a browsable
kit is at **[elixpo.com/assets](https://elixpo.com/assets)**.

## License

- **Code** - [MIT](LICENSE).
- **Brand & visual assets** - [CC-BY-4.0](LICENSES/preferred/CC-BY-4.0).

The "Elixpo" and "Lumi" names, the Lumi mascot, the E-badge mark, and the
elixpo.com domains are trademarks of the Elixpo project and are not licensed by
MIT or CC-BY-4.0. See [`TRADEMARKS.md`](TRADEMARKS.md) and the per-product
notice board, [`NOTICE`](LICENSES/NOTICE).

## Exclusive

> Per-repo "exclusive" artifacts (an npm package, a VS Code extension, a hosted
> SaaS, a paid tier) are declared here and in [`NOTICE`](LICENSES/NOTICE).

**This repository ships exclusive artifacts:**

- **npm package `@elixpo/lixsketch`** (published from `packages/lixsketch/`) -
  the published package name `@elixpo/lixsketch` on the npm registry is reserved
  to Elixpo; forks must publish under a different name. The MIT-licensed source
  may be reused. Developers can install it with `npm install @elixpo/lixsketch`.
- **VS Code Marketplace extension `elixpo.lixsketch`** (publisher `elixpo`,
  extension `lixsketch`, published from `packages/vscode/`) - the Marketplace
  listing `elixpo.lixsketch` and the `elixpo` publisher identity are reserved to
  Elixpo; the extension source is MIT, but the listing and publisher are not
  transferred. Developers can install it with `ext install elixpo.lixsketch`.
- **Hosted SaaS `sketch.elixpo.com`** - the official hosted LixSketch
  deployment; the brand, hosted deployment, and operational data are reserved;
  the source is MIT.

## Star History

<div align="center">

<a href="https://star-history.com/#elixpo/sketch.elixpo&Timeline">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=elixpo/sketch.elixpo&type=Timeline&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=elixpo/sketch.elixpo&type=Timeline" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=elixpo/sketch.elixpo&type=Timeline&theme=dark" width="700" />
  </picture>
</a>

</div>

---

<div align="center">

<img src="https://capsule-render.vercel.app/api?type=waving&color=gradient&customColorList=12,14,20,24&height=120&section=footer&fontSize=0" width="100%" />

### Made with ❤️ by [Elixpo](https://elixpo.com) | [GitHub](https://github.com/elixpo/sketch.elixpo)

</div>
