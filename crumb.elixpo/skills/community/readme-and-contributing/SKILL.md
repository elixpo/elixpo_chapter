---
name: readme-and-contributing
description: Write or refresh repository README and CONTRIBUTING guides from evidence in the repository. Use for onboarding or new-repository setup; use docs-maintainer for product documentation.
license: MIT
---

# README and contributing guides

## Inspect first

1. Read the existing README, CONTRIBUTING guide, licence, support and conduct files, and applicable project instructions. Preserve the project's voice and useful existing guidance.
2. Inspect build manifests, lockfiles, scripts, CI configuration and tests to identify supported prerequisites, setup, build and test commands. Treat examples as leads to verify, not proof that they work. Identify the operating systems and shells each command applies to.
3. Find actual licence, contribution, support and issue links in the repository. Include badges only when their destinations and claims can be confirmed; do not invent links, status badges or project capabilities. If information is missing, mark it as unknown or ask the maintainer.

## Verify and write

1. Verify each command intended for the README in an appropriate environment when it is safe and permitted. Record the platform and outcome. Never run destructive, credential-requiring, paid or network actions without the user's approval. If a command cannot be verified, label it **untested**, state the reason and do not claim it works. Do not invent commands or prerequisites.
2. Write a concise README based on the evidence: what the project does, prerequisites, a copyable quickstart, usage and verification, licence, contribution guidance, and support links where available. Keep the existing tone and avoid unsupported promotional claims. Mark unavailable information instead of guessing.
3. Write or update CONTRIBUTING with the actual development setup, relevant checks, branch and pull request process, code of conduct and support paths where these are documented. Distinguish verified commands from untested ones here too. Avoid imposing a new policy or contribution workflow without evidence.
4. Check that links and file paths resolve where possible, commands match the platform and shell, and the two guides agree. Report which commands were tested, their results, and what remains unverified. For broader product documentation, use `@skill:docs-maintainer`.
