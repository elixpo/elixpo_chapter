# Portfolio JSON Files Reference

Every member portfolio lives under `content/<slug>/`, where `<slug>` is lowercase letters only (`^[a-z]+$`). Only `profile.json` is required; all other files are optional, and omitting a section file (or leaving its main array empty) causes that route to render a "Coming Soon" placeholder and `noindex` metadata.

> **Image paths:** Local image fields (`portrait`, `portraitImage`, `heroImage`, `contactImage`, `images`, `gallery`) must resolve to existing `.webp` files under `public/assets/` with exact casing, or use the shared fallbacks under `/assets/shared/`. Run `node scripts/check-portfolios.mjs <slug>` to verify.

## Quick Overview

| File | Required | Read by |
| --- | --- | --- |
| [`profile.json`](#profilejson) | **Yes** | `app/[person]/layout.js`, `app/[person]/page.js`, `app/[person]/about/page.js`, `app/page.js`, `lib/seo.js` |
| [`home.json`](#homejson) | No | `app/[person]/page.js`, `app/[person]/projects/page.js`, `lib/seo.js` |
| [`about.json`](#aboutjson) | No* | `app/[person]/about/page.js`, `app/[person]/layout.js`, `app/page.js`, `lib/seo.js` |
| [`work.json`](#workjson) | No | `app/[person]/about/page.js`, `app/[person]/page.js` |
| [`projects.json`](#projectsjson) | No | `app/[person]/projects/page.js`, `app/[person]/page.js`, `lib/seo.js` |
| [`publications.json`](#publicationsjson) | No | `app/[person]/publications/page.js`, `app/[person]/page.js`, `lib/seo.js` |
| [`blogs.json`](#blogsjson) | No | `app/[person]/blogs/page.js`, `lib/seo.js` |
| [`talks.json`](#talksjson) | No | `app/[person]/talks/page.js`, `app/[person]/page.js`, `lib/seo.js` |
| [`connect.json`](#connectjson) | No | `app/[person]/connect/page.js`, `lib/seo.js` |
| [`spotlight.json`](#spotlightjson) | No | Not currently read by `app/[person]/` (stored in member folders as a milestone log) |

\* Note: `app/[person]/layout.js` and `app/page.js` currently read `about.json` without a fallback, and `app/[person]/about/page.js` requires `about.intro` before rendering [`work.json`](#workjson) roles. See [About & Work dependency](#about--work-dependency).

---

## `profile.json`

**Required.** Defines core identity, navigation, footer details, birthday banner, and SEO metadata.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | `string` | Yes | Full display name used in the hero heading, footer, and SEO metadata. |
| `siteName` | `string` | Yes | Short name or handle shown in the navbar brand and closing CTA. |
| `siteDescription` | `string` | Yes | One-line role or bio shown in the hero subtitle, portrait caption, and footer. |
| `location` | `string` | No | City and country shown in the footer and Schema.org `homeLocation`. |
| `elixpoSince` | `string` | No | Year you joined Elixpo, shown on the About page (defaults to `"2023"`). |
| `birthday` | `string \| null` | No | `"MM-DD"` date (`Asia/Kolkata`) that triggers the birthday banner and confetti. |
| `email` | `string` | No | Contact email used for the footer `mailto:` link and birthday note link. |
| `socials` | `object[]` | No | Footer and Schema.org `sameAs` links: `{ platform, url, icon?, hoverColor? }`. |
| `menuItems` | `string[]` | No | Ordered nav links (`"Home"`, `"About"`, `"Projects"`, `"Publications"`, `"Blogs"`, `"Talks"`, `"Connect"`). `"Publications"` renders as `"Research"`. |

```json
{
  "name": "Ada Lovelace",
  "siteName": "Ada",
  "siteDescription": "Systems Engineer · Open-source maintainer",
  "elixpoSince": "2026",
  "location": "London, UK",
  "birthday": "12-10",
  "email": "ada@example.com",
  "socials": [
    {
      "platform": "GitHub",
      "url": "https://github.com/ada",
      "icon": "logo-github",
      "hoverColor": "#333333"
    }
  ],
  "menuItems": ["Home", "About", "Projects", "Publications", "Blogs", "Talks", "Connect"]
}
```

---

## `home.json`

**Optional.** Configures the portfolio landing page at `/<slug>`, hero credentials, three direction lanes, and skill tags on the Projects page.

| Field | Type | Description |
| --- | --- | --- |
| `hero.focusTags` | `string[]` | Eyebrow tags above your name (joined with ` · `) and fallback SEO `knowsAbout`. |
| `hero.headline` | `string` | Secondary heading below your name (falls back to `profile.siteDescription`). |
| `hero.intro` | `string` | Introductory paragraph in the hero (falls back to `home.intro.description`). |
| `hero.portrait` | `string` | Local `.webp` path for the hero portrait (falls back to `landing-card.webp`). |
| `hero.credentials` | `object[]` | Role/affiliation badges under the hero buttons: `{ label, org }`. |
| `directions` | `object[]` | Up to 3 lane cards (`{ index?, label, title, description, href }`); defaults to Build / Study / Share. |
| `intro.description` | `string` | Fallback summary used when `hero.intro` or `directions` is omitted. |
| `techSection.description` | `string` | Right-hand summary in the "One practice, three connected lanes" section. |
| `techSection.showSkills` | `boolean` | When `true`, displays `techSection.skills` as tags on `/<slug>/projects`. |
| `techSection.skills` | `object[]` | Skill tags shown on the Projects page: `{ type, label }`. |

Template files also include `hero.name`, `hero.subhead`, `hero.ctas`, `intro.heroName`, `intro.tagline`, `intro.taglineSuffix`, `intro.highlights`, `techSection.heading`, `techSection.subheading`, and `websiteSection` (`designedBy`, `futurePlans`, `codeStory`), which are safe to keep or omit.

```json
{
  "hero": {
    "focusTags": ["Distributed Systems", "Compilers", "Open Source"],
    "headline": "Building reliable developer tooling",
    "intro": "I design CLI tools and static analysis pipelines for open-source teams.",
    "credentials": [
      { "label": "Maintainer", "org": "Elixpo" }
    ],
    "portrait": "/assets/shared/landing-card.webp"
  },
  "directions": [
    {
      "index": "01",
      "label": "Build",
      "title": "Systems and CLI tooling",
      "description": "Production tools with documented architecture and tests.",
      "href": "projects"
    }
  ],
  "techSection": {
    "description": "Languages and tools used across active repositories.",
    "showSkills": true,
    "skills": [
      { "type": "text", "label": "Rust" },
      { "type": "text", "label": "TypeScript" }
    ]
  }
}
```

---

## `about.json`

**Optional** (see [About & Work dependency](#about--work-dependency)). Powers `/<slug>/about` and provides the fallback portrait for `MemberHeader` and the `/` directory.

| Field | Type | Description |
| --- | --- | --- |
| `intro` | `object` | **Required for `/<slug>/about` to render** (missing `intro` shows `"About Coming Soon"`). |
| `intro.description` | `string` | Main bio paragraph in the About page hero. |
| `intro.portraitImage` | `string` | Local `.webp` path for the About hero, bio portrait, and navbar fallback. |
| `fancySection.banner` | `string` | Heading in the practical direction section (defaults to `"Build. Document. Share."`). |
| `fancySection.content` | `string` | Narrative paragraph explaining your background and current work. |
| `fancySection.contactNote` | `string` | Closing note above the `"Start a conversation"` button. |
| `images.gallery` | `string[]` | Local `.webp` paths rendered in the About photo gallery. |

Template files also include `intro.heading`, `intro.subheading`, `fancySection.subtitle`, `fancySection.highlights`, `fancySection.shoutouts`, and `fancySection.shoutoutText`.

---

## `work.json`

**Optional.** Top-level JSON **array** of roles rendered on `/<slug>/about` and counted in the `/<slug>` evidence ledger.

| Field | Type | Description |
| --- | --- | --- |
| `jobTitle` | `string` | Role title and organization (e.g., `"Product Engineer at Myceli AI"`). |
| `timeline` | `string` | Tenure or date range (e.g., `"May 2025 - Present"`). |
| `description` | `string` | Summary of responsibilities, systems owned, and impact. |

### About & Work dependency

`app/[person]/about/page.js` checks `if (!about?.intro)` **before** rendering any roles from `work.json`. A valid `work.json` alone will still show `"About Coming Soon"` unless `about.json` defines `intro`.

Paired minimal example (`about.json` + `work.json`):

```json
// content/<slug>/about.json
{
  "intro": {
    "description": "Backend engineer focused on distributed storage and developer tooling.",
    "portraitImage": "/assets/shared/about.webp"
  },
  "fancySection": {
    "banner": "Build. Document. Share.",
    "content": "I maintain open-source build tools and write about reliability.",
    "contactNote": "Open to collaborating on developer infrastructure."
  },
  "images": {
    "gallery": []
  }
}
```

```json
// content/<slug>/work.json
[
  {
    "jobTitle": "Systems Engineer at Example Labs",
    "timeline": "June 2025 - Present",
    "description": "Built and maintained the CI artifact cache and release pipeline."
  }
]
```

---

## `projects.json`

**Optional.** Powers `/<slug>/projects` and the selected technical work grid (first 10 entries) on `/<slug>`.

| Field | Type | Description |
| --- | --- | --- |
| `description` | `string` | Summary shown in the Projects page hero. |
| `heroImage` | `string` | Local `.webp` path for the Projects hero artwork (optional). |
| `allProjectsUrl` | `string` | URL for the `"See all projects on GitHub"` button on `/<slug>`. |
| `layout` | `string` | Set to `"bento"` for a bento grid on `/<slug>/projects`; omit for a numbered list. |
| `projects` | `object[]` | Array of project entries (at least 1 required for `/<slug>/projects` to render). |
| `projects[].name` | `string` | Repository slug or identifier (also used as fallback title). |
| `projects[].displayName` | `string` | Human-readable project title (falls back to `name`). |
| `projects[].description` | `string` | Concise summary of what the project does. |
| `projects[].url` | `string` | URL to the repository or live deployment. |
| `projects[].language` | `string` | Primary language (defaults to `"Open source"`; powers the language chart). |
| `projects[].stars` | `number` | Integer star count displayed as `★ <count>`. |
| `projects[].topics` | `string[]` | Topic tags (up to 4 shown on `/<slug>`, all shown on `/<slug>/projects`). |
| `projects[].bentoSpan` | `number` | Set to `2` to span two columns on `/<slug>` and `"bento"` layout. |

```json
{
  "description": "Selected open-source tools and maintained repositories.",
  "heroImage": "/assets/shared/projects.webp",
  "allProjectsUrl": "https://github.com/ada?tab=repositories",
  "layout": "bento",
  "projects": [
    {
      "name": "analytical-engine",
      "displayName": "Analytical Engine",
      "description": "A deterministic bytecode interpreter with trace debugging.",
      "url": "https://github.com/ada/analytical-engine",
      "language": "Rust",
      "stars": 128,
      "topics": ["rust", "vm", "compilers"],
      "bentoSpan": 2
    }
  ]
}
```

---

## `publications.json`

**Optional.** Powers `/<slug>/publications` (labeled `"Research"` in navigation) and the first 2 research cards on `/<slug>`.

| Field | Type | Description |
| --- | --- | --- |
| `description` | `string` | Summary shown in the Publications page hero. |
| `images` | `string[]` | Local `.webp` paths; `images[1]` is used as the Publications hero image if present. |
| `papers` | `object[]` | Array of research records (at least 1 required for `/<slug>/publications` to render). |
| `papers[].title` | `string` | Title of the paper, preprint, or technical report. |
| `papers[].authors` | `string` | Author list. |
| `papers[].year` | `string` | Publication year (used in the timeline chart and card eyebrow). |
| `papers[].status` | `string` | Venue or maturity label (e.g., `"arXiv preprint · arXiv:2612.35530"`). |
| `papers[].links` | `object[]` | External links for the record: `{ label, url }`. |

```json
{
  "description": "Preprints, papers, and reproducible systems artifacts.",
  "images": [
    "/assets/shared/publications.webp",
    "/assets/shared/publications.webp"
  ],
  "papers": [
    {
      "title": "Deterministic Scheduling on Resource-Constrained Nodes",
      "authors": "Ada Lovelace and Charles Babbage",
      "year": "2026",
      "status": "arXiv preprint · arXiv:2601.00001",
      "links": [
        { "label": "arXiv", "url": "https://arxiv.org/abs/2601.00001" },
        { "label": "Code", "url": "https://github.com/ada/scheduler-artifact" }
      ]
    }
  ]
}
```

---

## `blogs.json`

**Optional.** Powers `/<slug>/blogs` (Writing page).

| Field | Type | Description |
| --- | --- | --- |
| `description` | `string` | Summary shown in the Writing page hero. |
| `home` | `string` | Optional URL for the `"Visit LixBlogs ↗"` button in the hero. |
| `posts` | `object[]` | Array of posts (at least 1 required for `/<slug>/blogs` to render). |
| `posts[].title` | `string` | Article title. |
| `posts[].url` | `string` | Full URL to the published post. |
| `posts[].date` | `string` | ISO date string (e.g., `"2026-11-26"`), formatted for display. |
| `posts[].source` | `string` | Optional publication or platform label (e.g., `"Medium"`). |
| `posts[].excerpt` | `string` | Short summary paragraph shown under the title. |
| `posts[].tags` | `string[]` | Topic tags (also aggregated into the Writing themes chart). |

```json
{
  "description": "Technical notes on compilers, CI pipelines, and open-source maintenance.",
  "home": "https://blogs.elixpo.com",
  "posts": [
    {
      "title": "Zero-Copy Bytecode Verification",
      "date": "2026-11-26",
      "source": "LixBlogs",
      "excerpt": "How we cut verifier allocations in half without sacrificing safety checks.",
      "url": "https://blogs.elixpo.com/ada/zero-copy-bytecode-verification",
      "tags": ["Compilers", "Rust"]
    }
  ]
}
```

---

## `talks.json`

**Optional.** Powers `/<slug>/talks` and the first 2 talk cards on `/<slug>`.

| Field | Type | Description |
| --- | --- | --- |
| `description` | `string` | Summary shown in the Talks page hero. |
| `sessions` | `object[]` | Array of talks/workshops (at least 1 required for `/<slug>/talks` to render). |
| `sessions[].title` | `string` | Talk or workshop title. |
| `sessions[].date` | `string` | Date or date range string (e.g., `"24 October 2026"`). |
| `sessions[].venue` | `string` | Conference, meetup, or host name. |
| `sessions[].location` | `string` | City/country, `"Remote"`, or `"Podcast"`. |
| `sessions[].status` | `string` | `"upcoming"` labels the session `"Upcoming"`; any other value labels it `"Delivered"`. |
| `sessions[].link` | `string` | Optional URL to slides, recording, or event page. |

```json
{
  "description": "Conference talks and workshops on developer tooling.",
  "sessions": [
    {
      "title": "Anatomy of a Deterministic Build",
      "venue": "DevConf.IN 2027",
      "date": "26-27 February 2027",
      "location": "Pune, India",
      "status": "upcoming",
      "link": "https://example.com/talks/deterministic-build"
    }
  ]
}
```

---

## `connect.json`

**Optional.** Powers `/<slug>/connect`. Renders `"Connect Coming Soon"` if both `emails` and `socialLinks` are empty or missing.

| Field | Type | Description |
| --- | --- | --- |
| `description` | `string` | Summary shown in the Connect page hero. |
| `contactImage` | `string` | Optional local `.webp` path for the portrait beside the contact panels. |
| `emails` | `string[]` | Email addresses rendered with copy-to-clipboard buttons. |
| `socialLinks` | `object[]` | Public profile links: `{ platform, url, hoverColor? }`. |

```json
{
  "description": "Verified channels for open-source collaboration and technical questions.",
  "contactImage": "/assets/shared/connect.webp",
  "emails": ["ada@example.com"],
  "socialLinks": [
    {
      "platform": "GitHub",
      "url": "https://github.com/ada",
      "hoverColor": "#333333"
    },
    {
      "platform": "LinkedIn",
      "url": "https://www.linkedin.com/in/ada/",
      "hoverColor": "#0077b5"
    }
  ]
}
```

---

## `spotlight.json`

**Optional.** Not currently read by any page in `app/[person]/`, but maintained in several member folders under `content/` as a chronological log of milestones and achievements. Top-level JSON **array** of milestone objects.

| Field | Type | Description |
| --- | --- | --- |
| `title` | `string` | Short milestone headline. |
| `date` | `string` | ISO date string (e.g., `"2026-12-14"`). |
| `description` | `string` | One- to two-sentence summary of the achievement. |

```json
[
  {
    "title": "Analytical Engine 1.0 released",
    "date": "2026-12-14",
    "description": "Published the first stable release with full CI verification and Debian packaging."
  }
]
```
