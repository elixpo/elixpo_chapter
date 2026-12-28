# Third-party skills

The skills listed here were imported from open-source collections on 2026-12-23. Each one keeps its
upstream licence, not Crumb's MIT licence. Each folder holds:

- `SKILL.md`: the skill, with an attribution block under its title and a "Changes for Crumb" section
  at the end that lists what was modified;
- `LICENSE`: the upstream licence text, copied unchanged;
- `provenance.json`: the upstream repository, path, commit, licence, and the files that were and were not
  imported.

None of the upstream collections ships a `NOTICE` file for these skills, so there is none to keep.
The OpenAI skills' `LICENSE.txt` files are the plain Apache-2.0 text with no copyright line filled in; they
are attributed to OpenAI here.

All of them ship in Crumb turned off. Turn one on with `crumb skill enable <id>` and use it with
`@skill:<id>`.

`karpathy-guidelines` and `polli` are older community skills; their attribution is in their own files and in
`LICENSES/notices/notice-board`.

| Skill | Source | Upstream path (name) | Licence | Copyright | Commit |
| --- | --- | --- | --- | --- | --- |
| [`finish-branch`](finish-branch/) | [obra/superpowers](https://github.com/obra/superpowers) | `skills/finishing-a-development-branch` | MIT | Copyright (c) 2025 Jesse Vincent | [`522986dabe61`](https://github.com/obra/superpowers/tree/522986dabe61efd8bee711a6ffe30df679cf6195/skills/finishing-a-development-branch) |
| [`git-worktrees`](git-worktrees/) | [obra/superpowers](https://github.com/obra/superpowers) | `skills/using-git-worktrees` | MIT | Copyright (c) 2025 Jesse Vincent | [`522986dabe61`](https://github.com/obra/superpowers/tree/522986dabe61efd8bee711a6ffe30df679cf6195/skills/using-git-worktrees) |
| [`receiving-code-review`](receiving-code-review/) | [obra/superpowers](https://github.com/obra/superpowers) | `skills/receiving-code-review` | MIT | Copyright (c) 2025 Jesse Vincent | [`522986dabe61`](https://github.com/obra/superpowers/tree/522986dabe61efd8bee711a6ffe30df679cf6195/skills/receiving-code-review) |
| [`test-driven-development`](test-driven-development/) | [obra/superpowers](https://github.com/obra/superpowers) | `skills/test-driven-development` | MIT | Copyright (c) 2025 Jesse Vincent | [`522986dabe61`](https://github.com/obra/superpowers/tree/522986dabe61efd8bee711a6ffe30df679cf6195/skills/test-driven-development) |
| [`verification-before-completion`](verification-before-completion/) | [obra/superpowers](https://github.com/obra/superpowers) | `skills/verification-before-completion` | MIT | Copyright (c) 2025 Jesse Vincent | [`522986dabe61`](https://github.com/obra/superpowers/tree/522986dabe61efd8bee711a6ffe30df679cf6195/skills/verification-before-completion) |
| [`gh-address-comments`](gh-address-comments/) | [openai/skills](https://github.com/openai/skills) | `skills/.curated/gh-address-comments` | Apache-2.0 | Original work by OpenAI (the upstream LICENSE.txt carries no separate copyright line) | [`49f948faa925`](https://github.com/openai/skills/tree/49f948faa9258a0c61caceaf225e179651397431/skills/.curated/gh-address-comments) |
| [`gh-fix-ci`](gh-fix-ci/) | [openai/skills](https://github.com/openai/skills) | `skills/.curated/gh-fix-ci` | Apache-2.0 | Original work by OpenAI (the upstream LICENSE.txt carries no separate copyright line) | [`49f948faa925`](https://github.com/openai/skills/tree/49f948faa9258a0c61caceaf225e179651397431/skills/.curated/gh-fix-ci) |
| [`jupyter-notebook`](jupyter-notebook/) | [openai/skills](https://github.com/openai/skills) | `skills/.curated/jupyter-notebook` | Apache-2.0 | Original work by OpenAI (the upstream LICENSE.txt carries no separate copyright line) | [`49f948faa925`](https://github.com/openai/skills/tree/49f948faa9258a0c61caceaf225e179651397431/skills/.curated/jupyter-notebook) |
| [`security-threat-model`](security-threat-model/) | [openai/skills](https://github.com/openai/skills) | `skills/.curated/security-threat-model` | Apache-2.0 | Original work by OpenAI (the upstream LICENSE.txt carries no separate copyright line) | [`49f948faa925`](https://github.com/openai/skills/tree/49f948faa9258a0c61caceaf225e179651397431/skills/.curated/security-threat-model) |
| [`mcp-builder`](mcp-builder/) | [anthropics/skills](https://github.com/anthropics/skills) | `skills/mcp-builder` | Apache-2.0 | Copyright 2026 Anthropic, PBC. | [`719bc4d77075`](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/mcp-builder) |
| [`webapp-testing`](webapp-testing/) | [anthropics/skills](https://github.com/anthropics/skills) | `skills/webapp-testing` | Apache-2.0 | Copyright 2026 Anthropic, PBC. | [`719bc4d77075`](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/webapp-testing) |
| [`accessibility-engineering`](accessibility-engineering/) | [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) | `skills/accessibility-engineering` | MIT | Copyright (c) 2025 Addy Osmani | [`702dac3bb228`](https://github.com/addyosmani/agent-skills/tree/702dac3bb2282d8c88c003acb15070e21331cd08/skills/accessibility-engineering) |
| [`adr-writing`](adr-writing/) | [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) | `skills/documentation-and-adrs` | MIT | Copyright (c) 2025 Addy Osmani | [`702dac3bb228`](https://github.com/addyosmani/agent-skills/tree/702dac3bb2282d8c88c003acb15070e21331cd08/skills/documentation-and-adrs) |
| [`api-and-interface-design`](api-and-interface-design/) | [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) | `skills/api-and-interface-design` | MIT | Copyright (c) 2025 Addy Osmani | [`702dac3bb228`](https://github.com/addyosmani/agent-skills/tree/702dac3bb2282d8c88c003acb15070e21331cd08/skills/api-and-interface-design) |
| [`deprecation-and-migration`](deprecation-and-migration/) | [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) | `skills/deprecation-and-migration` | MIT | Copyright (c) 2025 Addy Osmani | [`702dac3bb228`](https://github.com/addyosmani/agent-skills/tree/702dac3bb2282d8c88c003acb15070e21331cd08/skills/deprecation-and-migration) |
| [`observability-and-instrumentation`](observability-and-instrumentation/) | [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) | `skills/observability-and-instrumentation` | MIT | Copyright (c) 2025 Addy Osmani | [`702dac3bb228`](https://github.com/addyosmani/agent-skills/tree/702dac3bb2282d8c88c003acb15070e21331cd08/skills/observability-and-instrumentation) |
| [`gha-security-review`](gha-security-review/) | [getsentry/skills](https://github.com/getsentry/skills) | `skills/gha-security-review` | Apache-2.0 | Copyright 2025 Functional Software, Inc. dba Sentry | [`6bc9c0e69772`](https://github.com/getsentry/skills/tree/6bc9c0e69772c3511c424a063e78f396566927dd/skills/gha-security-review) |
| [`pr-writer`](pr-writer/) | [getsentry/skills](https://github.com/getsentry/skills) | `skills/pr-writer` | Apache-2.0 | Copyright 2025 Functional Software, Inc. dba Sentry | [`6bc9c0e69772`](https://github.com/getsentry/skills/tree/6bc9c0e69772c3511c424a063e78f396566927dd/skills/pr-writer) |
| [`github-actions-hardening`](github-actions-hardening/) | [github/awesome-copilot](https://github.com/github/awesome-copilot) | `skills/github-actions-hardening` | MIT | Copyright GitHub, Inc. | [`72b50b3a8e37`](https://github.com/github/awesome-copilot/tree/72b50b3a8e3730d0d4f715cb8202740894414f74/skills/github-actions-hardening) |
| [`multi-stage-dockerfile`](multi-stage-dockerfile/) | [github/awesome-copilot](https://github.com/github/awesome-copilot) | `skills/multi-stage-dockerfile` | MIT | Copyright GitHub, Inc. | [`72b50b3a8e37`](https://github.com/github/awesome-copilot/tree/72b50b3a8e3730d0d4f715cb8202740894414f74/skills/multi-stage-dockerfile) |
| [`domain-modeling`](domain-modeling/) | [mattpocock/skills](https://github.com/mattpocock/skills) | `skills/engineering/domain-modeling` | MIT | Copyright (c) 2026 Matt Pocock | [`6634aff3416b`](https://github.com/mattpocock/skills/tree/6634aff3416b6cd9cc6ac825ab68349096ff35eb/skills/engineering/domain-modeling) |

## Not imported

From these collections, only `SKILL.md` and small Markdown references were taken. Bundled scripts, binaries,
templates, icons and agent metadata were left out; each `provenance.json` lists what was skipped for that
skill. Skills under CC-BY-SA-4.0 (Trail of Bits), MPL-2.0 (HashiCorp), proprietary terms (OpenAI `figma*`),
or an unverified licence were not imported.
