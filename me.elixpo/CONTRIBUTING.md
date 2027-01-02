# Contributing to Elixpo

Thank you for your interest in contributing! Elixpo is built in the open by a
community of 45+ contributors, and we welcome developers, designers, writers,
and first-time contributors alike. This guide is the **standard** used across
every Elixpo repository.

## Add your portfolio

Anyone can have a page on me.elixpo.com. Elixpo is built in the open, and
adding your portfolio is itself a contribution. It takes one pull request. The illustrated guide is at
[me.elixpo.com/build](https://me.elixpo.com/build), and [SETUP.md](SETUP.md) walks
through it on Windows, macOS, Linux or in the browser.

1. Fork this repository, then `npm install` and `npm run dev`
   (http://localhost:3000). No keys or secrets are needed.
2. Copy the starter template: `cp -r content/_template content/yourname`.
   Your slug is lowercase letters only and becomes `me.elixpo.com/yourname`.
3. Replace every value with your own. `profile.json` is the only required
   file; delete the files you don't need. See
   [docs/portfolio-files.md](docs/portfolio-files.md) for every supported file
   and field.
4. To use your own artwork, add WebP files under `public/assets/yourname/`.
   Each of these images is optional. The site uses shared artwork when your
   image is missing.
5. Add your slug to the end of `content/portfolio-order.json`.
6. Open a pull request titled `feat: add yourname's portfolio` and post the
   link in #review-requests on [Discord](https://discord.gg/j22vEqEy4b).

| Where the image appears | Optional file |
| --- | --- |
| Portfolio home, header, and directory | `about/landing-card.webp` (a square portrait) |
| About | `about/sq-11.webp` |
| Projects | `projects/stamp-2.webp` |
| Publications | `publication/sq-2.webp` |
| Writing | `websiteSection/human-think1.webp` |
| Talks | `punchlineSection/hz-pic1.webp` |
| Connect | `websiteSection/sq-seal1.webp` |

Only your own details, real links, and images you have the right to publish.

## Ways to contribute

- **Code** - fix a bug, build a feature, improve performance or accessibility.
- **Docs** - improve guides, READMEs, or inline comments.
- **Design & brand** - icons, illustrations, and assets (see `brand/MASCOT.md`).
- **Triage** - reproduce issues, suggest labels, help others in Discussions.
- **Ideas** - propose features in [GitHub Discussions](https://github.com/orgs/elixpo/discussions).

## Before you start

1. Read the [Code of Conduct](CODE_OF_CONDUCT.md) - it applies everywhere.
2. Look for issues labelled **good first issue** or **help wanted**.
3. For anything non-trivial, open or comment on an issue first so we can align
   before you invest time.

## Workflow

1. **Fork** the repository and create a branch from `main`:
   `git checkout -b feat/short-description`
2. **Make your change.** Match the existing code style and keep commits focused.
3. **Test it.** Make sure the project builds and existing checks pass.
4. **Open a pull request** with a clear title and description of what changed
   and why. Link any related issue.
5. A maintainer will review. Address feedback, and once approved we merge.

## Commit & PR conventions

- Write clear, present-tense commit messages (e.g. `fix: handle empty roster`).
- Keep pull requests small and single-purpose where possible.
- Update docs and tests alongside code changes.

## Licensing of contributions

By submitting a contribution you agree it is licensed inbound under the Elixpo
standard (**MIT** for code, **CC-BY-4.0** for assets) and that you have the
right to submit it. The
[Developer Certificate of Origin](https://developercertificate.org) applies to
every commit. We do not require a CLA. See [LICENSE](LICENSE) and
[NOTICE](LICENSES/NOTICE) for details, including the reserved Elixpo/Lumi brand.

## Questions?

Open a thread in [Discussions](https://github.com/orgs/elixpo/discussions) or
email **hello@elixpo.com**. Quick questions: [Discord](https://discord.gg/j22vEqEy4b). We're glad you're here.
