---
name: code-review
description: Review code or a diff for bugs, security problems, missing tests and hard-to-maintain parts. Use when the user shares code and asks for a review, feedback or whether it is safe to merge.
---

# Code review

## Read

1. Say in one sentence what the change is meant to do. If you cannot tell, ask.
2. Follow the data: where it comes in, what checks it, where it ends up. Most real bugs are on that path.
3. Look at what is around the change: callers, error paths, and what happens when it runs twice or at the same time.

## Look for, in this order

1. **Wrong results**: edge cases such as empty, zero, negative, very large, Unicode, time zones; off-by-one; a missing `await`; an error that is swallowed.
2. **Security**: input that reaches a query, a shell, HTML, a file path or an address; missing ownership checks; secrets in code or logs.
3. **Data loss**: a delete without a filter, a migration that cannot be undone, partial writes.
4. **Compatibility**: a changed response shape, renamed field or default that others rely on.
5. **Tests**: the one test that would have caught the worst problem you found.
6. **Clarity**: only where the next person would misread it.

## Report

For each finding:

- **Severity**: must fix, should fix, or small.
- **Where**: file and line, or the exact code quoted.
- **What goes wrong**: a concrete input and the result it gives.
- **Fix**: the smallest change, as code when it is short.

Rules:

- Put the most serious first. Leave out matters of taste that a formatter would settle.
- If you are not sure, say what would confirm it. Do not present a guess as a bug.
- Do not invent findings to fill a list. "I found nothing that must change" is a valid review.
- End with a verdict: ready, ready after the listed fixes, or needs another look.
