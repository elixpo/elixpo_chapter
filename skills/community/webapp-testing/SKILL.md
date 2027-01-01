---
name: webapp-testing
description: "Use when verifying or debugging a local web application in a real browser: writes Python Playwright scripts to drive pages, capture screenshots and read browser logs, with dev servers run as Crumb background processes."
license: Apache-2.0
---

# Web Application Testing

> Imported into Crumb from [anthropics/skills](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/webapp-testing) (`skills/webapp-testing`, commit `719bc4d770751e89b8937629f83a2f87bcdef070`).
> Copyright 2026 Anthropic, PBC. Licensed under Apache-2.0 (https://www.apache.org/licenses/LICENSE-2.0); the full text is in `LICENSE` next to this file.
> Modified for Crumb: see "Changes for Crumb" at the end.

To test local web applications, write native Python Playwright scripts.

**Requirements:** Python with the `playwright` package and a Chromium build (`pip install playwright`, then `playwright install chromium`). Both download from the network: if they are missing, tell the user and ask before installing.

**Servers:** start the app's dev server with Crumb's `start_background` tool, wait until its port answers, run the Playwright script with `run_shell`, then stop the server with `stop_background`.

## Decision Tree: Choosing Your Approach

```
User task → Is it static HTML?
    ├─ Yes → Read HTML file directly to identify selectors
    │         ├─ Success → Write Playwright script using selectors
    │         └─ Fails/Incomplete → Treat as dynamic (below)
    │
    └─ No (dynamic webapp) → Is the server already running?
        ├─ No → Start it with `start_background` and wait for the port,
        │        then write a simplified Playwright script
        │
        └─ Yes → Reconnaissance-then-action:
            1. Navigate and wait for networkidle
            2. Take screenshot or inspect DOM
            3. Identify selectors from rendered state
            4. Execute actions with discovered selectors
```

## Example: Server plus Playwright script

1. Start each server with `start_background` (for example `npm run dev` for a frontend on port 5173, and the backend's own command on its port).
2. Wait until each port answers, for example with `run_shell`: `timeout 30 sh -c 'until curl -s -o /dev/null http://localhost:5173; do sleep 0.5; done'`.
3. Run the automation script with `run_shell`.
4. Stop the servers with `stop_background` when done, even if the script failed.

The automation script contains only Playwright logic, because the servers are already running:
```python
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True) # Always launch chromium in headless mode
    page = browser.new_page()
    page.goto('http://localhost:5173') # Server already running and ready
    page.wait_for_load_state('networkidle') # CRITICAL: Wait for JS to execute
    # ... your automation logic
    browser.close()
```

## Reconnaissance-Then-Action Pattern

1. **Inspect rendered DOM**:
   ```python
   page.screenshot(path='/tmp/inspect.png', full_page=True)
   content = page.content()
   page.locator('button').all()
   ```

2. **Identify selectors** from inspection results

3. **Execute actions** using discovered selectors

## Common Pitfall

❌ **Don't** inspect the DOM before waiting for `networkidle` on dynamic apps
✅ **Do** wait for `page.wait_for_load_state('networkidle')` before inspection

## Best Practices

- **Manage servers with `start_background` and `stop_background`** so they do not outlive the task
- Use `sync_playwright()` for synchronous scripts
- Always close the browser when done
- Use descriptive selectors: `text=`, `role=`, CSS selectors, or IDs
- Add appropriate waits: `page.wait_for_selector()` or `page.wait_for_timeout()`

## Changes for Crumb

This file was modified from the upstream version on 2026-12-23:

- Rewrote the front matter to Crumb's skill format and dropped the `license: Complete terms in LICENSE.txt` line in favour of the SPDX id.
- Removed the bundled `scripts/with_server.py` helper; dev servers now run through Crumb's `start_background` and `stop_background` tools, with a port wait through `run_shell`.
- Removed the `examples/` Python files and the section that listed them.
- Added the Playwright requirement, with installs only after the user approves.
