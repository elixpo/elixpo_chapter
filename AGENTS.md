# Agent Guidelines for chat.elixpo

Chat, search, media, artifacts, news and podcasts in one workspace.

## Architecture

- **Runtime**: Next.js 16 App Router on Cloudflare Workers through OpenNext. D1 for data, KV for cached feeds, Cloudinary for media.
- **Language**: TypeScript, React 19, plain CSS in `src/app/global.css`. The news pipeline is JavaScript run by Node.
- **Models**: Pollinations only, through `src/lib/agent/pollinations.ts`.
- **More**: `docs/ARCHITECTURE.md`, `docs/STORAGE.md`.

## Repository Structure

- `src/app/(site)`: public pages. `src/app/(app)`: signed-in pages. `src/app/api`: routes.
- `src/lib/agent`: the agent loop, tools, events. `src/lib/chat`: conversations and turns.
- `src/lib/models`: catalogue, packs. `src/lib/billing`: plans and credits. `src/lib/server`: session-side helpers, storage, webhooks.
- `src/components/{site,app,chat}`: interface.
- `migrations`: D1 schema. `migrations/rollback`: the reverse of each file.
- `tests`: vitest. `tests/mock-pollinations.mjs` stands in for Pollinations and Cloudinary.
- `worker/index.ts`: Worker entry, adds the cron handler.

## Hard Constraints

- Wrap signed-in routes in `withUser`. Filter every query by `user.id`.
- Never send a Cloudinary link to the browser. Use `/api/assets/<id>`.
- Never edit an applied migration. Add the next number and its rollback; `tests/migrations.test.ts` checks both.
- Model calls go through `withFallback` and `recordUsage`, so they are retried and charged.
- `src/lib/models/{catalog,packs}.ts` are imported by plain Node scripts: no `@/` imports there.
- Before a commit: `./biome.sh ci`, `npm run typecheck`, `npm test`.

## Git & PR Workflow

- **Never commit to `main`.** It's branch-protected; use a feature branch.
- Branch naming: `elixpo/<issue-n>-<hex>` for agent-driven changes; `feat/<slug>` / `fix/<slug>` for manual.
- Commit format: conventional — `feat:`, `fix:`, `refactor:`, `docs:`, `chore:`, `ci:`.
- PR title: `[ELIXPO] <short>` for agent PRs.
- PR body ends with `Fixes #N` so GitHub auto-closes on merge.

## Communication Style

- Bullets over paragraphs. <200 words per PR body / comment unless the change genuinely needs more.
- Facts, not opinions. Link specific files/lines rather than describing.
- No marketing language ("seamlessly", "robust", "leverages").
- No hedging ("I think", "maybe").

## Agent Voice

- Never say "Claude", "Claude Code", "AI", "LLM", "analyzing".
- Speak as a teammate: "looking into this", "pushed a fix", "opened #N".

## Workflow Orchestration (for agents)

- Use `Glob`/`Grep` to locate files directly. Don't `ls -R`.
- Triage, `@elixpoo` replies, requested reviews and merge notes run from `elixpo/agent.elixpo`. `.github/workflows/elixpoo-*.yml` are copies of its `distribution/workflows`: change them there, not here.
- For issue work, follow `.claude/commands/respond-to-issue.md` — question vs implement vs decline.
- For commit / push / PR, follow `.claude/commands/commit-push-pr.md`.
- For mechanical bulk refactors (>3 files, renames, string migrations), use `python .github/scripts/apply_refactor.py` with a JSON plan on stdin — one deterministic call beats N Read+Edit roundtrips.

## Common Mistakes

- Trusting the Cloudinary mock for signatures. The real account refuses the long SHA-256 form. Test signing changes against a real account.
- Nested migration folders. Wrangler reads only `migrations/*.sql`.
- Passing request headers straight into a storage call to get ranges. Use `parseRange`.
- Hiding failures by saving to Elixpo storage when a person's own Cloudinary fails. It must be an error.
